import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { RiskScore } from "./types.js"

/** A call this session would ask its user about, with everything its prompt here would show. */
export interface ForwardedCall {
	toolName: string
	input: Record<string, unknown>
	/** The classifier's reason, shown under the call in the prompt here. */
	subtitle?: string
	riskScore?: RiskScore
	/** The other session's user must decide it, not that session's agent. */
	needsPerson: boolean
}

/** A questionnaire another session answers: what the agent is told to do, and the session it names. */
export interface HeldQuestionnaire {
	reason: string
	to: string
}

/** Allow, deny with what this session's agent is told, or cancel the call with its turn. */
export type RoutedApproval = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "aborted" }

/** What a session working on another session's request lets permissions see; session messages registers it. */
export interface RequesterHooks {
	/**
	 * True when the next questionnaire is held for another session or asks this session's user on another
	 * session's behalf: no sign that this session wants to plan.
	 */
	questionnaireForAnotherSession(ctx: ExtensionContext): boolean
	/** Called as the questionnaire runs: held for another session, or undefined to ask this session's user. */
	holdQuestionnaire(ctx: ExtensionContext): HeldQuestionnaire | undefined
	/**
	 * Undefined keeps the prompt here at once. Otherwise the promise settles with the other session's decision, or
	 * with undefined when none came, and the prompt shows here after all.
	 */
	routeApproval(
		ctx: ExtensionContext,
		call: ForwardedCall,
		signal: AbortSignal,
	): Promise<RoutedApproval | undefined> | undefined
}

/** Keyed by session ID like the permission mode these hooks protect. */
const registered = new Map<string, RequesterHooks>()

/** Returns the removal; removing a replaced registration leaves its successor in place. */
export function registerRequesterHooks(sessionId: string, hooks: RequesterHooks): () => void {
	registered.set(sessionId, hooks)
	return () => {
		if (registered.get(sessionId) === hooks) registered.delete(sessionId)
	}
}

export const questionnaireForAnotherSession = (ctx: ExtensionContext): boolean =>
	registered.get(ctx.sessionManager.getSessionId())?.questionnaireForAnotherSession(ctx) === true

export const holdQuestionnaire = (ctx: ExtensionContext): HeldQuestionnaire | undefined =>
	registered.get(ctx.sessionManager.getSessionId())?.holdQuestionnaire(ctx)

export const routeApproval = (ctx: ExtensionContext, call: ForwardedCall, signal: AbortSignal) =>
	registered.get(ctx.sessionManager.getSessionId())?.routeApproval(ctx, call, signal)
