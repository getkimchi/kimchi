import type { ExtensionContext } from "@earendil-works/pi-coding-agent"

/**
 * Another extension can hold a session's next questionnaire instead of asking its user (session messages sends it
 * to the session that asked for the work). A held questionnaire asks nobody here, so it must not switch the session
 * to plan mode. Keyed by session ID like the permission mode it protects.
 */
const holds = new Map<string, (ctx: ExtensionContext) => boolean>()

/** Returns the removal; removing a replaced registration leaves its successor in place. */
export function registerQuestionnaireHold(
	sessionId: string,
	holdsNext: (ctx: ExtensionContext) => boolean,
): () => void {
	holds.set(sessionId, holdsNext)
	return () => {
		if (holds.get(sessionId) === holdsNext) holds.delete(sessionId)
	}
}

export const questionnaireHeld = (ctx: ExtensionContext): boolean =>
	holds.get(ctx.sessionManager.getSessionId())?.(ctx) === true
