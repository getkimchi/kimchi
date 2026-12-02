import type { ReviewCoverage, ReviewSummaryChecks, ReviewSummaryCompletion } from "../review-submit/store.js"
import { compactExcerpt } from "./excerpt.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"

export interface ReviewChecksPresentation {
	text: string
	tone: "normal" | "warning" | "muted"
	incompleteCoverage?: string
}

export function reviewChecksForOutcome(
	outcome: ReviewSuiteOutcome | undefined,
	staticReview: boolean,
): ReviewSummaryChecks {
	if (staticReview) return { status: "static", reason: "Static review" }
	const reason = outcome?.note ? compactExcerpt(outcome.note, 1, 60) : "No focused checks were selected"
	return outcome?.status === "full"
		? { status: "ran" }
		: outcome?.status === "partial"
			? { status: "partial", reason }
			: { status: "not_run", reason }
}

export function reviewChecksPresentation(
	outcome: ReviewSuiteOutcome | undefined,
	coverage: ReviewCoverage,
	staticReview = false,
): ReviewChecksPresentation {
	const checks = reviewChecksForOutcome(outcome, staticReview)
	const incomplete = coverage.status === "partial" || coverage.unfinished_lenses.length > 0
	return {
		text:
			checks.status === "static"
				? "Code not run (static review)"
				: checks.status === "ran"
					? "Relevant tests ran"
					: checks.status === "partial"
						? `Some relevant tests didn't run: ${checks.reason ?? ""}`
						: `Relevant tests didn't run: ${checks.reason ?? ""}`,
		tone: checks.status === "static" ? "muted" : checks.status === "ran" ? "normal" : "warning",
		...(incomplete
			? {
					incompleteCoverage: `review incomplete: ${coverage.submitted_lenses} of ${coverage.selected_lenses} lenses finished`,
				}
			: {}),
	}
}

export function formatReviewChecks(
	outcome: ReviewSuiteOutcome | undefined,
	coverage: ReviewCoverage,
	staticReview = false,
): string {
	const presentation = reviewChecksPresentation(outcome, coverage, staticReview)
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
