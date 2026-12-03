import { InteractiveMode } from "@earendil-works/pi-coding-agent"

interface InteractiveUserBashSession {
	session: { sessionManager: object; readonly isBashRunning: boolean }
}

const userBashBySessionManager = new WeakMap<object, () => boolean>()

/** True while a `!` command the user typed runs in the session of `sessionManager`.
 *  Extensions cannot see this through their context. */
export function isUserBashRunning(sessionManager: object): boolean {
	return userBashBySessionManager.get(sessionManager)?.() ?? false
}

export function registerInteractiveUserBash(mode: InteractiveUserBashSession): void {
	// Bound to this session: after a session switch, the old manager must not
	// read the new session's state.
	const session = mode.session
	userBashBySessionManager.set(session.sessionManager, () => session.isBashRunning)
}

/** Expose whether a `!` command runs, so the stop dialog can leave an Esc that aborted it alone. */
export function applyInteractiveUserBashPatch(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype adapter
	const prototype = InteractiveMode.prototype as any
	if (prototype.__kimchiUserBashPatched) return
	prototype.__kimchiUserBashPatched = true

	const bindCurrentSessionExtensions = prototype.bindCurrentSessionExtensions
	if (typeof bindCurrentSessionExtensions !== "function") {
		// Without the hook every Esc that aborts a `!` command would also open the stop dialog.
		console.warn("user-bash patch: InteractiveMode.bindCurrentSessionExtensions not found, `!` state unknown")
		return
	}
	prototype.bindCurrentSessionExtensions = async function patchedBindCurrentSessionExtensions(...args: unknown[]) {
		const result = await bindCurrentSessionExtensions.apply(this, args)
		registerInteractiveUserBash(this)
		return result
	}
}
