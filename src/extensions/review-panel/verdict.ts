import type { ReviewCoverage, ReviewFindingRecord } from "../review-submit/store.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"

export type ReviewVerdictKind = "blocking" | "worth-fixing" | "minor" | "none" | "not-completed"

export interface ReviewVerdict {
	kind: ReviewVerdictKind
	text: string
}

export interface ReviewVerdictInput {
	findings: ReadonlyArray<Pick<ReviewFindingRecord, "priority">>
	suiteOutcome?: ReviewSuiteOutcome
	staticReview?: boolean
	coverage?: Pick<ReviewCoverage, "status" | "unfinished_lenses" | "submitted_lenses">
	/** Retained for input compatibility; unresolved gaps never affect qualification. */
	unresolvedEnvironmentGapCount?: number
}

function hasChangeRelatedFailure(suiteOutcome: ReviewSuiteOutcome | undefined, staticReview: boolean): boolean {
	// This flag is structured by the orchestrator. Old submissions without it
	// deliberately do not infer test failure from note prose.
	return !staticReview && suiteOutcome?.status !== "not_run" && suiteOutcome?.relevant_failures === true
}

/** Deterministic reader verdict shared by interactive and posted summaries.
 * Finding severity and change-related relevant-test failures take precedence.
 * Only an empty, unfinished review with no submitted reviewers substitutes its status. */
export function computeReviewVerdict(input: ReviewVerdictInput): ReviewVerdict {
	if (
		input.findings.length === 0 &&
		input.coverage?.submitted_lenses === 0 &&
		(input.coverage.status === "partial" || input.coverage.unfinished_lenses.length > 0)
	) {
		return { kind: "not-completed", text: "Review not completed" }
	}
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
