import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { ApprovalOutcome } from "./prompts.js"

/** Another session's decision: allow once, or deny with what this session's agent is told. */
export type RoutedApproval = Extract<ApprovalOutcome, { kind: "allow-once" | "deny-with-feedback" }>

/** Undefined when it does not decide this prompt; a promise resolving to undefined when the decision did not come. */
type ApprovalRoute = (
	ctx: ExtensionContext,
	toolName: string,
	input: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<RoutedApproval | undefined> | undefined

/**
 * Another extension can have a session's permission prompts decided elsewhere (session messages asks the session
 * whose request this one works on); without a decision the prompt shows here. Keyed by session ID like the
 * questionnaire holds.
 */
const routes = new Map<string, ApprovalRoute>()

/** Returns the removal; removing a replaced registration leaves its successor in place. */
export function registerApprovalRoute(sessionId: string, route: ApprovalRoute): () => void {
	routes.set(sessionId, route)
	return () => {
		if (routes.get(sessionId) === route) routes.delete(sessionId)
	}
}

export const routeApproval: ApprovalRoute = (ctx, toolName, input, signal) =>
	routes.get(ctx.sessionManager.getSessionId())?.(ctx, toolName, input, signal)
