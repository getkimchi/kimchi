import { AsyncLocalStorage } from "node:async_hooks"

// A slash command can queue an ordinary agent turn (for example by sending a user message) and return. The
// prompt that ran the command then resolves as "handled" before that turn starts streaming. A host that owns
// the prompt (the ACP server) wraps it in a tracker, and the command announces the turn it queued, so the
// host can keep the prompt open until that turn has started and drained.
export class CommandTurnTracker {
	/** A command announced an ordinary turn it queued. */
	queued = false
	hasStarted = false
	private release = () => {}
	private releaseCancellation = () => {}
	/** Resolves when a turn started or an extension failed, so the host never waits forever. */
	readonly start = new Promise<void>((resolve) => {
		this.release = resolve
	})
	/** Resolves only when a queued turn is discarded, unlike `start`, which may already be resolved. */
	readonly cancellation = new Promise<void>((resolve) => {
		this.releaseCancellation = resolve
	})

	constructor(readonly sessionId: string) {}

	markStarted(): void {
		this.hasStarted = true
		this.release()
	}

	/** Release a command without an ordinary turn ever starting, so its prompt cannot hang. */
	cancel(): void {
		this.queued = false
		this.release()
		this.releaseCancellation()
	}

	/** Run the prompt so commands it dispatches can reach this tracker through `announceQueuedTurn`. */
	run<T>(prompt: () => Promise<T>): Promise<T> {
		return trackers.run(this, prompt)
	}
}

const trackers = new AsyncLocalStorage<CommandTurnTracker>()

/** Called by a command after it queued an ordinary turn. Returns its tracker for cancellation, if one is active. */
export function announceQueuedTurn(sessionId: string): CommandTurnTracker | undefined {
	const tracker = trackers.getStore()
	if (tracker?.sessionId === sessionId) {
		tracker.queued = true
		return tracker
	}
	return undefined
}
