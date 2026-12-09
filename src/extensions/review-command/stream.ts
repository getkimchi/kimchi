import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent"
import type { ReviewPanelChildUsage } from "../review-panel/types.js"
import { flushRawStdout, writeRawStdout } from "./print-output.js"
import { ReviewProgressEvents, type ReviewProgressModel } from "./progress-events.js"

export const REVIEW_PRINT_GRACE_MS = 60_000
export const REVIEW_PRINT_EXIT_MARGIN_MS = 3_000
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

let jsonEnabled = false
let settled = false
let progressEvents: ReviewProgressEvents | undefined
let termination: ReviewPrintTermination | undefined

export interface ReviewPrintTerminationOptions {
	deadlineMs: number
	abort: (reason: unknown) => void
	/** @internal Test-only watchdog shortening; production keeps the fixed 60 s grace. */
	graceMs?: number
	/** @internal Test-only final margin; production exits three seconds before KILL. */
	exitMarginMs?: number
}

function writeJson(value: unknown): void {
	writeRawStdout(`${JSON.stringify(value)}\n`)
}

export function configureReviewPrintStream(enabled: boolean): void {
	progressEvents?.close()
	jsonEnabled = enabled
	settled = false
	progressEvents = enabled ? new ReviewProgressEvents((event) => writeJson(event)) : undefined
}

export function emitReviewSystemMessage(ctx: ExtensionCommandContext, pi: ExtensionAPI): void {
	if (!jsonEnabled) return
	const active = new Set(pi.getActiveTools())
	const message = {
		role: "system",
		content: ctx.getSystemPrompt(),
		timestamp: Date.now(),
		toolsAdded: pi.getAllTools().filter((tool) => active.has(tool.name)),
	}
	writeJson({ type: "message_start", message })
	writeJson({ type: "message_end", message })
}

export function emitReviewChildUsage(usage: ReviewPanelChildUsage): void {
	if (!jsonEnabled) return
	writeJson({ type: "child_usage", ...usage })
}

export function updateReviewPrintProgress(model: ReviewProgressModel): void {
	if (!jsonEnabled || settled) return
	progressEvents?.update(model)
}

export function emitReviewAgentSettled(): void {
	if (!jsonEnabled || settled) return
	progressEvents?.flush()
	settled = true
	writeJson({ type: "agent_settled", aborted: false })
}

export async function flushReviewPrintEvents(): Promise<void> {
	progressEvents?.flush()
	await flushRawStdout()
}

type RawSignalListener = NodeJS.SignalsListener & { listener?: NodeJS.SignalsListener }

function sameListenerRegistration(left: RawSignalListener, right: RawSignalListener): boolean {
	if (left === right) return true
	return (
		(left.listener ?? left) === (right.listener ?? right) &&
		(typeof left.listener === "function") === (typeof right.listener === "function")
	)
}

/** Scoped replacement for upstream print-mode's immediate signal disposal. Only
 * an active review command installs this; ordinary print sessions are untouched. */
export class ReviewPrintTermination {
	private readonly previous = new Map<NodeJS.Signals, NodeJS.SignalsListener[]>()
	private readonly abortController = new AbortController()
	private timer: ReturnType<typeof setTimeout> | undefined
	private terminated = false
	private finished = false
	private forced = false
	private signalExitCode: 129 | 130 | 143 = 143
	private readonly terminateHandler = (signal: NodeJS.Signals) => this.terminate(signal)

	constructor(private readonly options: ReviewPrintTerminationOptions) {}

	get signal(): AbortSignal {
		return this.abortController.signal
	}

	start(): void {
		const signals: NodeJS.Signals[] =
			process.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGHUP", "SIGINT"]
		for (const signal of signals) {
			const listeners = process.rawListeners(signal) as NodeJS.SignalsListener[]
			this.previous.set(signal, listeners)
			for (const listener of listeners) process.off(signal, listener)
			process.on(signal, this.terminateHandler)
		}
		const exitAt =
			this.options.deadlineMs +
			(this.options.graceMs ?? REVIEW_PRINT_GRACE_MS) -
			(this.options.exitMarginMs ?? REVIEW_PRINT_EXIT_MARGIN_MS)
		const expire = () => {
			if (this.finished) return
			if (Date.now() < exitAt) {
				arm()
				return
			}
			this.forced = true
			this.terminated = true
			this.options.abort(new Error("Review print finalization grace expired."))
			this.abortController.abort(new Error("Review print finalization grace expired."))
			emitReviewAgentSettled()
			void flushReviewPrintEvents().finally(() => {
				process.exitCode = this.signalExitCode
				// Last-resort watchdog only. Normal signal finalization returns through
				// the ordinary print host and never needs an immediate process.exit.
				process.exit(this.signalExitCode)
			})
		}
		const arm = () => {
			this.timer = setTimeout(expire, Math.min(Math.max(0, exitAt - Date.now()), MAX_TIMER_DELAY_MS))
			this.timer.unref?.()
		}
		arm()
	}

	private terminate(signal: NodeJS.Signals): void {
		if (this.finished) return
		const exitCode = signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143
		if (this.terminated) {
			this.forced = true
			process.exit(exitCode)
		} else {
			this.terminated = true
			this.signalExitCode = exitCode
			const reason = new Error(`Review print received ${signal}; finalizing durable review output.`)
			this.options.abort(reason)
			this.abortController.abort(reason)
			process.exitCode = exitCode
		}
	}

	async finish(): Promise<void> {
		if (this.finished) return
		this.finished = true
		if (this.timer) clearTimeout(this.timer)
		emitReviewAgentSettled()
		await flushReviewPrintEvents()
		for (const [signal, listeners] of this.previous) {
			process.off(signal, this.terminateHandler)
			const current = process.rawListeners(signal) as RawSignalListener[]
			for (const listener of listeners) {
				const existing = current.findIndex((candidate) => sameListenerRegistration(listener, candidate))
				if (existing >= 0) current.splice(existing, 1)
				else process.on(signal, listener)
			}
		}
		this.previous.clear()
		termination = undefined
		if (this.terminated && !this.forced) process.exitCode = this.signalExitCode
	}
}

export function startReviewPrintTermination(options: ReviewPrintTerminationOptions): ReviewPrintTermination {
	if (termination) throw new Error("A review print finalization scope is already active.")
	termination = new ReviewPrintTermination(options)
	termination.start()
	return termination
}
