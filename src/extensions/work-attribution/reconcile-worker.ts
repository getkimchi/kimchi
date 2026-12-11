import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { debugWorkAttribution, type HostPorts } from "@getkimchi/kimchi-bridge/reconcile"
import {
	encodeParentMessage,
	type ParentMessage,
	type PassChannels,
	type PassMessage,
	type PassResult,
	PROTOCOL_VERSION,
	parseWorkerLine,
	type RequestMessage,
	redactTokens,
	type WorkerMessage,
} from "@getkimchi/kimchi-bridge/worker-protocol"

/** How to start the worker and which bridge build it must be. */
export interface WorkerLaunch {
	command: string
	args: string[]
	/** The child's working directory: the folder that holds the worker file, never a folder the agent's file tools may write to. */
	cwd: string
	/** Environment for the child, complete (not merged with process.env by this module). */
	env: Record<string, string | undefined>
	/** The bridge commit the worker file was built from; sent as `hello.build`. */
	build: string
}

/** One pass for the worker to run. */
export interface WorkerPass {
	channels: PassChannels
	nextRepository?: string
	reportingCwd?: string
	epoch: number
	deadlineMs: number
}

/** One worker pass, including parent-side observations absent from the worker's own result. */
export type WorkerPassResult = PassResult & { heartbeatStalled?: boolean }

/** The broad lifecycle stage that prevented a worker pass from finishing. */
export type WorkerFailureKind = "spawn" | "handshake" | "crash" | "protocol" | "timeout" | "stopped"

/** The worker could not run or finish the pass. Channel failures arrive inside PassResult instead. */
export class WorkerFailure extends Error {
	readonly kind: WorkerFailureKind

	constructor(kind: WorkerFailureKind, message: string) {
		super(message)
		this.name = "WorkerFailure"
		this.kind = kind
	}
}

/** The worker launch, host services and diagnostic metadata used by a client. */
export interface ReconcileWorkerOptions {
	launch: WorkerLaunch
	/** Sent as `hello.agentDir` and in each pass. */
	agentDir: string
	host: HostPorts
	/** E2E seams forwarded in `hello.seams`; omit the field when empty. */
	seams?: Record<string, string>
	/** Sent as `hello.userAgent` when given. */
	userAgent?: string
	/** Test seam; defaults to `spawn` from node:child_process. */
	spawn?: typeof spawn
	/** Unexpected abnormal child exit while no pass is active. Intentional stop/kill and clean idle exit do not call this. */
	onUnexpectedExit?: (error: WorkerFailure) => void
}

/** How long the worker has to accept the handshake. */
export const WORKER_READY_TIMEOUT_MS = 10_000
/** The lease heartbeat cadence required by the worker protocol. */
export const WORKER_HEARTBEAT_INTERVAL_MS = 500
/** A heartbeat gap this long during a running pass means the worker may have refused writes after its 2 s timeout. */
export const WORKER_HEARTBEAT_STALL_MS = 1_500
/** How long a killed worker has to exit before it is killed without appeal. */
export const WORKER_KILL_GRACE_MS = 500
/** How long cancellation waits for its canceled result before killing the child. */
export const WORKER_CANCEL_GRACE_MS = 5_000
/** Extra time beyond the worker's own deadline before the parent stops waiting. */
export const WORKER_DEADLINE_GRACE_MS = 10_000
/** How long a polite stop waits before killing the child. */
export const WORKER_STOP_WAIT_MS = 2_000
/** The resource ids answered in a `policy` reply. */
export const WORKER_POLICY_RESOURCES = ["extensions.cost-per-pr"] as const

interface Handshake {
	child: ChildProcessWithoutNullStreams
	resolve: () => void
	reject: (error: WorkerFailure) => void
	timer: ReturnType<typeof setTimeout>
}

interface ActivePass {
	id: number
	signal: AbortSignal
	resolve: (result: WorkerPassResult) => void
	reject: (error: WorkerFailure) => void
	abortListener: () => void
	sent: boolean
	settled: boolean
	cancelSent: boolean
	heartbeatStalled?: boolean
	deadlineTimer?: ReturnType<typeof setTimeout>
	cancelTimer?: ReturnType<typeof setTimeout>
}

/** The parent-side client for one reconciliation worker child process. */
export class ReconcileWorker {
	private readonly options: ReconcileWorkerOptions
	private readonly spawnChild: typeof spawn
	private child?: ChildProcessWithoutNullStreams
	private handshake?: Handshake
	private activePass?: ActivePass
	private heartbeatTimer?: ReturnType<typeof setInterval>
	private isAlive = false
	private readonly terminatingChildren = new WeakSet<ChildProcessWithoutNullStreams>()
	private nextPassId = 1
	private lastProgressNote?: string
	private lastHeartbeatAt?: number

	constructor(options: ReconcileWorkerOptions) {
		this.options = options
		this.spawnChild = options.spawn ?? spawn
	}

	/** True from a successful handshake until the child exits or is killed. */
	get alive(): boolean {
		return this.isAlive
	}

	get build(): string {
		return this.options.launch.build
	}

	get pid(): number | undefined {
		return this.isAlive ? this.child?.pid : undefined
	}

	/** Runs one pass. Starts the child on first use. One pass at a time. */
	runPass(pass: WorkerPass, signal: AbortSignal): Promise<WorkerPassResult> {
		if (this.activePass) throw new Error("A reconciliation worker runs one pass at a time")
		if (signal.aborted)
			return Promise.reject(new WorkerFailure("stopped", "The reconciliation pass was stopped before it started"))

		let resolvePass!: (result: WorkerPassResult) => void
		let rejectPass!: (error: WorkerFailure) => void
		const result = new Promise<WorkerPassResult>((resolve, reject) => {
			resolvePass = resolve
			rejectPass = reject
		})
		const active: ActivePass = {
			id: this.nextPassId,
			signal,
			resolve: resolvePass,
			reject: rejectPass,
			abortListener: () => {},
			sent: false,
			settled: false,
			cancelSent: false,
		}
		active.abortListener = () => {
			if (active.settled) return
			// Startup has no pass id on the wire to cancel, so aborting there ends the child.
			if (!active.sent) {
				this.settlePass(active, () =>
					active.reject(new WorkerFailure("stopped", "The reconciliation pass was stopped")),
				)
				this.kill()
				return
			}
			this.cancelPass(active)
		}
		this.activePass = active
		signal.addEventListener("abort", active.abortListener, { once: true })
		void this.executePass(active, pass)
		return result
	}

	/** Kills the child now. Safe to call at any time, any number of times. */
	kill(options: { force?: boolean } = {}): void {
		const child = this.child
		const handshake = this.handshake
		this.handshake = undefined
		if (handshake) {
			clearTimeout(handshake.timer)
			handshake.reject(new WorkerFailure("stopped", "The reconciliation worker was stopped"))
		}
		const active = this.activePass
		if (active)
			this.settlePass(active, () =>
				active.reject(new WorkerFailure("stopped", "The reconciliation worker was stopped")),
			)
		this.isAlive = false
		this.clearHeartbeat()
		if (child) this.retireChild(child, true, options.force === true)
	}

	/** Ends stdin, waits briefly, then kills the child and waits for its final exit. */
	async stop(): Promise<void> {
		const child = this.child
		if (!child) return
		if (this.activePass?.sent) this.cancelPass(this.activePass)
		// EOF tells a healthy worker to unwind and exit on its own.
		try {
			child.stdin.end()
		} catch {
			// A dead or already-ended stdin needs no further shutdown work.
		}
		if (await this.waitForExit(child, WORKER_STOP_WAIT_MS)) return
		const finalExit = this.waitForExit(child, 1_000)
		this.kill()
		await finalExit
	}

	/** Starts and handshakes the child when the previous one is gone. */
	private start(): Promise<void> {
		if (this.isAlive) return Promise.resolve()
		let child: ChildProcessWithoutNullStreams
		try {
			child = this.spawnChild(this.options.launch.command, this.options.launch.args, {
				cwd: this.options.launch.cwd,
				env: this.options.launch.env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			})
		} catch (error) {
			return Promise.reject(
				new WorkerFailure("spawn", `Could not start the reconciliation worker: ${this.errorMessage(error)}`),
			)
		}

		this.child = child
		this.isAlive = false
		this.lastProgressNote = undefined
		// A closed stdin reports EPIPE here instead of becoming an unhandled error.
		child.stdin.on("error", () => {})
		this.readStdout(child)
		this.readStderr(child)
		child.on("error", (error) => this.onChildError(child, error))
		child.on("exit", (code, signal) => this.onChildExit(child, code, signal))

		return new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.failHandshake(child, new WorkerFailure("handshake", "The reconciliation worker did not become ready"))
			}, WORKER_READY_TIMEOUT_MS)
			timer.unref()
			this.handshake = { child, resolve, reject, timer }
			const seams = this.options.seams
			this.write(child, {
				type: "hello",
				v: PROTOCOL_VERSION,
				build: this.options.launch.build,
				agentDir: this.options.agentDir,
				...(seams && Object.keys(seams).length > 0 ? { seams } : {}),
				...(this.options.userAgent === undefined ? {} : { userAgent: this.options.userAgent }),
			})
		})
	}

	/** Sends the pass after startup and arms its parent-side deadline backstop. */
	private async executePass(active: ActivePass, pass: WorkerPass): Promise<void> {
		try {
			await this.start()
			if (active.settled) return
			if (active.signal.aborted) {
				active.abortListener()
				return
			}
			this.nextPassId++
			active.sent = true
			// A running pass, unlike an idle worker, must keep the parent process alive.
			this.setReferenced(this.child, true)
			this.lastHeartbeatAt = undefined
			this.sendHeartbeat()
			const message: PassMessage = {
				type: "pass",
				id: active.id,
				channels: pass.channels,
				deadlineMs: pass.deadlineMs,
				epoch: pass.epoch,
				agentDir: this.options.agentDir,
				...(pass.nextRepository === undefined ? {} : { nextRepository: pass.nextRepository }),
				...(pass.reportingCwd === undefined ? {} : { reportingCwd: pass.reportingCwd }),
			}
			const child = this.child
			if (!child) throw new WorkerFailure("crash", "The reconciliation worker disappeared before the pass was sent")
			this.write(child, message)
			active.deadlineTimer = setTimeout(() => {
				this.settlePass(active, () =>
					active.reject(new WorkerFailure("timeout", this.withProgress("The reconciliation worker pass timed out"))),
				)
				this.kill()
			}, pass.deadlineMs + WORKER_DEADLINE_GRACE_MS)
			active.deadlineTimer.unref()
		} catch (error) {
			const failure =
				error instanceof WorkerFailure
					? error
					: new WorkerFailure("crash", `The reconciliation worker failed: ${this.errorMessage(error)}`)
			this.settlePass(active, () => active.reject(failure))
		}
	}

	/** Sends one cancel and imposes a bound on the worker's canceled response. */
	private cancelPass(active: ActivePass): void {
		if (active.settled || active.cancelSent) return
		active.cancelSent = true
		if (this.child) this.write(this.child, { type: "cancel", id: active.id })
		active.cancelTimer = setTimeout(() => {
			this.settlePass(active, () =>
				active.reject(
					new WorkerFailure("timeout", this.withProgress("The canceled reconciliation worker pass timed out")),
				),
			)
			this.kill()
		}, WORKER_CANCEL_GRACE_MS)
		active.cancelTimer.unref()
	}

	/** Cleans up exactly one settling path; late exit and done events then have no pass to settle. */
	private settlePass(active: ActivePass, settle: () => void): void {
		if (active.settled) return
		active.settled = true
		if (active.deadlineTimer) clearTimeout(active.deadlineTimer)
		if (active.cancelTimer) clearTimeout(active.cancelTimer)
		active.signal.removeEventListener("abort", active.abortListener)
		if (this.activePass === active) this.activePass = undefined
		this.setReferenced(this.child, false)
		settle()
	}

	/** Splits and strictly parses worker stdout without corrupting split UTF-8 characters. */
	private readStdout(child: ChildProcessWithoutNullStreams): void {
		const decoder = new StringDecoder("utf8")
		let pending = ""
		child.stdout.on("data", (chunk: Buffer) => {
			if (this.child !== child) return
			pending += decoder.write(chunk)
			let newline = pending.indexOf("\n")
			while (newline !== -1) {
				const line = pending.slice(0, newline)
				pending = pending.slice(newline + 1)
				if (line !== "") this.onWorkerLine(child, line)
				newline = pending.indexOf("\n")
			}
		})
	}

	/** Forwards redacted diagnostics without retaining worker stderr. */
	private readStderr(child: ChildProcessWithoutNullStreams): void {
		const decoder = new StringDecoder("utf8")
		let pending = ""
		child.stderr.on("data", (chunk: Buffer) => {
			if (this.child !== child) return
			pending += decoder.write(chunk)
			let newline = pending.indexOf("\n")
			while (newline !== -1) {
				const line = pending.slice(0, newline)
				pending = pending.slice(newline + 1)
				if (line !== "") debugWorkAttribution("Reconcile worker: %s", redactTokens(line))
				newline = pending.indexOf("\n")
			}
		})
	}

	/** Strict parsing failures never echo the offending line, which may contain secrets. */
	private onWorkerLine(child: ChildProcessWithoutNullStreams, line: string): void {
		if (this.child !== child) return
		const parsed = parseWorkerLine(line)
		if (!parsed.ok) {
			this.protocolFailure(child, `The reconciliation worker sent an invalid line: ${parsed.error}`)
			return
		}
		this.onWorkerMessage(child, parsed.value)
	}

	/** Applies the handshake state machine, then the normal worker message contract. */
	private onWorkerMessage(child: ChildProcessWithoutNullStreams, message: WorkerMessage): void {
		if (this.child !== child) return
		if (this.handshake?.child === child) {
			if (message.type === "ready" && message.v === PROTOCOL_VERSION && message.build === this.options.launch.build) {
				const handshake = this.handshake
				this.handshake = undefined
				clearTimeout(handshake.timer)
				this.isAlive = true
				this.sendHeartbeat()
				this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), WORKER_HEARTBEAT_INTERVAL_MS)
				this.heartbeatTimer.unref()
				this.setReferenced(child, false)
				handshake.resolve()
				return
			}
			const detail =
				message.type === "error"
					? `The reconciliation worker refused the handshake: ${message.message}`
					: "The reconciliation worker returned an unexpected handshake response"
			this.failHandshake(child, new WorkerFailure("handshake", detail))
			return
		}

		switch (message.type) {
			case "request":
				this.answerRequest(child, message)
				break
			case "metric":
				try {
					this.options.host.metric(message.metric)
				} catch {
					// Metrics are diagnostic only and must never fail reconciliation.
				}
				break
			case "progress":
				this.lastProgressNote = message.note
				break
			case "done": {
				const active = this.activePass
				if (active?.sent && active.id === message.id) {
					// Repeat the stall check here because a stalled pass's result usually arrives before its late heartbeat.
					const stalled =
						active.heartbeatStalled === true ||
						(this.lastHeartbeatAt !== undefined &&
							performance.now() - this.lastHeartbeatAt >= WORKER_HEARTBEAT_STALL_MS)
					this.settlePass(active, () =>
						active.resolve(stalled ? { ...message.result, heartbeatStalled: true } : message.result),
					)
				}
				break
			}
			case "error": {
				const active = this.activePass
				if (active) this.settlePass(active, () => active.reject(new WorkerFailure("crash", message.message)))
				this.retireChild(child, true)
				break
			}
			case "ready":
				this.protocolFailure(child, "The reconciliation worker sent a second ready message")
				break
		}
	}

	/** Answers one host request with exactly the shape its protocol parser accepts. */
	private answerRequest(child: ChildProcessWithoutNullStreams, message: RequestMessage): void {
		let result: unknown = null
		try {
			switch (message.kind) {
				case "credentials": {
					if (message.cwd === undefined) break
					const credentials = this.options.host.credentials(message.cwd)
					result = {
						token: credentials.token,
						apiUrl: credentials.apiUrl,
						...(typeof credentials.organizationId === "string" ? { organizationId: credentials.organizationId } : {}),
					}
					break
				}
				case "endpoints": {
					if (message.cwd === undefined) break
					const endpoints = this.options.host.endpoints(message.cwd)
					result = {
						llmEndpoint: endpoints.llmEndpoint,
						openAiBaseUrl: endpoints.openAiBaseUrl,
						anthropicBaseUrl: endpoints.anthropicBaseUrl,
						experimentalOpenAiBaseUrl: endpoints.experimentalOpenAiBaseUrl,
						platformApiUrl: endpoints.platformApiUrl,
					}
					break
				}
				case "policy": {
					const policy = this.options.host.orgPolicy()
					const resources: Record<string, boolean> = {}
					for (const id of WORKER_POLICY_RESOURCES) resources[id] = policy.resourceEnabled(id)
					result = { resources }
					break
				}
				case "consent":
					result = { consent: this.options.host.telemetryConsent() }
					break
				case "reportingConsent": {
					const consent = this.options.host.reportingConsent?.()
					result = consent === undefined ? {} : { reportingConsent: consent }
					break
				}
				case "gitToken": {
					if (message.host === undefined) break
					const token = this.options.host.gitToken(message.host)
					result = token === undefined ? {} : { token }
					break
				}
			}
		} catch {
			// Host exceptions can contain credentials or local paths; log only the operation.
			debugWorkAttribution("Reconcile worker: host %s read failed", message.kind)
			result = null
		}
		this.write(child, { type: "reply", rid: message.rid, result })
	}

	/** An invalid line or duplicate ready is fatal to both the pass and the child. */
	private protocolFailure(child: ChildProcessWithoutNullStreams, message: string): void {
		const failure = new WorkerFailure(this.handshake?.child === child ? "handshake" : "protocol", message)
		if (this.handshake?.child === child) {
			this.failHandshake(child, failure)
			return
		}
		const active = this.activePass
		if (active) this.settlePass(active, () => active.reject(failure))
		this.retireChild(child, true)
	}

	/** Rejects startup and disposes the child without replacing the failure with `stopped`. */
	private failHandshake(child: ChildProcessWithoutNullStreams, failure: WorkerFailure): void {
		if (this.handshake?.child !== child) return
		const handshake = this.handshake
		this.handshake = undefined
		clearTimeout(handshake.timer)
		this.retireChild(child, true)
		handshake.reject(failure)
	}

	/** A pre-ready child error is a spawn failure; later errors are crashes. */
	private onChildError(child: ChildProcessWithoutNullStreams, error: Error): void {
		if (this.child !== child) return
		if (this.handshake?.child === child) {
			this.failHandshake(
				child,
				new WorkerFailure("spawn", `The reconciliation worker could not start: ${this.errorMessage(error)}`),
			)
			return
		}
		const active = this.activePass
		if (active)
			this.settlePass(active, () =>
				active.reject(
					new WorkerFailure("crash", this.withProgress(`The reconciliation worker errored: ${error.message}`)),
				),
			)
		this.retireChild(child, true)
	}

	/** Exit status is diagnostic, but worker stderr never enters a failure message. */
	private onChildExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
		if (this.child !== child) return
		if (this.handshake?.child === child) {
			this.failHandshake(
				child,
				new WorkerFailure(
					"handshake",
					`The reconciliation worker exited before ready (${this.exitStatus(code, signal)})`,
				),
			)
			return
		}
		this.retireChild(child, false)
		const active = this.activePass
		if (active) {
			this.settlePass(active, () =>
				active.reject(
					new WorkerFailure(
						"crash",
						this.withProgress(`The reconciliation worker exited (${this.exitStatus(code, signal)})`),
					),
				),
			)
			return
		}
		if (!this.terminatingChildren.has(child) && (code !== 0 || signal !== null)) {
			this.options.onUnexpectedExit?.(
				new WorkerFailure(
					"crash",
					this.withProgress(`The reconciliation worker exited while idle (${this.exitStatus(code, signal)})`),
				),
			)
		}
	}

	/** Encodes every parent message in one place and never throws into timers on dead streams. */
	private write(child: ChildProcessWithoutNullStreams, message: ParentMessage): void {
		if (child.stdin.destroyed || child.stdin.writableEnded) return
		const encoded = encodeParentMessage(message)
		const line = encoded.endsWith("\n") ? encoded : `${encoded}\n`
		try {
			child.stdin.write(line)
		} catch {
			// Exit or error will settle the pass; a dead pipe is not a second failure.
		}
	}

	/** Emits the lease heartbeat using the protocol's wall-clock field. */
	private sendHeartbeat(): void {
		if (!this.isAlive || !this.child) return
		const now = performance.now()
		const active = this.activePass
		if (
			active?.sent &&
			!active.settled &&
			this.lastHeartbeatAt !== undefined &&
			now - this.lastHeartbeatAt >= WORKER_HEARTBEAT_STALL_MS
		)
			active.heartbeatStalled = true
		this.lastHeartbeatAt = now
		this.write(this.child, { type: "heartbeat", at: Date.now() })
	}

	/** Stops heartbeats as soon as the child is no longer usable. */
	private clearHeartbeat(): void {
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
		this.heartbeatTimer = undefined
	}

	/** Retires this exact child so synchronous kill/exit events cannot affect a replacement. */
	private retireChild(child: ChildProcessWithoutNullStreams, kill: boolean, force = false): void {
		if (this.child === child) this.child = undefined
		this.isAlive = false
		this.clearHeartbeat()
		this.setReferenced(child, false)
		if (!kill) return
		this.terminatingChildren.add(child)
		// The worker exits on end of input even when its main thread is blocked.
		try {
			child.stdin.destroy()
		} catch {
			// A dead or already-destroyed stdin needs no further shutdown work.
		}
		if (force) {
			try {
				child.kill("SIGKILL")
			} catch {
				// Killing an already-dead child is intentionally idempotent.
			}
			return
		}
		try {
			child.kill()
		} catch {
			// Killing an already-dead child is intentionally idempotent.
		}
		if (child.exitCode !== null || child.signalCode !== null) return
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL")
			} catch {
				// Killing an already-dead child is intentionally idempotent.
			}
		}, WORKER_KILL_GRACE_MS)
		timer.unref()
		child.once("exit", () => clearTimeout(timer))
	}

	/** Refs active work and unrefs an idle child, including streams where supported. */
	private setReferenced(child: ChildProcessWithoutNullStreams | undefined, referenced: boolean): void {
		if (!child) return
		if (referenced) child.ref()
		else child.unref()
		for (const stream of [child.stdin, child.stdout, child.stderr]) {
			const referenceable = stream as { ref?: () => void; unref?: () => void }
			if (referenced) referenceable.ref?.()
			else referenceable.unref?.()
		}
	}

	/** Waits for one child's exit with an unref'd bound; the exit listener is always removed. */
	private waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const onExit = () => {
				clearTimeout(timer)
				resolve(true)
			}
			const timer = setTimeout(() => {
				child.off("exit", onExit)
				resolve(false)
			}, timeoutMs)
			timer.unref()
			child.once("exit", onExit)
		})
	}

	/** Adds the latest worker progress note to lifecycle diagnostics when one exists. */
	private withProgress(message: string): string {
		return this.lastProgressNote === undefined ? message : `${message} (last progress: ${this.lastProgressNote})`
	}

	/** Formats process errors without depending on non-Error thrown values. */
	private errorMessage(error: unknown): string {
		return error instanceof Error ? error.message : String(error)
	}

	/** Includes whichever exit status the child supplied. */
	private exitStatus(code: number | null, signal: NodeJS.Signals | null): string {
		if (signal !== null) return `signal ${signal}`
		if (code !== null) return `exit code ${code}`
		return "unknown exit status"
	}
}
