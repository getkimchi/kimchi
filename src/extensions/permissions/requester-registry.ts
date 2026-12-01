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
	/** The asking call's folder, which paths in the input are relative to; a subagent's in a worktree is its own. */
	cwd: string
	/**
	 * The agent ID of the subagent whose call this is; absent for the session's own calls. A subagent's call may be
	 * sent only to the session whose request that subagent was started for.
	 */
	worker?: string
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

/** Keyed by session ID like the permission mode these hooks protect. */
const registered = new Map<string, RequesterHooks>()

/** Returns the removal; removing a replaced registration leaves its successor in place. */
export function registerRequesterHooks(sessionId: string, hooks: RequesterHooks): () => void {
	registered.set(sessionId, hooks)
	return () => {
		if (registered.get(sessionId) === hooks) registered.delete(sessionId)
	}
}

export const routeQuestionnaire = (ctx: ExtensionContext, toolCallId: string): QuestionnaireRoute | undefined =>
	registered.get(ctx.sessionManager.getSessionId())?.routeQuestionnaire(ctx, toolCallId)

export const takeQuestionnaireRoute = (ctx: ExtensionContext, toolCallId: string): QuestionnaireRoute | undefined =>
	registered.get(ctx.sessionManager.getSessionId())?.takeQuestionnaireRoute(toolCallId)

export const routeApproval = (ctx: ExtensionContext, call: ForwardedCall, signal: AbortSignal) =>
	registered.get(ctx.sessionManager.getSessionId())?.routeApproval(ctx, call, signal)
