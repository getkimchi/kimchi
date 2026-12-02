import { describe, expect, it } from "vitest"
import type { ReviewCoverage } from "../review-submit/store.js"
import { completionForCoverage, formatReviewChecks, reviewChecksForOutcome } from "./checks.js"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"

function coverage(overrides: Partial<ReviewCoverage> = {}): ReviewCoverage {
	return {
		status: "complete",
		unfinished_lenses: [],
		selected_lenses: 2,
		submitted_lenses: 2,
		failed_lenses: 0,
		cancelled_lenses: 0,
		candidate_count: 0,
		final_finding_count: 0,
		provenance_truncated_count: 0,
		findings_by_priority: { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 },
		...overrides,
	}
}

function suite(status: ReviewSuiteOutcome["status"], relevantFailures?: boolean): ReviewSuiteOutcome {
	return {
		status,
		note: "Scoped checks reported their outcome.",
		...(relevantFailures === undefined ? {} : { relevant_failures: relevantFailures }),
	}
}

describe("review checks derivation", () => {
	it.each([
		["full", { status: "ran" }],
		["partial", { status: "partial", reason: "Scoped checks reported their outcome." }],
		["not_run", { status: "not_run", reason: "Scoped checks reported their outcome." }],
	] as const)("maps suite status %s to the summary record", (status, expected) => {
		expect(reviewChecksForOutcome(suite(status), false)).toEqual(expected)
	})

	it("uses static state when repository code cannot execute", () => {
		expect(reviewChecksForOutcome(undefined, true)).toEqual({ status: "static", reason: "Static review" })
		expect(formatReviewChecks(suite("partial"), coverage(), true)).toBe("Code not run (static review)")
	})

	it("keeps full state and CLI text complete without irrelevant coverage text", () => {
		expect(formatReviewChecks(suite("full"), coverage())).toBe("Relevant tests ran")
		expect(formatReviewChecks(suite("partial"), coverage())).toBe(
			"Some relevant tests didn't run: Scoped checks reported their outcome.",
		)
		expect(formatReviewChecks(suite("not_run"), coverage())).toBe(
			"Relevant tests didn't run: Scoped checks reported their outcome.",
		)
	})
})

describe("review completion derivation", () => {
	it("uses lens coverage totals and the independent time-limit flag", () => {
		const current = coverage({
			status: "partial",
			unfinished_lenses: ["operational"],
			selected_lenses: 5,
			submitted_lenses: 3,
			failed_lenses: 1,
			cancelled_lenses: 1,
		})
		expect(completionForCoverage(current, true)).toEqual({
			reviewers_total: 5,
			reviewers_finished: 3,
			reviewers_failed: 1,
			time_limit_reached: true,
		})
		expect(formatReviewChecks(suite("full"), current, false, true)).toBe(
			"Relevant tests ran · Stopped at the time limit: 3 of 5 reviewers finished; some areas may not have been checked.",
		)
	})
})
