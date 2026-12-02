/**
 * A host can run a session's `session_start` handlers before it can show the
 * session's events. ACP does: `bindExtensions` emits `session_start` before the
 * server subscribes to the session and registers it, so a turn an extension
 * starts from there reaches the client without its run start and end, mixed
 * into the load replay. Work that starts a turn on its own waits here.
 *
 * Only such a host marks a session pending. The TUI never does, so there the
 * work runs at once.
 *
 * One id has at most one pending mark at a time: the ACP server runs loads of
 * one id one after another, and a new session gets a fresh id. A second mark
 * would replace the first one's queue.
 */
const waitersBySession = new Map<string, Array<() => void>>()

/** The host calls this before it binds the session's extensions. */
export function markSessionPending(sessionId: string): void {
	waitersBySession.set(sessionId, [])
}

/** The host calls this once it shows the session's events. Runs the queued work in order. */
export function markSessionReady(sessionId: string): void {
	const waiters = waitersBySession.get(sessionId)
	waitersBySession.delete(sessionId)
	for (const run of waiters ?? []) {
		try {
			run()
		} catch (error) {
			// One failing waiter must not keep the others from running.
			console.error(`session ${sessionId}: work queued until the session was ready failed:`, error)
		}
	}
}

/** The host calls this when binding failed. The session never runs, so its queued work is dropped. */
export function discardPendingSession(sessionId: string): void {
	waitersBySession.delete(sessionId)
}

/** Runs `run` now, or once the host marks the session ready. */
export function whenSessionReady(sessionId: string, run: () => void): void {
	const waiters = waitersBySession.get(sessionId)
	if (waiters) waiters.push(run)
	else run()
}
