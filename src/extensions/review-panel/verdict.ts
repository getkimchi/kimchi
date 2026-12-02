import type { ReviewFindingRecord } from "../review-submit/store.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"

export type ReviewVerdictKind = "blocking" | "worth-fixing" | "minor" | "none"

export interface ReviewVerdict {
	kind: ReviewVerdictKind
	text: string
}

export interface ReviewVerdictInput {
	findings: ReadonlyArray<Pick<ReviewFindingRecord, "priority">>
	suiteOutcome?: ReviewSuiteOutcome
	staticReview?: boolean
	/** Retained for input compatibility; unresolved gaps never affect qualification. */
	unresolvedEnvironmentGapCount?: number
}

function hasChangeRelatedFailure(suiteOutcome: ReviewSuiteOutcome | undefined, staticReview: boolean): boolean {
	// This flag is structured by the orchestrator. Old submissions without it
	// deliberately do not infer test failure from note prose.
	return !staticReview && suiteOutcome?.status !== "not_run" && suiteOutcome?.relevant_failures === true
}

/** Deterministic reader verdict shared by interactive and posted summaries.
 * Only finding severity and scoped/change-related relevant-test failures affect it.
 * Verification state belongs in the separate Checks presentation, not this text. */
export function computeReviewVerdict(input: ReviewVerdictInput): ReviewVerdict {
	const kind: ReviewVerdictKind =
		input.findings.some((finding) => finding.priority === "P0" || finding.priority === "P1") ||
		hasChangeRelatedFailure(input.suiteOutcome, input.staticReview === true)
			? "blocking"
			: input.findings.some((finding) => finding.priority === "P2")
				? "worth-fixing"
				: input.findings.length > 0
					? "minor"
					: "none"
	const base =
		kind === "blocking"
			? "Blocking issues found"
			: kind === "worth-fixing"
				? "Issues worth fixing found"
				: kind === "minor"
					? "Only minor issues found"
					: "No issues found"
	return { kind, text: base }
}
