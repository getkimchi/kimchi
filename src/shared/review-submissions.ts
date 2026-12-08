import { REVIEW_ORCHESTRATOR_TOOLS, WAIT_FOR_LENSES_TOOL } from "./review-orchestration-tools.js"

export const REVIEW_SUBMISSION_TOOL_NAMES = ["submit_finding", "submit_summary", "submit_reply"] as const
export const REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME = "submit_reconciliation"

const REVIEW_RESULT_SUBMISSION_TOOL_NAMES = new Set<string>([
	...REVIEW_SUBMISSION_TOOL_NAMES,
	REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME,
])

export const REVIEW_ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
	...REVIEW_RESULT_SUBMISSION_TOOL_NAMES,
	...REVIEW_ORCHESTRATOR_TOOLS,
	// Compatibility name retained in persisted orchestrator sessions.
	WAIT_FOR_LENSES_TOOL,
])

export function isReviewResultSubmissionToolName(toolName: string): boolean {
	return REVIEW_RESULT_SUBMISSION_TOOL_NAMES.has(toolName.toLowerCase())
}

/** Only these coordinator-owned tools may use review's read-only shortcut.
 * Registration is checked separately by the session tool-profile provider. */
export function isReviewOrchestrationToolName(toolName: string): boolean {
	return REVIEW_ORCHESTRATION_TOOL_NAMES.has(toolName.toLowerCase())
}
