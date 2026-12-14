import { AsyncLocalStorage } from "node:async_hooks"

// ACP plain clients cannot show pi_notify. While a slash-command handler runs,
// its own notifications can therefore be mirrored as ordinary assistant text.
// The token is closed when the handler settles, so any turn it queued inherits
// a closed token and none of the turn's later notifications are mirrored.
interface CommandReplyScope {
	sessionId: string
	open: boolean
}

const scopes = new AsyncLocalStorage<CommandReplyScope>()

export async function withCommandReplyScope<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
	const scope = { sessionId, open: true }
	try {
		return await scopes.run(scope, run)
	} finally {
		scope.open = false
	}
}

export function isInCommandReplyScope(sessionId: string): boolean {
	const scope = scopes.getStore()
	return scope?.open === true && scope.sessionId === sessionId
}
