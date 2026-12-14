import type { ReviewCoverage, ReviewFindingRecord } from "../review-submit/store.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"

export type ReviewVerdictKind = "blocking" | "worth-fixing" | "minor" | "none" | "not-completed"

export interface ReviewVerdict {
	kind: ReviewVerdictKind
	text: string
}

export interface ReviewVerdictInput {
	findings: ReadonlyArray<Pick<ReviewFindingRecord, "priority"> & { id?: ReviewFindingRecord["id"] }>
	/** Published pre-existing finding IDs are visible but never contribute to the verdict. */
	preExistingFindingIds?: readonly string[]
	/** Published deferred finding IDs are visible but never contribute to the verdict. */
	deferredFindingIds?: readonly string[]
	suiteOutcome?: ReviewSuiteOutcome
	staticReview?: boolean
	coverage?: Pick<ReviewCoverage, "status" | "unfinished_lenses" | "submitted_lenses">
	/** Retained for input compatibility; unresolved gaps never affect qualification. */
	unresolvedEnvironmentGapCount?: number
}

/** Static reviews never report execution failures; otherwise commands are required too. */
export function hasFailingCommittedTests(suiteOutcome: ReviewSuiteOutcome | undefined, staticReview = false): boolean {
	return (
		!staticReview &&
		suiteOutcome?.status !== "not_run" &&
		suiteOutcome?.status !== "unknown" &&
		suiteOutcome?.relevant_failures === true &&
		suiteOutcome.failing_commands?.some((command) => command.trim().length > 0) === true
	)
}

/** Deterministic reader verdict shared by interactive and posted summaries.
 * Finding severity and change-related relevant-test failures take precedence.
 * Only an empty, unfinished review with no submitted reviewers substitutes its status. */
export function computeReviewVerdict(input: ReviewVerdictInput): ReviewVerdict {
	const preExisting = new Set(input.preExistingFindingIds ?? [])
	const deferred = new Set((input.deferredFindingIds ?? []).filter((id) => !preExisting.has(id)))
	const findings = input.findings.filter(
		(finding) => finding.id === undefined || (!preExisting.has(finding.id) && !deferred.has(finding.id)),
	)
	if (
		input.findings.length === 0 &&
		input.coverage?.submitted_lenses === 0 &&
		(input.coverage.status === "partial" || input.coverage.unfinished_lenses.length > 0)
	) {
		return { kind: "not-completed", text: "Review not completed" }
	}
	const kind: ReviewVerdictKind =
		findings.some((finding) => finding.priority === "P0" || finding.priority === "P1") ||
		hasFailingCommittedTests(input.suiteOutcome, input.staticReview)
			? "blocking"
			: findings.some((finding) => finding.priority === "P2")
				? "worth-fixing"
				: findings.length > 0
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
	const preExistingCount = preExisting.size
	const deferredCount = deferred.size
	const exclusions = [
		...(preExistingCount > 0 ? [`${preExistingCount} pre-existing`] : []),
		...(deferredCount > 0 ? [`${deferredCount} deferred`] : []),
	]
	const suffix = exclusions.length > 0 ? ` (${exclusions.join(", ")})` : ""
	const emptyBase =
		deferredCount > 0
			? "Only deferred issues found"
			: preExistingCount > 0
				? "No issues introduced by this change"
				: base
	return { kind, text: `${kind === "none" ? emptyBase : base}${suffix}` }
}
