// Marks a slash-command handler's own async work, per session, so a surface
// that cannot show notifications (ACP plain clients) can send them as reply
// text instead.
//
// A counter alone cannot tell the command's notifies from other work in the
// session. Async context alone would follow a turn the command queued. The
// scope needs both: async context identifies the work, and the open token ends
// mirroring when the handler's promise settles.
//
// No imports from src/modes/: extensions open the scope and ACP reads it.

import { AsyncLocalStorage } from "node:async_hooks"

const commandReplyScopes = new AsyncLocalStorage<{ sessionId: string; token: symbol }>()
const openTokens = new Set<symbol>()

export async function withCommandReplyScope<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
	const token = Symbol(sessionId)
	openTokens.add(token)
	try {
		return await commandReplyScopes.run({ sessionId, token }, run)
	} finally {
		openTokens.delete(token)
	}
}

export function isInCommandReplyScope(sessionId: string): boolean {
	const scope = commandReplyScopes.getStore()
	return scope?.sessionId === sessionId && openTokens.has(scope.token)
}

export function resetCommandReplyScopesForTests(): void {
	openTokens.clear()
}
