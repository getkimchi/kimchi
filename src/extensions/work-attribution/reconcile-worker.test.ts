import type { ChildProcessWithoutNullStreams, SpawnOptions, spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type * as ReconcileBridge from "@getkimchi/kimchi-bridge/reconcile"
import { debugWorkAttribution, type HostPorts } from "@getkimchi/kimchi-bridge/reconcile"
import {
	encodeWorkerMessage,
	type ParentMessage,
	type PassResult,
	PROTOCOL_VERSION,
	parseConsentReply,
	parseGitTokenReply,
	parseHostCredentials,
	parseHostEndpoints,
	parseParentLine,
	parsePolicyReply,
	parseReportingConsentReply,
	type RequestMessage,
	type WorkerMessage,
} from "@getkimchi/kimchi-bridge/worker-protocol"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	ReconcileWorker,
	type ReconcileWorkerOptions,
	WORKER_CANCEL_GRACE_MS,
	WORKER_DEADLINE_GRACE_MS,
	WORKER_HEARTBEAT_INTERVAL_MS,
	WORKER_HEARTBEAT_STALL_MS,
	WORKER_KILL_GRACE_MS,
	WORKER_POLICY_RESOURCES,
	WORKER_READY_TIMEOUT_MS,
	WORKER_STOP_WAIT_MS,
	WorkerFailure,
	type WorkerPass,
} from "./reconcile-worker.js"

vi.mock("@getkimchi/kimchi-bridge/reconcile", async (original) => ({
	...(await original<typeof ReconcileBridge>()),
	debugWorkAttribution: vi.fn(),
}))

const AGENT_DIR = "/agent-directory"
const BUILD = "bridge-commit"
const mockedDebug = vi.mocked(debugWorkAttribution)
const OK_RESULT: PassResult = { outcome: "ok", channels: { files: { outcome: "ok" } } }
const CANCELED_RESULT: PassResult = {
	outcome: "canceled",
	channels: { files: { outcome: "canceled" } },
}

interface MessageWaiter {
	predicate: (message: ParentMessage) => boolean
	resolve: (message: ParentMessage) => void
}

/** A scripted worker endpoint: parent writes arrive on stdin, worker writes use stdout. */
class FakeChild extends EventEmitter {
	readonly pid = 4242
	readonly stdin = new PassThrough()
	readonly stdout = new PassThrough()
	readonly stderr = new PassThrough()
	readonly written: ParentMessage[] = []
	ignoreTerm = false
	exitCode: number | null = null
	signalCode: NodeJS.Signals | null = null
	readonly kill = vi.fn((signal?: NodeJS.Signals) => {
		if (this.ignoreTerm && (signal === undefined || signal === "SIGTERM")) return true
		this.signalCode = signal ?? "SIGTERM"
		this.emit("exit", this.exitCode, this.signalCode)
		return true
	})
	readonly ref = vi.fn()
	readonly unref = vi.fn()
	private readonly queued: ParentMessage[] = []
	private readonly waiters: MessageWaiter[] = []

	constructor() {
		super()
		let pending = ""
		this.stdin.on("data", (chunk: Buffer) => {
			pending += chunk.toString("utf8")
			let newline = pending.indexOf("\n")
			while (newline !== -1) {
				const line = pending.slice(0, newline)
				pending = pending.slice(newline + 1)
				if (line !== "") this.receive(line)
				newline = pending.indexOf("\n")
			}
		})
		// The production client owns stdin errors; the test reader must not add another failure path.
		this.stdin.on("error", () => {})
	}

	send(message: WorkerMessage): void {
		this.stdout.write(encodeWorkerMessage(message))
	}

	sendRaw(chunk: string | Buffer): void {
		this.stdout.write(chunk)
	}

	nextMessage(predicate: (message: ParentMessage) => boolean = () => true): Promise<ParentMessage> {
		const index = this.queued.findIndex(predicate)
		if (index !== -1) return Promise.resolve(this.queued.splice(index, 1)[0])
		return new Promise<ParentMessage>((resolve) => this.waiters.push({ predicate, resolve }))
	}

	private receive(line: string): void {
		const parsed = parseParentLine(line)
		if (!parsed.ok) throw new Error(`The parent emitted an invalid protocol line: ${parsed.error}`)
		const message = parsed.value
		this.written.push(message)
		const index = this.waiters.findIndex((waiter) => waiter.predicate(message))
		if (index === -1) this.queued.push(message)
		else this.waiters.splice(index, 1)[0].resolve(message)
	}
}

function defaultPass(overrides: Partial<WorkerPass> = {}): WorkerPass {
	return { channels: { files: true, pullRequests: true }, deadlineMs: 60_000, epoch: 7, ...overrides }
}

function makeHost(): HostPorts {
	return {
		agentDir: AGENT_DIR,
		e2eSeam: vi.fn(() => undefined),
		now: vi.fn(() => 0),
		credentials: vi.fn((cwd: string) => ({
			token: `credential-for-${cwd}`,
			apiUrl: "https://platform.example",
			organizationId: undefined,
		})),
		gitToken: vi.fn((_host: string) => "saved-git-token"),
		endpoints: vi.fn((_cwd: string) => ({
			llmEndpoint: "https://llm.example",
			openAiBaseUrl: "https://openai.example",
			anthropicBaseUrl: "https://anthropic.example",
			experimentalOpenAiBaseUrl: "https://experimental.example",
			platformApiUrl: "https://platform.example",
			extraHostField: "must-not-cross-the-wire",
		})),
		orgPolicy: vi.fn(() => ({ resourceEnabled: vi.fn((id: string) => id === WORKER_POLICY_RESOURCES[0]) })),
		telemetryConsent: vi.fn(() => true),
		reportingConsent: vi.fn(() => undefined),
		metric: vi.fn(),
		fetch: vi.fn(async () => new Response(null)),
	}
}

const workers: ReconcileWorker[] = []

function createHarness(
	overrides: {
		seams?: Record<string, string>
		userAgent?: string
		host?: HostPorts
		spawn?: ReconcileWorkerOptions["spawn"]
		onUnexpectedExit?: ReconcileWorkerOptions["onUnexpectedExit"]
	} = {},
) {
	const children: FakeChild[] = []
	const spawnMock = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => {
		void command
		void args
		void options
		const child = new FakeChild()
		children.push(child)
		return child as unknown as ChildProcessWithoutNullStreams
	})
	const host = overrides.host ?? makeHost()
	const worker = new ReconcileWorker({
		launch: {
			command: "/worker-runtime",
			args: ["worker.js", "--flag"],
			cwd: "/worker-directory",
			env: { WORKER_ONLY: "environment" },
			build: BUILD,
		},
		agentDir: AGENT_DIR,
		host,
		seams: overrides.seams,
		userAgent: overrides.userAgent,
		spawn: overrides.spawn ?? (spawnMock as unknown as typeof spawn),
		onUnexpectedExit: overrides.onUnexpectedExit,
	})
	workers.push(worker)
	return { worker, host, children, spawnMock }
}

async function needMessage<T extends ParentMessage["type"]>(
	child: FakeChild,
	type: T,
): Promise<Extract<ParentMessage, { type: T }>> {
	const message = await child.nextMessage((candidate) => candidate.type === type)
	if (message.type !== type) throw new Error(`Expected a ${type} message`)
	return message as Extract<ParentMessage, { type: T }>
}

async function beginPass(
	harness: ReturnType<typeof createHarness>,
	pass = defaultPass(),
	signal = new AbortController().signal,
) {
	const handshaking = !harness.worker.alive
	const run = harness.worker.runPass(pass, signal)
	const child = harness.children[harness.children.length - 1]
	if (handshaking) {
		await needMessage(child, "hello")
		child.send({ type: "ready", v: PROTOCOL_VERSION, build: BUILD })
	}
	const message = await needMessage(child, "pass")
	return { run, child, message }
}

async function rejectionOf(promise: Promise<unknown>): Promise<WorkerFailure> {
	const error: unknown = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	)
	if (!(error instanceof WorkerFailure)) throw new Error("Expected the pass to reject with WorkerFailure")
	return error
}

beforeEach(() => {
	mockedDebug.mockReset()
})

afterEach(() => {
	for (const worker of workers.splice(0)) worker.kill()
	vi.useRealTimers()
	vi.restoreAllMocks()
})

describe("ReconcileWorker", () => {
	it("exposes the child pid only while the worker is live", async () => {
		const harness = createHarness()
		expect(harness.worker.pid).toBeUndefined()
		const pass = await beginPass(harness)
		expect(harness.worker.pid).toBe(4242)
		pass.child.send({ type: "done", id: pass.message.id, result: OK_RESULT })
		await pass.run
		expect(harness.worker.pid).toBe(4242)
		pass.child.emit("exit", 0, null)
		expect(harness.worker.pid).toBeUndefined()

		const restarted = await beginPass(harness)
		expect(harness.worker.pid).toBe(4242)
		restarted.child.send({ type: "done", id: restarted.message.id, result: OK_RESULT })
		await restarted.run
		harness.worker.kill()
		expect(harness.worker.pid).toBeUndefined()
	})

	it("spawns with the exact launch settings and sends a strict hello, omitting empty seams", async () => {
		const harness = createHarness({ seams: { FIRST: "one" }, userAgent: "kimchi-test-agent" })
		const run = harness.worker.runPass(defaultPass(), new AbortController().signal)
		const child = harness.children[0]
		expect(harness.spawnMock).toHaveBeenCalledExactlyOnceWith("/worker-runtime", ["worker.js", "--flag"], {
			cwd: "/worker-directory",
			env: { WORKER_ONLY: "environment" },
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		})
		const hello = await needMessage(child, "hello")
		expect(hello).toEqual({
			type: "hello",
			v: PROTOCOL_VERSION,
			build: BUILD,
			agentDir: AGENT_DIR,
			seams: { FIRST: "one" },
			userAgent: "kimchi-test-agent",
		})
		expect(child.written[0]).toEqual(hello)
		child.send({ type: "ready", v: PROTOCOL_VERSION, build: BUILD })
		const pass = await needMessage(child, "pass")
		child.send({ type: "done", id: pass.id, result: OK_RESULT })
		await run

		const emptySeams = createHarness({ seams: {} })
		const secondRun = emptySeams.worker.runPass(defaultPass(), new AbortController().signal)
		const secondChild = emptySeams.children[0]
		const secondHello = await needMessage(secondChild, "hello")
		expect(secondHello).not.toHaveProperty("seams")
		secondChild.send({ type: "ready", v: PROTOCOL_VERSION, build: BUILD })
		const secondPass = await needMessage(secondChild, "pass")
		secondChild.send({ type: "done", id: secondPass.id, result: OK_RESULT })
		await secondRun
	})

	it("resolves a pass with done and sends heartbeat then all and only the supplied pass fields", async () => {
		const harness = createHarness()
		const first = await beginPass(
			harness,
			defaultPass({ nextRepository: "/next-repository", reportingCwd: "/reporting-cwd", epoch: 42 }),
		)
		expect(first.message).toEqual({
			type: "pass",
			id: 1,
			channels: { files: true, pullRequests: true },
			deadlineMs: 60_000,
			epoch: 42,
			agentDir: AGENT_DIR,
			nextRepository: "/next-repository",
			reportingCwd: "/reporting-cwd",
		})
		const passIndex = first.child.written.indexOf(first.message)
		expect(first.child.written[passIndex - 1]?.type).toBe("heartbeat")
		first.child.send({ type: "done", id: 1, result: OK_RESULT })
		await expect(first.run).resolves.toEqual(OK_RESULT)

		const second = await beginPass(harness, defaultPass({ nextRepository: undefined, reportingCwd: undefined }))
		expect(second.message.id).toBe(2)
		expect(second.message).not.toHaveProperty("nextRepository")
		expect(second.message).not.toHaveProperty("reportingCwd")
		second.child.send({ type: "done", id: 2, result: OK_RESULT })
		await second.run
	})

	it("ignores a done message for another pass id", async () => {
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		let settled = false
		const observed = run.then(
			() => {
				settled = true
			},
			() => {
				settled = true
			},
		)

		child.send({
			type: "done",
			id: 99,
			result: { outcome: "failed", channels: { files: { outcome: "failed", error: "wrong pass" } } },
		})
		await Promise.resolve()
		expect(settled).toBe(false)

		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await expect(run).resolves.toEqual(OK_RESULT)
		await observed
	})

	it("heartbeats immediately and every 500 ms, stopping when the child exits", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		const initialHeartbeats = child.written.filter((entry) => entry.type === "heartbeat").length
		// One follows ready and another immediately precedes the pass message.
		expect(initialHeartbeats).toBe(2)
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		expect(child.written.filter((entry) => entry.type === "heartbeat")).toHaveLength(3)
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		expect(child.written.filter((entry) => entry.type === "heartbeat")).toHaveLength(4)
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await run
		child.emit("exit", 0, null)
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS * 3)
		expect(child.written.filter((entry) => entry.type === "heartbeat")).toHaveLength(4)
	})

	it("marks a pass when consecutive running heartbeats are more than 1.5 s apart", async () => {
		vi.useFakeTimers()
		let now = 0
		vi.spyOn(performance, "now").mockImplementation(() => now)
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		now = 500
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		now = 2_100
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await expect(run).resolves.toEqual({ ...OK_RESULT, heartbeatStalled: true })
	})

	it("marks a pass when done arrives before an overdue heartbeat", async () => {
		vi.useFakeTimers()
		let now = 0
		vi.spyOn(performance, "now").mockImplementation(() => now)
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		now = WORKER_HEARTBEAT_INTERVAL_MS
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		now += WORKER_HEARTBEAT_STALL_MS
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await expect(run).resolves.toEqual({ ...OK_RESULT, heartbeatStalled: true })
	})

	it("omits heartbeatStalled when done arrives before the heartbeat is overdue", async () => {
		vi.useFakeTimers()
		let now = 0
		vi.spyOn(performance, "now").mockImplementation(() => now)
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		now = WORKER_HEARTBEAT_INTERVAL_MS
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		now += WORKER_HEARTBEAT_STALL_MS - 1
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		const result = await run
		expect(result).toEqual(OK_RESULT)
		expect(result).not.toHaveProperty("heartbeatStalled")
	})

	it("omits heartbeatStalled for regular heartbeats and resets the measurement between passes", async () => {
		vi.useFakeTimers()
		let now = 0
		vi.spyOn(performance, "now").mockImplementation(() => now)
		const harness = createHarness()
		const first = await beginPass(harness)
		now = 500
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		first.child.send({ type: "done", id: first.message.id, result: OK_RESULT })
		const firstResult = await first.run
		expect(firstResult).toEqual(OK_RESULT)
		expect(firstResult).not.toHaveProperty("heartbeatStalled")

		// An idle gap is not a gap between heartbeats of a running pass.
		now = 10_000
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		const second = await beginPass(harness)
		now = 10_500
		await vi.advanceTimersByTimeAsync(WORKER_HEARTBEAT_INTERVAL_MS)
		second.child.send({ type: "done", id: second.message.id, result: OK_RESULT })
		const secondResult = await second.run
		expect(secondResult).toEqual(OK_RESULT)
		expect(secondResult).not.toHaveProperty("heartbeatStalled")
	})

	it("answers every request kind with a parser-valid minimal result", async () => {
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		let rid = 0
		const request = async (kind: RequestMessage["kind"], fields: { cwd?: string; host?: string } = {}) => {
			const id = ++rid
			child.send({ type: "request", rid: id, kind, ...fields })
			return (await needMessage(child, "reply")).result
		}

		vi.mocked(harness.host.credentials).mockReturnValueOnce({
			token: "credential",
			apiUrl: "https://platform.example",
			organizationId: "organization",
		})
		const credentials = await request("credentials", { cwd: "/repository" })
		expect(parseHostCredentials(credentials)).toEqual({
			ok: true,
			value: { token: "credential", apiUrl: "https://platform.example", organizationId: "organization" },
		})
		const withoutOrganization = await request("credentials", { cwd: "/repository" })
		expect(parseHostCredentials(withoutOrganization).ok).toBe(true)
		expect(withoutOrganization).not.toHaveProperty("organizationId")

		const endpoints = await request("endpoints", { cwd: "/repository" })
		expect(parseHostEndpoints(endpoints).ok).toBe(true)
		expect(Object.keys(endpoints as Record<string, unknown>).sort()).toEqual(
			["llmEndpoint", "openAiBaseUrl", "anthropicBaseUrl", "experimentalOpenAiBaseUrl", "platformApiUrl"].sort(),
		)
		expect(endpoints).not.toHaveProperty("extraHostField")

		const policy = await request("policy")
		expect(parsePolicyReply(policy)).toEqual({
			ok: true,
			value: { resources: { "extensions.cost-per-pr": true } },
		})
		const consent = await request("consent")
		expect(parseConsentReply(consent)).toEqual({ ok: true, value: { consent: true } })

		const readReportingConsent = harness.host.reportingConsent
		if (!readReportingConsent) throw new Error("The fake host must provide reportingConsent")
		vi.mocked(readReportingConsent).mockReturnValueOnce("on")
		const reportingConsent = await request("reportingConsent")
		expect(parseReportingConsentReply(reportingConsent)).toEqual({
			ok: true,
			value: { reportingConsent: "on" },
		})
		const noReportingConsent = await request("reportingConsent")
		expect(noReportingConsent).toEqual({})
		expect(parseReportingConsentReply(noReportingConsent).ok).toBe(true)

		const gitToken = await request("gitToken", { host: "github.com" })
		expect(parseGitTokenReply(gitToken)).toEqual({ ok: true, value: { token: "saved-git-token" } })
		vi.mocked(harness.host.gitToken).mockReturnValueOnce(undefined)
		const noGitToken = await request("gitToken", { host: "github.com" })
		expect(noGitToken).toEqual({})
		expect(parseGitTokenReply(noGitToken).ok).toBe(true)

		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await run
	})

	it("returns null for a throwing host read and a missing cwd, then still completes the pass", async () => {
		const harness = createHarness()
		vi.mocked(harness.host.credentials).mockImplementation(() => {
			throw new Error("a credential and local path that must not be logged")
		})
		const { run, child, message } = await beginPass(harness)
		child.send({ type: "request", rid: 1, kind: "credentials", cwd: "/repository" })
		expect((await needMessage(child, "reply")).result).toBeNull()
		child.send({ type: "request", rid: 2, kind: "credentials" })
		expect((await needMessage(child, "reply")).result).toBeNull()
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker: host %s read failed", "credentials")
		expect(mockedDebug).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("local path"))
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await expect(run).resolves.toEqual(OK_RESULT)
	})

	it("forwards metrics and ignores a throwing metric hook", async () => {
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		vi.mocked(harness.host.metric)
			.mockImplementationOnce(() => {})
			.mockImplementationOnce(() => {
				throw new Error("telemetry failed")
			})
		child.send({ type: "metric", metric: { kind: "reconciliation" } })
		child.send({ type: "metric", metric: { kind: "queueDepth", value: 3 } })
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await expect(run).resolves.toEqual(OK_RESULT)
		expect(harness.host.metric).toHaveBeenNthCalledWith(1, { kind: "reconciliation" })
		expect(harness.host.metric).toHaveBeenNthCalledWith(2, { kind: "queueDepth", value: 3 })
	})

	it("rejects every handshake failure as handshake and kills the child", async () => {
		vi.useFakeTimers()
		const cases: {
			name: string
			respond: (child: FakeChild) => void
			advanceMs?: number
			message?: string
		}[] = [
			{
				name: "worker refusal",
				respond: (child) => child.send({ type: "error", message: "handshake refused" }),
				message: "handshake refused",
			},
			{
				name: "build mismatch",
				respond: (child) => child.send({ type: "ready", v: PROTOCOL_VERSION, build: "different-build" }),
			},
			{
				name: "version mismatch",
				respond: (child) => child.send({ type: "ready", v: PROTOCOL_VERSION + 1, build: BUILD }),
			},
			{ name: "ready timeout", respond: () => {}, advanceMs: WORKER_READY_TIMEOUT_MS },
			{ name: "early exit", respond: (child) => child.emit("exit", 9, null) },
		]
		for (const testCase of cases) {
			const harness = createHarness()
			const run = harness.worker.runPass(defaultPass(), new AbortController().signal)
			const child = harness.children[0]
			await needMessage(child, "hello")
			const rejection = rejectionOf(run)
			testCase.respond(child)
			if (testCase.advanceMs !== undefined) await vi.advanceTimersByTimeAsync(testCase.advanceMs)
			const error = await rejection
			expect(error.kind, testCase.name).toBe("handshake")
			if (testCase.message) expect(error.message).toContain(testCase.message)
			expect(child.kill, testCase.name).toHaveBeenCalledOnce()
			expect(harness.worker.alive).toBe(false)
		}
	})

	it("rejects an unparsable line before ready as handshake without echoing it and kills the child", async () => {
		const harness = createHarness()
		const run = harness.worker.runPass(defaultPass(), new AbortController().signal)
		const child = harness.children[0]
		await needMessage(child, "hello")
		const rejection = rejectionOf(run)
		child.sendRaw("not json at all\n")
		const error = await rejection
		expect(error.kind).toBe("handshake")
		expect(error.message).not.toContain("not json at all")
		expect(child.kill).toHaveBeenCalledOnce()
	})

	it("rejects a throwing spawn with kind spawn", async () => {
		const throwingSpawn = vi.fn(
			(_command: string, _args: readonly string[], _options: SpawnOptions): ChildProcessWithoutNullStreams => {
				throw new Error("runtime is missing")
			},
		)
		const harness = createHarness({ spawn: throwingSpawn as unknown as typeof spawn })
		const error = await rejectionOf(harness.worker.runPass(defaultPass(), new AbortController().signal))
		expect(error.kind).toBe("spawn")
		expect(error.message).toContain("runtime is missing")
		expect(throwingSpawn).toHaveBeenCalledOnce()
	})

	it("cancels once, accepts canceled done, and enforces the cancellation grace timeout", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const firstController = new AbortController()
		const first = await beginPass(harness, defaultPass(), firstController.signal)
		firstController.abort()
		const cancel = await needMessage(first.child, "cancel")
		expect(cancel).toEqual({ type: "cancel", id: first.message.id })
		expect(first.child.written.filter((entry) => entry.type === "cancel")).toHaveLength(1)
		first.child.send({ type: "done", id: first.message.id, result: CANCELED_RESULT })
		await expect(first.run).resolves.toEqual(CANCELED_RESULT)

		const secondController = new AbortController()
		const second = await beginPass(harness, defaultPass(), secondController.signal)
		secondController.abort()
		await needMessage(second.child, "cancel")
		const rejection = rejectionOf(second.run)
		await vi.advanceTimersByTimeAsync(WORKER_CANCEL_GRACE_MS)
		const error = await rejection
		expect(error.kind).toBe("timeout")
		expect(second.child.kill).toHaveBeenCalledOnce()
		expect(second.child.written.filter((entry) => entry.type === "cancel")).toHaveLength(2)
	})

	it("rejects an already-aborted signal as stopped without spawning", async () => {
		const harness = createHarness()
		const controller = new AbortController()
		controller.abort()
		const error = await rejectionOf(harness.worker.runPass(defaultPass(), controller.signal))
		expect(error.kind).toBe("stopped")
		expect(harness.spawnMock).not.toHaveBeenCalled()
		expect(harness.children).toHaveLength(0)
	})

	it("enforces deadline plus grace as a timeout backstop and kills the child", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const deadlineMs = 1_000
		const { run, child } = await beginPass(harness, defaultPass({ deadlineMs }))
		const rejection = rejectionOf(run)
		await vi.advanceTimersByTimeAsync(deadlineMs + WORKER_DEADLINE_GRACE_MS)
		const error = await rejection
		expect(error.kind).toBe("timeout")
		expect(child.kill).toHaveBeenCalledOnce()
	})

	it("destroys stdin and escalates a deadline kill to SIGKILL when the child ignores SIGTERM", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const { run, child } = await beginPass(harness, defaultPass({ deadlineMs: 1_000 }))
		child.ignoreTerm = true
		const destroy = vi.spyOn(child.stdin, "destroy")
		const rejection = rejectionOf(run)
		await vi.advanceTimersByTimeAsync(1_000 + WORKER_DEADLINE_GRACE_MS)
		await rejection
		expect(destroy).toHaveBeenCalledOnce()
		expect(child.kill).toHaveBeenCalledOnce()
		expect(child.kill.mock.calls[0]).toEqual([])
		await vi.advanceTimersByTimeAsync(WORKER_KILL_GRACE_MS)
		expect(child.kill).toHaveBeenCalledTimes(2)
		expect(child.kill).toHaveBeenNthCalledWith(2, "SIGKILL")
	})

	it("does not escalate a deadline kill when the plain kill exits the child", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const { run, child } = await beginPass(harness, defaultPass({ deadlineMs: 1_000 }))
		const destroy = vi.spyOn(child.stdin, "destroy")
		const rejection = rejectionOf(run)
		await vi.advanceTimersByTimeAsync(1_000 + WORKER_DEADLINE_GRACE_MS)
		await rejection
		expect(destroy).toHaveBeenCalledOnce()
		expect(child.kill).toHaveBeenCalledOnce()
		expect(child.kill.mock.calls[0]).toEqual([])
		await vi.advanceTimersByTimeAsync(WORKER_KILL_GRACE_MS)
		expect(child.kill).toHaveBeenCalledOnce()
	})

	it("force kills through stdin and SIGKILL without leaving a grace timer", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await run
		const destroy = vi.spyOn(child.stdin, "destroy")
		harness.worker.kill({ force: true })
		expect(destroy).toHaveBeenCalledOnce()
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL")
		await vi.advanceTimersByTimeAsync(WORKER_KILL_GRACE_MS * 2)
		expect(child.kill).toHaveBeenCalledOnce()
	})

	it("rejects a child exit during a pass as crash and restarts with the next pass id", async () => {
		const harness = createHarness()
		const first = await beginPass(harness)
		const rejection = rejectionOf(first.run)
		first.child.emit("exit", 23, null)
		const error = await rejection
		expect(error.kind).toBe("crash")
		expect(error.message).toContain("23")
		expect(harness.worker.alive).toBe(false)

		const second = await beginPass(harness)
		expect(harness.children).toHaveLength(2)
		expect(second.message.id).toBe(2)
		second.child.send({ type: "done", id: 2, result: OK_RESULT })
		await second.run
	})

	it("rejects an unparsable line as protocol without echoing it and kills the child", async () => {
		const harness = createHarness()
		const { run, child } = await beginPass(harness)
		const rejection = rejectionOf(run)
		const invalidLine = "not-json Bearer abc.def.ghi-secret-token-value"
		child.sendRaw(`${invalidLine}\n`)
		const error = await rejection
		expect(error.kind).toBe("protocol")
		expect(error.message).not.toContain(invalidLine)
		expect(error.message).not.toContain("abc.def.ghi-secret-token-value")
		expect(child.kill).toHaveBeenCalledOnce()
	})

	it("handles a message split across chunks and multiple messages in one chunk", async () => {
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		const splitMessage = Buffer.from(
			encodeWorkerMessage({ type: "progress", id: message.id, note: "progress-héllo" }),
			"utf8",
		)
		// Split inside the multi-byte character to exercise StringDecoder, not just string slicing.
		const splitAt = splitMessage.indexOf(Buffer.from("é", "utf8")) + 1
		child.sendRaw(splitMessage.subarray(0, splitAt))
		child.sendRaw(splitMessage.subarray(splitAt))
		child.sendRaw(
			encodeWorkerMessage({ type: "progress", id: message.id, note: "finishing" }) +
				encodeWorkerMessage({ type: "done", id: message.id, result: OK_RESULT }),
		)
		await expect(run).resolves.toEqual(OK_RESULT)
	})

	it("throws a plain Error when a second pass overlaps one in flight", async () => {
		const harness = createHarness()
		const first = await beginPass(harness)
		let secondError: unknown
		try {
			harness.worker.runPass(defaultPass(), new AbortController().signal)
		} catch (error) {
			secondError = error
		}
		expect(secondError).toBeInstanceOf(Error)
		expect(secondError).not.toBeInstanceOf(WorkerFailure)
		expect((secondError as Error).message).toBe("A reconciliation worker runs one pass at a time")
		first.child.send({ type: "done", id: first.message.id, result: OK_RESULT })
		await first.run
	})

	it("does not write heartbeats after stop ends stdin", async () => {
		vi.useFakeTimers()
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await run

		const linesBeforeStop = child.written.length
		const stopping = harness.worker.stop()
		const write = vi.spyOn(child.stdin, "write")
		const linesAfterStop = child.written.length
		expect(linesAfterStop).toBe(linesBeforeStop)
		await vi.advanceTimersByTimeAsync(600)
		expect(write).not.toHaveBeenCalled()
		expect(child.written).toHaveLength(linesAfterStop)

		child.emit("exit", 0, null)
		await expect(stopping).resolves.toBeUndefined()
	})

	it("stops politely, kills after the stop wait, handles no child, and tolerates repeated kill", async () => {
		vi.useFakeTimers()
		const noChild = createHarness()
		await expect(noChild.worker.stop()).resolves.toBeUndefined()
		expect(noChild.spawnMock).not.toHaveBeenCalled()

		const graceful = createHarness()
		const first = await beginPass(graceful)
		first.child.send({ type: "done", id: first.message.id, result: OK_RESULT })
		await first.run
		const gracefulStop = graceful.worker.stop()
		expect(first.child.stdin.writableEnded).toBe(true)
		first.child.emit("exit", 0, null)
		await expect(gracefulStop).resolves.toBeUndefined()
		expect(first.child.kill).not.toHaveBeenCalled()

		const forced = createHarness()
		const second = await beginPass(forced)
		second.child.send({ type: "done", id: second.message.id, result: OK_RESULT })
		await second.run
		const forcedStop = forced.worker.stop()
		await vi.advanceTimersByTimeAsync(WORKER_STOP_WAIT_MS)
		await expect(forcedStop).resolves.toBeUndefined()
		expect(second.child.kill).toHaveBeenCalledOnce()
		expect(() => {
			forced.worker.kill()
			forced.worker.kill()
		}).not.toThrow()
	})

	it("unrefs after a pass settles and refs the child when the next pass starts", async () => {
		const harness = createHarness()
		const first = await beginPass(harness)
		expect(first.child.ref).toHaveBeenCalled()
		first.child.unref.mockClear()
		first.child.send({ type: "done", id: first.message.id, result: OK_RESULT })
		await first.run
		expect(first.child.unref).toHaveBeenCalled()
		first.child.ref.mockClear()
		const second = await beginPass(harness)
		expect(second.child.ref).toHaveBeenCalledOnce()
		second.child.send({ type: "done", id: second.message.id, result: OK_RESULT })
		await second.run
	})

	it("reports abnormal idle crashes and excludes idle EOF and intentional kills", async () => {
		const onUnexpectedExit = vi.fn()
		const { run, child } = await beginPass(createHarness({ onUnexpectedExit }))
		child.send({ type: "done", id: 1, result: OK_RESULT })
		await run
		child.emit("exit", 17, null)
		expect(onUnexpectedExit).toHaveBeenCalledOnce()
		const failure = onUnexpectedExit.mock.calls[0][0]
		expect(failure).toBeInstanceOf(WorkerFailure)
		expect(failure.kind).toBe("crash")
		expect(failure.message).toContain("exit code 17")

		const clean = createHarness({ onUnexpectedExit })
		const second = await beginPass(clean)
		second.child.send({ type: "done", id: 1, result: OK_RESULT })
		await second.run
		second.child.emit("exit", 0, null)
		expect(onUnexpectedExit).toHaveBeenCalledOnce()

		const controlled = createHarness({ onUnexpectedExit })
		const { run: thirdRun, child: thirdChild } = await beginPass(controlled)
		thirdChild.send({ type: "done", id: 1, result: OK_RESULT })
		await thirdRun
		controlled.worker.kill()
		expect(onUnexpectedExit).toHaveBeenCalledOnce()
	})

	it("redacts bearer tokens from worker stderr before logging", async () => {
		const harness = createHarness()
		const { run, child, message } = await beginPass(harness)
		const secret = "abc.def.ghi-secret-token-value"
		child.stderr.write(`worker logged Bearer ${secret}\n`)
		await vi.waitFor(() => expect(mockedDebug).toHaveBeenCalled())
		expect(mockedDebug).toHaveBeenCalledWith("Reconcile worker: %s", "worker logged Bearer [redacted]")
		expect(mockedDebug.mock.calls.flat().join(" ")).not.toContain(secret)
		child.send({ type: "done", id: message.id, result: OK_RESULT })
		await run
	})
})
