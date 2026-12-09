import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent"
import type { TSchema } from "typebox"
import { getToolSessionScope } from "./planning/tool-session-scope.js"

export const START_LENSES_TOOL = "start_lenses"
export const WAIT_FOR_RESULTS_TOOL = "wait_for_results"
/** Reopened persisted sessions may still contain calls using the former name. */
export const WAIT_FOR_LENSES_TOOL = "wait_for_lenses"
export const START_FOLLOW_UP_TOOL = "start_follow_up"

/** Tools registered for every new orchestrator; the compatibility wait alias is
 * registered only on resume. */
export const REVIEW_ORCHESTRATOR_TOOLS = [START_LENSES_TOOL, WAIT_FOR_RESULTS_TOOL, START_FOLLOW_UP_TOOL] as const

const coordinatorToolNamesByScope = new WeakMap<object, Set<string>>()

/** Register a callable tool in the coordinator-owned permission registry.
 * Direct read-only providers cannot add names to this separate registry. */
export function registerCoordinatorReviewOrchestrationTool<
	TParams extends TSchema = TSchema,
	TDetails = unknown,
	TState = unknown,
>(pi: ExtensionAPI, definition: ToolDefinition<TParams, TDetails, TState>): void {
	pi.registerTool<TParams, TDetails, TState>(definition)
	const scope = getToolSessionScope(pi)
	let toolNames = coordinatorToolNamesByScope.get(scope)
	if (!toolNames) {
		toolNames = new Set()
		coordinatorToolNamesByScope.set(scope, toolNames)
	}
	toolNames.add(definition.name)
}

/** A read-only provider name alone is untrusted: a direct MCP tool can collide
 * with an orchestration name. Only coordinator-owned registration qualifies. */
export function isCoordinatorReviewOrchestrationTool(pi: ExtensionAPI, toolName: string): boolean {
	return coordinatorToolNamesByScope.get(getToolSessionScope(pi))?.has(toolName) === true
}
