import { describe, expect, it } from "vitest"
import type { ReviewSuiteOutcome } from "./orchestration-state.js"
import { computeReviewVerdict, type ReviewVerdictKind } from "./verdict.js"

function suite(status: ReviewSuiteOutcome["status"], note: string): ReviewSuiteOutcome {
	return { status, note }
}

describe("computeReviewVerdict", () => {
	it.each([
		["P0", "blocking"],
		["P1", "blocking"],
		["P2", "worth-fixing"],
		["P3", "minor"],
		["P4", "minor"],
	] as const)("uses the highest finding severity for %s", (priority, kind) => {
		const verdict = computeReviewVerdict({ findings: [{ priority }], suiteOutcome: suite("full", "Checks passed.") })
		expect(verdict).toMatchObject({ kind })
		expect(verdict).not.toHaveProperty("qualifier")
	})

	it("names a published pre-existing P1 finding without using it for severity", () => {
		expect(
			computeReviewVerdict({
				findings: [{ id: "final-1", priority: "P1" }],
				preExistingFindingIds: ["final-1"],
			}),
		).toEqual({ kind: "none", text: "No issues introduced by this change (1 pre-existing)" })
	})

	it("keeps a committed-test failure blocking when only pre-existing findings were published", () => {
		expect(
			computeReviewVerdict({
				findings: [{ id: "final-1", priority: "P1" }],
				preExistingFindingIds: ["final-1"],
				suiteOutcome: {
					...suite("full", "The committed regression test failed."),
					relevant_failures: true,
					failing_commands: ["pnpm exec vitest run src/commit.test.ts"],
				},
			}),
		).toEqual({ kind: "blocking", text: "Blocking issues found (1 pre-existing)" })
	})

	it("appends the published pre-existing count to an introduced-findings verdict", () => {
		expect(
			computeReviewVerdict({
				findings: [
					{ id: "final-1", priority: "P2" },
					{ id: "final-2", priority: "P1" },
					{ id: "final-3", priority: "P3" },
				],
				preExistingFindingIds: ["final-2", "final-3"],
			}),
		).toEqual({ kind: "worth-fixing", text: "Issues worth fixing found (2 pre-existing)" })
	})

	it.each([
		{
			name: "counted findings with deferred exclusions",
			findings: [
				{ id: "final-1", priority: "P1" },
				{ id: "final-2", priority: "P1" },
			],
			preExistingFindingIds: [],
			deferredFindingIds: ["final-2"],
			expected: "Blocking issues found (1 deferred)",
		},
		{
			name: "counted findings with both exclusion classes",
			findings: [
				{ id: "final-1", priority: "P3" },
				{ id: "final-2", priority: "P1" },
				{ id: "final-3", priority: "P1" },
			],
			preExistingFindingIds: ["final-2"],
			deferredFindingIds: ["final-3"],
			expected: "Only minor issues found (1 pre-existing, 1 deferred)",
		},
		{
			name: "only deferred findings",
			findings: [
				{ id: "final-1", priority: "P1" },
				{ id: "final-2", priority: "P0" },
			],
			preExistingFindingIds: [],
			deferredFindingIds: ["final-1", "final-2"],
			expected: "Only deferred issues found (2 deferred)",
		},
		{
			name: "deferred and pre-existing findings with none counted",
			findings: [
				{ id: "final-1", priority: "P1" },
				{ id: "final-2", priority: "P1" },
			],
			preExistingFindingIds: ["final-1"],
			deferredFindingIds: ["final-2"],
			expected: "Only deferred issues found (1 pre-existing, 1 deferred)",
		},
	] as const)("formats $name", ({ findings, preExistingFindingIds, deferredFindingIds, expected }) => {
		expect(
			computeReviewVerdict({
				findings,
				preExistingFindingIds,
				deferredFindingIds,
			}),
		).toEqual({
			kind: expected.startsWith("Blocking") ? "blocking" : expected.startsWith("Only minor") ? "minor" : "none",
			text: expected,
		})
	})

	it("gives pre-existing precedence when an ID is also marked deferred", () => {
		expect(
			computeReviewVerdict({
				findings: [{ id: "final-1", priority: "P1" }],
				preExistingFindingIds: ["final-1"],
				deferredFindingIds: ["final-1"],
			}),
		).toEqual({ kind: "none", text: "No issues introduced by this change (1 pre-existing)" })
	})

	it("ignores relevant_failures without a named failing committed command", () => {
		expect(
			computeReviewVerdict({
				findings: [{ priority: "P2" }],
				suiteOutcome: { ...suite("full", "A reviewer-authored probe failed."), relevant_failures: true },
			}),
		).toEqual({ kind: "worth-fixing", text: "Issues worth fixing found" })
	})

	it("counts only minor findings when no higher priority exists", () => {
		expect(computeReviewVerdict({ findings: [{ priority: "P3" }, { priority: "P4" }] }).text).toBe(
			"Only minor issues found",
		)
	})

	it("returns no issues when there are no findings", () => {
		expect(computeReviewVerdict({ findings: [], suiteOutcome: suite("full", "Checks passed.") })).toEqual({
			kind: "none",
			text: "No issues found",
		})
	})

	it("uses Review not completed only when no reviewer finished and no findings remain", () => {
		const coverage = { status: "partial" as const, unfinished_lenses: ["spec"], submitted_lenses: 0 }
		expect(computeReviewVerdict({ findings: [], coverage })).toEqual({
			kind: "not-completed",
			text: "Review not completed",
		})
		expect(computeReviewVerdict({ findings: [{ priority: "P2" }], coverage })).toEqual({
			kind: "worth-fixing",
			text: "Issues worth fixing found",
		})
		expect(
			computeReviewVerdict({
				findings: [{ id: "final-1", priority: "P1" }],
				preExistingFindingIds: ["final-1"],
				coverage,
			}),
		).toEqual({ kind: "none", text: "No issues introduced by this change (1 pre-existing)" })
		expect(
			computeReviewVerdict({ findings: [], coverage: { ...coverage, status: "complete", unfinished_lenses: [] } }),
		).toEqual({ kind: "none", text: "No issues found" })
	})

	it("treats explicitly change-attributed relevant-test failure as blocking", () => {
		expect(
			computeReviewVerdict({
				findings: [],
				suiteOutcome: {
					...suite("full", "Focused checks failed."),
					relevant_failures: true,
					failing_commands: ["pnpm exec vitest run src/commit.test.ts"],
				},
			}).text,
		).toBe("Blocking issues found")
	})

	it.each([
		"2 tests failed; pre-existing on the base revision with the same output on head.",
		"3 failed in the fixture, but the failures were not shown to be related.",
		"Checks failed because the dependency was unavailable.",
	])("does not infer change-related failure from ambiguous or pre-existing notes: %s", (note) => {
		expect(computeReviewVerdict({ findings: [], suiteOutcome: suite("partial", note) })).toMatchObject({
			kind: "none",
			text: "No issues found",
		})
	})

	it("does not add a qualifier to an executing review's verdict", () => {
		expect(
			computeReviewVerdict({ findings: [{ priority: "P2" }], suiteOutcome: suite("not_run", "No tests ran.") }),
		).toEqual({ kind: "worth-fixing", text: "Issues worth fixing found" })
	})

	it("does not mark unresolved environment gaps as unverified", () => {
		expect(
			computeReviewVerdict({
				findings: [{ priority: "P3" }],
				suiteOutcome: suite("full", "Checks passed."),
				unresolvedEnvironmentGapCount: 2,
			}),
		).toEqual({
			kind: "minor",
			text: "Only minor issues found",
		})
	})

	it("does not qualify partial runs in the verdict", () => {
		expect(
			computeReviewVerdict({ findings: [{ priority: "P4" }], suiteOutcome: suite("partial", "Some checks ran.") }),
		).toEqual({ kind: "minor", text: "Only minor issues found" })
	})

	it("does not qualify static reviews in the verdict", () => {
		expect(
			computeReviewVerdict({
				findings: [{ priority: "P3" }],
				suiteOutcome: suite("partial", "Some checks ran."),
				unresolvedEnvironmentGapCount: 3,
				staticReview: true,
			}),
		).toEqual({ kind: "minor", text: "Only minor issues found" })
	})

	it("does not infer structured test failure from scoped-looking prose alone", () => {
		expect(
			computeReviewVerdict({
				findings: [],
				suiteOutcome: suite("full", "Scoped cancel-command tests failed after the changed cleanup path."),
			}),
		).toMatchObject({ kind: "none", text: "No issues found" })
		expect(
			computeReviewVerdict({
				findings: [],
				suiteOutcome: {
					...suite("full", "Changed-area tests failed."),
					relevant_failures: true,
					failing_commands: ["pnpm test -- --runTestsByPath src/commit.test.ts"],
				},
			}),
		).toMatchObject({ kind: "blocking", text: "Blocking issues found" })
	})

	it("keeps a no-findings verdict unqualified", () => {
		const result = computeReviewVerdict({ findings: [], suiteOutcome: suite("not_run", "No command ran.") })
		expect(result.kind satisfies ReviewVerdictKind).toBe("none")
		expect(result.text).toBe("No issues found")
	})
})
