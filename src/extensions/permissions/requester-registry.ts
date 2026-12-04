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

/** How one questionnaire call goes. */
export interface QuestionnaireRoute {
	/** Held for another session. */
	held?: HeldQuestionnaire
	/** Held, or asking this session's user on another session's behalf: no sign this session wants to plan. */
	forAnotherSession: boolean
}

/** Allow, deny with what this session's agent is told, or cancel the call with its turn. */
export type RoutedApproval = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "aborted" }

/** What a session working on another session's request lets permissions see; session messages registers it. */
export interface RequesterHooks {
	/**
	 * Decides a questionnaire call once, when it is made, so the plan-mode check and the tool act on the same answer;
	 * asking again for the same call returns the same route.
	 */
	routeQuestionnaire(ctx: ExtensionContext, toolCallId: string): QuestionnaireRoute
	/** The route decided for a call, removed as its tool runs. Undefined: the call asks this session's user. */
	takeQuestionnaireRoute(toolCallId: string): QuestionnaireRoute | undefined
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

/** Keyed by session ID like the permission mode these hooks protect; registrations stack across reattaches. */
const registered = new Map<string, RequesterHooks[]>()

function latest(sessionId: string): RequesterHooks | undefined {
	const values = registered.get(sessionId)
	return values?.[values.length - 1]
}

/** Returns the removal; registrations stack for session reattach so removing one leaves live siblings in place. */
export function registerRequesterHooks(sessionId: string, hooks: RequesterHooks): () => void {
	const values = registered.get(sessionId) ?? []
	values.push(hooks)
	registered.set(sessionId, values)
	let cleaned = false
	return () => {
		if (cleaned) return
		cleaned = true
		const index = values.lastIndexOf(hooks)
		if (index === -1) return
		values.splice(index, 1)
		if (values.length === 0) registered.delete(sessionId)
	}
}

export const routeQuestionnaire = (ctx: ExtensionContext, toolCallId: string): QuestionnaireRoute | undefined =>
	latest(ctx.sessionManager.getSessionId())?.routeQuestionnaire(ctx, toolCallId)

export const takeQuestionnaireRoute = (ctx: ExtensionContext, toolCallId: string): QuestionnaireRoute | undefined =>
	latest(ctx.sessionManager.getSessionId())?.takeQuestionnaireRoute(toolCallId)

export const routeApproval = (ctx: ExtensionContext, call: ForwardedCall, signal: AbortSignal) =>
	latest(ctx.sessionManager.getSessionId())?.routeApproval(ctx, call, signal)
