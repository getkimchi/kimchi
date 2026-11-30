export const REVIEW_SUBMISSION_TOOL_NAMES = ["submit_finding", "submit_summary", "submit_reply"] as const
export const REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME = "submit_reconciliation"

const REVIEW_RESULT_SUBMISSION_TOOL_NAMES = new Set<string>([
	...REVIEW_SUBMISSION_TOOL_NAMES,
	REVIEW_RECONCILIATION_SUBMISSION_TOOL_NAME,
])

/** Only these coordinator-owned tools may use review's read-only shortcut.
 * Registration is checked separately by the session tool-profile provider. */
export function isReviewResultSubmissionToolName(toolName: string): boolean {
	return REVIEW_RESULT_SUBMISSION_TOOL_NAMES.has(toolName.toLowerCase())
}
