import type { ReviewCoverage, ReviewSummaryChecks, ReviewSummaryCompletion } from "../review-submit/store.js"
import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import { boundedText, compactExcerpt } from "./excerpt.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"
import { hasFailingCommittedTests } from "./verdict.js"

const CHECK_REASON_MAX_BYTES = 300
const CHECK_REASON_DISPLAY_WIDTH = 60

export interface ReviewChecksPresentation {
	text: string
	tone: "normal" | "warning" | "muted" | "success" | "error"
	incompleteCoverage?: string
}

export function reviewChecksForOutcome(
	outcome: ReviewSuiteOutcome | undefined,
	staticReview: boolean,
): ReviewSummaryChecks {
	if (staticReview) return { status: "static", reason: "Static review" }
	const reason = outcome?.note
		? boundedText(sanitizeReviewDisplayText(outcome.note), CHECK_REASON_MAX_BYTES)
		: "No relevant-test outcome was reported before the review finished."
	if (outcome?.status === "full") return { status: "ran" }
	if (outcome?.status === "partial") return { status: "partial", reason }
	if (outcome?.status === "not_run") return { status: "not_run", reason }
	return { status: "unknown", reason }
}

export function reviewChecksPresentation(
	outcome: ReviewSuiteOutcome | undefined,
	coverage: ReviewCoverage,
	staticReview = false,
	timeLimitReached = false,
): ReviewChecksPresentation {
	const checks = reviewChecksForOutcome(outcome, staticReview)
	const displayReason = checks.reason ? compactExcerpt(checks.reason, 1, CHECK_REASON_DISPLAY_WIDTH) : ""
	const incomplete = coverage.status === "partial" || coverage.unfinished_lenses.length > 0
	const incompleteCoverage = timeLimitReached
		? `Stopped at the time limit: ${coverage.submitted_lenses} of ${coverage.selected_lenses} reviewers finished; some areas may not have been checked.`
		: coverage.failed_lenses > 0
			? `${coverage.failed_lenses} of ${coverage.selected_lenses} reviewers failed; some areas may not have been checked.`
			: `${coverage.submitted_lenses} of ${coverage.selected_lenses} reviewers finished; some areas may not have been checked.`
	const relevantTestsFailed = hasFailingCommittedTests(outcome, staticReview)
	return {
		text:
			checks.status === "static"
				? "Code not run (static review)"
				: checks.status === "ran"
					? "Relevant tests ran"
					: checks.status === "partial"
						? `Some relevant tests didn't run: ${displayReason}`
						: checks.status === "not_run"
							? `Relevant tests didn't run: ${displayReason}`
							: `Relevant-test outcome unknown: ${displayReason}`,
		tone:
			checks.status === "static"
				? "muted"
				: relevantTestsFailed
					? "error"
					: checks.status === "ran"
						? "success"
						: "warning",
		...(incomplete && incompleteCoverage ? { incompleteCoverage } : {}),
	}
}

export function formatReviewChecks(
	outcome: ReviewSuiteOutcome | undefined,
	coverage: ReviewCoverage,
	staticReview = false,
	timeLimitReached = false,
): string {
	const presentation = reviewChecksPresentation(outcome, coverage, staticReview, timeLimitReached)
	return presentation.incompleteCoverage
		? `${presentation.text} · ${presentation.incompleteCoverage}`
		: presentation.text
}

export function completionForCoverage(coverage: ReviewCoverage, timeLimitReached: boolean): ReviewSummaryCompletion {
	return {
		reviewers_total: coverage.selected_lenses,
		reviewers_finished: coverage.submitted_lenses,
		reviewers_failed: coverage.failed_lenses,
		time_limit_reached: timeLimitReached,
	}
}
