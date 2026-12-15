import { homedir } from "node:os"
import { join } from "node:path"
import { initTheme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it } from "vitest"
import { messageRenderOptions } from "../__mocks__/keybinding-hints.js"
import { reviewSummaryFixture } from "../__mocks__/review-summary.js"
import { testTheme } from "../__mocks__/theme.js"
import { resolveReviewPanel } from "../review-panel/lenses.js"
import { createInitialPanelState } from "../review-panel/state.js"
import { REVIEW_RECONCILIATION_VERSION } from "../review-panel/types.js"
import { FINDING_SCHEMA_VERSION, type ReviewFindingRecord } from "../review-submit/store.js"
import type { ResolvedReviewScope } from "../review-targets/types.js"
import type { ReviewResultDetails } from "./result-message.js"
import {
	buildReviewResultMarkdown,
	formatReviewChecks,
	REVIEW_RESULT_CUSTOM_TYPE,
	renderReviewResult,
	renderReviewResultLines,
	reviewResultDetails,
	reviewResultRenderer,
} from "./result-message.js"

const WIDTHS = [1, 5, 16, 60, 80, 120] as const

beforeAll(() => initTheme("kimchi"))

function finding(
	path: string,
	line: number,
	priority: ReviewFindingRecord["priority"],
	description = "A finding.",
	overrides: Partial<ReviewFindingRecord> = {},
): ReviewFindingRecord {
	return {
		schema_version: FINDING_SCHEMA_VERSION,
		id: `${priority}-${path}-${line}`,
		writer: "final",
		seq: 1,
		created_at: "2026-11-25T12:00:00Z",
		path,
		line,
		title: `${priority} finding title`,
		description,
		explanation: "Static inspection confirms this fixture finding.",
		suggestion: "Apply the focused correction and retain the full suggestion while wrapping.",
		priority,
		type: "bug",
		...overrides,
	}
}

function details(overrides: Partial<ReviewResultDetails> = {}): ReviewResultDetails {
	return {
		branch: "feature",
		base: "main",
		findings: [],
		coverage: {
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
		},
		reviewSummary:
			"Coverage: complete. All 2 selected lenses submitted; 2 final findings from 3 accepted candidates. Priority counts: P4=2.\nOrchestrator: reconciled the findings carefully.",
		summaryTriage: { preExisting: [], outsideScope: [], edgeCases: [] },
		summaryPath: "/tmp/review/summary/final.json",
		cwd: "/tmp/review",
		...overrides,
	}
}

function compactText(value: string): string {
	return stripTerminalSequences(value).replace(/\s+/g, "")
}

function snapshotOutput(value: string): string {
	return stripTerminalSequences(value).replace(/[ \t]+$/gm, "")
}

function round6Details(): ReviewResultDetails {
	const priorities = [
		...Array.from({ length: 3 }, () => "P1" as const),
		...Array.from({ length: 5 }, () => "P2" as const),
		...Array.from({ length: 2 }, () => "P3" as const),
		"P4" as const,
	]
	const findings = priorities.map((priority, index) =>
		finding(
			`src/area-${index + 1}.ts`,
			10 + index,
			priority,
			`The changed area ${index + 1} loses its required guard.`,
			{
				title: `Area ${index + 1} needs a regression guard`,
				explanation: "",
				suggestion: "",
			},
		),
	)
	return details({
		branch: "fix/cancel-stops-work",
		base: "origin/master",
		headSha: "0dbb6f9",
		findings,
		coverage: { ...details().coverage, selected_lenses: 5, submitted_lenses: 5 },
		reviewed:
			"Examined migration, persistence, and verifier changes across the pinned diff. Ran typechecking and focused regression tests.",
		suiteOutcome: {
			status: "full",
			note: "`pnpm run check` completed; focused regression commands were inspected, with one environment-limited fixture skipped.",
		},
		unresolvedEnvironmentGapCount: 1,
		reviewSummary: `Coverage: complete. All 5 selected lenses submitted.\nOrchestrator: Reviewed setup notes and every changed execution path, checked supporting source evidence, and reconciled the final findings without duplicating equivalent reports.\nEnvironment gaps:\n- spec:1 dependency/private-fixture: Credentials unavailable. [resolved]\n- follow-up-1:1 missing_tool/nightly: Provider token unavailable. [unresolved]\nRelevant tests: full. \`pnpm run check\` completed; focused regression commands were inspected, with one environment-limited fixture skipped.`,
	})
}

function round6P3Details(): ReviewResultDetails {
	return details({
		branch: "fix/cancel-stops-work",
		base: "origin/master",
		headSha: "0dbb6f9",
		findings: [finding("src/minor.ts", 7, "P3", "The comment does not quite match the behavior.")],
		reviewed: "Examined the changed comment and call sites, then ran focused tests.",
		suiteOutcome: { status: "full", note: "Focused tests passed." },
		reviewSummary: "Coverage: complete. All 2 selected lenses submitted.\nRelevant tests: full. Focused tests passed.",
	})
}

function round8LongFindingDetails(): ReviewResultDetails {
	const checkout = "/agent/checkouts/fixture"
	const scratch = "/agent/scratch/cancel-case"
	const root = "/agent/worktrees/runtime"
	return details({
		branch: "fix/cancel-stops-work",
		base: "origin/master",
		headSha: "0dbb6f9",
		findings: [
			finding("src/commands/cancel.ts", 91, "P1", "Esc can leave the old Bash UI showing a running tool state.", {
				type: "security",
				title: "Esc interrupts the controller before final status is stored",
				explanation: `The cleanup path must reject Esc while child processes are being reaped. Run \`cd ${checkout} && ${scratch}/run.sh ${root}/report.txt ${homedir()}/.cache/cancel-case/result.json\` to reproduce the blocking race. The focused check failed twice against this revision because cleanup can interrupt the controller before its status is stored. A separate base comparison passes, so the returned failure is not pre-existing. The implementation needs to preserve the cancellation deadline while allowing the owning command to update the final result record before exit. Otherwise a later task update can revive stale status and confuse the next Bash controller operation.`,
				suggestion: `Preserve the final status write inside the cancellation boundary; rerun \`${scratch}/run.sh\` before merging.`,
			}),
		],
		reviewed: "Examined command cancellation and status writes, then ran focused reproduction and typechecking.",
		suiteOutcome: {
			status: "partial",
			note: "Scoped cancellation tests passed; other integration fixtures were not run.",
		},
		reviewPaths: { checkoutPaths: [checkout], scratchPaths: [scratch], reviewRoot: root },
		reviewSummary:
			"Coverage: complete. All 2 selected lenses submitted.\nOrchestrator: Compared the command controller and cleanup paths against the base, then validated a focused cancellation reproduction.\nRelevant tests: partial. Scoped cancellation tests passed; other integration fixtures were not run.",
	})
}

describe("review result colour semantics", () => {
	const completeCoverage = details().coverage
	const cases = [
		{
			name: "complete with no findings and tests run",
			source: details({ suiteOutcome: { status: "full", note: "Passed." } }),
			headline: "✔ Review done · no findings",
			verdict: "No issues found",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "success",
			checksTone: "success",
		},
		{
			name: "complete with only a published pre-existing finding",
			source: details({
				findings: [finding("src/p1.ts", 1, "P1")],
				preExistingFindingIds: ["P1-src/p1.ts-1"],
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · 1 finding",
			verdict: "No issues introduced by this change (1 pre-existing)",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "success",
			checksTone: "success",
		},
		{
			name: "complete with worth-fixing findings",
			source: details({
				findings: [finding("src/p2.ts", 2, "P2")],
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · 1 finding",
			verdict: "Issues worth fixing found",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "warning",
			checksTone: "success",
		},
		{
			name: "complete with only minor findings",
			source: details({
				findings: [finding("src/p3.ts", 3, "P3")],
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · 1 finding",
			verdict: "Only minor issues found",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "warning",
			checksTone: "success",
		},
		{
			name: "complete with a blocking finding",
			source: details({
				findings: [finding("src/p1.ts", 1, "P1")],
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · 1 finding",
			verdict: "Blocking issues found",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "error",
			checksTone: "success",
		},
		{
			name: "complete with relevant test failure and no findings",
			source: details({
				suiteOutcome: {
					status: "full",
					note: "Focused checks failed.",
					relevant_failures: true,
					failing_commands: ["pnpm exec vitest run src/commit.test.ts"],
				},
			}),
			headline: "✔ Review done · no findings",
			verdict: "Blocking issues found",
			checks: "Relevant tests ran",
			statusTone: "success",
			verdictTone: "error",
			checksTone: "error",
		},
		{
			name: "partial checks with relevant test failure",
			source: details({
				suiteOutcome: {
					status: "partial",
					note: "Some focused checks failed.",
					relevant_failures: true,
					failing_commands: ["pnpm exec vitest run src/commit.test.ts"],
				},
			}),
			headline: "✔ Review done · no findings",
			verdict: "Blocking issues found",
			checks: "Some relevant tests didn't run: Some focused checks failed.",
			statusTone: "success",
			verdictTone: "error",
			checksTone: "error",
		},
		{
			name: "partial with no findings",
			source: details({
				coverage: { ...completeCoverage, status: "partial", submitted_lenses: 1, unfinished_lenses: ["spec"] },
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "▲ 1 of 2 reviewers finished · no findings",
			verdict: "No issues found",
			checks: "Relevant tests ran",
			statusTone: "warning",
			verdictTone: "warning",
			checksTone: "success",
		},
		{
			name: "partial with a blocking finding",
			source: details({
				coverage: { ...completeCoverage, status: "partial", submitted_lenses: 1, unfinished_lenses: ["spec"] },
				findings: [finding("src/p1.ts", 1, "P1")],
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "▲ 1 of 2 reviewers finished · 1 finding",
			verdict: "Blocking issues found",
			checks: "Relevant tests ran",
			statusTone: "warning",
			verdictTone: "error",
			checksTone: "success",
		},
		{
			name: "could not be completed with no findings and tests not run",
			source: details({
				coverage: { ...completeCoverage, status: "partial", submitted_lenses: 0, unfinished_lenses: ["spec"] },
				suiteOutcome: { status: "not_run", note: "No command ran." },
			}),
			headline: "✖ Review could not be completed · no findings",
			verdict: "Review not completed",
			checks: "Relevant tests didn't run: No command ran.",
			statusTone: "error",
			verdictTone: "error",
			checksTone: "warning",
		},
		{
			name: "time limit with otherwise complete coverage",
			source: details({
				timeLimitReached: true,
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · no findings",
			verdict: "No issues found",
			checks: "Relevant tests ran",
			statusTone: "warning",
			verdictTone: "warning",
			checksTone: "success",
		},
		{
			name: "failed reviewer in otherwise complete coverage",
			source: details({
				coverage: { ...completeCoverage, submitted_lenses: 1, failed_lenses: 1 },
				suiteOutcome: { status: "full", note: "Passed." },
			}),
			headline: "✔ Review done · no findings",
			verdict: "No issues found",
			checks: "Relevant tests ran",
			statusTone: "warning",
			verdictTone: "warning",
			checksTone: "success",
		},
		{
			name: "static review",
			source: details({ staticReview: true, suiteOutcome: { status: "not_run", note: "Static." } }),
			headline: "✔ Review done · no findings",
			verdict: "No issues found",
			checks: "Code not run (static review)",
			statusTone: "success",
			verdictTone: "success",
			checksTone: "muted",
		},
	] as const

	it.each(cases)("$name", ({ source, headline, verdict, checks, statusTone, verdictTone, checksTone }) => {
		const output = renderReviewResultLines(source, testTheme, 160, false).join("\n")
		const count = headline.endsWith("no findings") ? "no findings" : "1 finding"
		const countStart = headline.lastIndexOf(count)
		expect(countStart).toBeGreaterThan(0)
		expect(output).toContain(testTheme.bold(testTheme.fg(statusTone, headline.slice(0, countStart))))
		expect(output).toContain(testTheme.bold(testTheme.fg(verdictTone, count)))
		expect(output).toContain(testTheme.fg(verdictTone, verdict))
		expect(output).toContain(testTheme.fg(checksTone, checks))
	})

	it("keeps no-colour text byte-identical to the ANSI-stripped themed rendering", () => {
		const source = details({
			coverage: { ...completeCoverage, status: "partial", submitted_lenses: 0, unfinished_lenses: ["spec"] },
			suiteOutcome: { status: "not_run", note: "No command ran." },
		})
		const plain = renderReviewResultLines(source, undefined, 100, false, 1)
		const themed = renderReviewResultLines(source, testTheme, 100, false, 1)
		expect(plain.every((line) => !line.includes("\u001b"))).toBe(true)
		expect(plain.join("\n")).toBe(themed.map(stripTerminalSequences).join("\n"))
		expect(buildReviewResultMarkdown(source, false)).not.toContain("\u001b")
	})
})

describe("Round 8 display behavior", () => {
	it.each([
		["full", "complete", "Relevant tests ran"],
		["partial", "complete", "Some relevant tests didn't run: Fixture note."],
		["not_run", "complete", "Relevant tests didn't run: Fixture note."],
		["unknown", "complete", "Relevant-test outcome unknown: Fixture note."],
		["full", "partial", "Relevant tests ran · 1 of 2 reviewers finished; some areas may not have been checked."],
	] as const)("formats Checks for %s and %s coverage", (status, coverageStatus, expected) => {
		const coverage = details().coverage
		expect(
			formatReviewChecks(
				{ status, note: "Fixture note." },
				coverageStatus === "partial"
					? { ...coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 1 }
					: coverage,
			),
		).toBe(expected)
	})

	it("bolds the target and separators on wide and wrapped headlines without changing their colours", () => {
		const target = "fix/cancel-stops-work → origin/master @ 0dbb6f9"
		const narrowRows = renderReviewResultLines(round6Details(), testTheme, 60, false, 1)
		const rows = narrowRows.map(stripTerminalSequences)
		expect(rows[0]).toContain("✔ Review done · 11 findings")
		expect(rows[0]).not.toContain("fix/cancel-stops-work")
		expect(rows[1]).toContain(target)
		expect(narrowRows[1]).toBe(`   ${testTheme.bold(target)} `)

		const wideRows = renderReviewResultLines(round6Details(), testTheme, 160, false, 1)
		const wide = wideRows.map(stripTerminalSequences)
		expect(wide[0]).toContain(`✔ Review done · 11 findings · ${target}`)
		expect(wideRows[0]).toContain(testTheme.bold(target))
		expect(wideRows[0]).toContain(testTheme.bold(testTheme.fg("dim", "·")))
		expect(wideRows[0]).not.toContain(testTheme.fg("dim", `· ${target}`))
	})

	it("uses a fixed semantic category-color mapping", () => {
		const cases = [
			["security", "error"],
			["bug", "warning"],
			["reliability", "accent"],
			["performance", "accent"],
			["test-gap", "muted"],
			["convention", "muted"],
			["docs", "muted"],
			["design", "muted"],
		] as const
		for (const [type, color] of cases) {
			const source = details({
				findings: [
					finding("src/value.ts", 42, "P2", "A category fixture.", { type: type as ReviewFindingRecord["type"] }),
				],
			})
			const output = renderReviewResultLines(source, testTheme, 100, false)
			expect(output.join("\n")).toContain(testTheme.fg(color, type))
		}
	})

	it("redacts exact worktree and home prefixes in finding bodies and the Markdown mirror", () => {
		const source = round8LongFindingDetails()
		const output = stripTerminalSequences(renderReviewResultLines(source, testTheme, 160, true).join("\n"))
		expect(output).toContain("<checkout> && <scratch>/run.sh <review>/report.txt ~/.cache/cancel-case/result.json")
		for (const path of source.reviewPaths?.checkoutPaths ?? []) expect(output).not.toContain(path)
		for (const path of source.reviewPaths?.scratchPaths ?? []) expect(output).not.toContain(path)
		expect(output).not.toContain(source.reviewPaths?.reviewRoot ?? "not-a-path")
		expect(output).not.toContain(homedir())

		const markdown = buildReviewResultMarkdown(source, true)
		expect(markdown).toContain(
			"\\<checkout\\> && \\<scratch\\>/run.sh \\<review\\>/report.txt ~/.cache/cancel-case/result.json",
		)
		expect(markdown).toContain("\\`cd \\<checkout\\>")
		expect(markdown).not.toContain(homedir())
	})

	it("moves a short inline code span intact to the next line and styles its contents", () => {
		const source = details({
			findings: [finding("src/value.ts", 42, "P2", "A finding.", { explanation: "Run `pnpm run check` next." })],
		})
		const rows = renderReviewResultLines(source, testTheme, 20, true)
		expect(rows.some((row) => row.includes(testTheme.fg("accent", "pnpm run check")))).toBe(true)
		expect(rows.every((row) => !row.includes("`"))).toBe(true)
		expect(buildReviewResultMarkdown(source, true)).toContain("\\`pnpm run check\\`")
	})
})

describe("Round 6 result snapshots", () => {
	for (const width of [60, 100, 160]) {
		it(`renders the 11-finding collapsed result at width ${width}`, () => {
			const rows = renderReviewResultLines(round6Details(), testTheme, width, false, 1)
			expect(rows.every((row) => visibleWidth(stripTerminalSequences(row)) <= width)).toBe(true)
			expect(snapshotOutput(rows.join("\n"))).toMatchSnapshot()
		})

		it(`renders the 11-finding expanded result at width ${width}`, () => {
			const rows = renderReviewResultLines(round6Details(), testTheme, width, true, 1)
			expect(rows.every((row) => visibleWidth(stripTerminalSequences(row)) <= width)).toBe(true)
			expect(snapshotOutput(rows.join("\n"))).toMatchSnapshot()
		})
	}

	it("renders a long expanded finding with safe paths and inline commands at width 160", () => {
		const rows = renderReviewResultLines(round8LongFindingDetails(), testTheme, 160, true, 1)
		expect(rows.every((row) => visibleWidth(stripTerminalSequences(row)) <= 160)).toBe(true)
		expect(snapshotOutput(rows.join("\n"))).toMatchSnapshot()
	})

	it("renders a P3-only result with minor verdict semantics", () => {
		const rows = renderReviewResultLines(round6P3Details(), testTheme, 100, false, 1)
		expect(rows.every((row) => visibleWidth(stripTerminalSequences(row)) <= 100)).toBe(true)
		expect(snapshotOutput(rows.join("\n"))).toMatchSnapshot()
	})
})

describe("review Markdown structure", () => {
	it("includes the final summary and uses one consistent structure for every priority", () => {
		const source = buildReviewResultMarkdown(
			details({
				findings: [
					finding("src/first.ts", 2, "P4", "A documentation-level description."),
					finding("src/second.ts", 4, "P3", "A reliability-level description."),
				],
			}),
			false,
		)
		expect(source).toContain("## ✔ Review done · 2 findings")
		expect(source).toContain("## ✔ Review done · 2 findings · feature → main")
		expect(source).toContain("**Verdict:** Only minor issues found")
		expect(source).toContain(
			"**Checks:** Relevant-test outcome unknown: No relevant-test outcome was reported before the review fin…",
		)
		expect(source).not.toContain("final findings from")
		expect(source).not.toContain("accepted candidate")
		expect(source).not.toContain("Priority counts:")
		expect(source).not.toContain("How it was reviewed")
		expect(source).not.toContain("reconciled the findings carefully.")
		expect(source.indexOf("### P3")).toBeLessThan(source.indexOf("### P4"))
		for (const target of [
			[1, "P3 finding title", "src/second.ts:4", "A reliability-level description."],
			[2, "P4 finding title", "src/first.ts:2", "A documentation-level description."],
		] as const) {
			expect(source).toContain(`**${target[0]}. ${target[1]}**`)
			expect(source).toContain(`bug · \`${target[2]}\``)
			expect(source).toContain(target[3])
		}
		expect(source).toContain("Report: `summary/final.json`")
		expect(source).toContain("_ctrl+o for full details_")
	})

	it("names published pre-existing findings in Markdown and terminal verdicts", () => {
		const preExisting = finding("src/existing.ts", 1, "P1")
		const introduced = finding("src/introduced.ts", 2, "P2")
		const cases = [
			{
				source: details({ findings: [preExisting], preExistingFindingIds: [preExisting.id] }),
				verdict: "No issues introduced by this change (1 pre-existing)",
			},
			{
				source: details({
					findings: [preExisting, introduced],
					preExistingFindingIds: [preExisting.id],
				}),
				verdict: "Issues worth fixing found (1 pre-existing)",
			},
			{
				source: details({
					findings: [preExisting],
					preExistingFindingIds: [preExisting.id],
					suiteOutcome: {
						status: "full",
						note: "The committed regression test failed.",
						relevant_failures: true,
						failing_commands: ["pnpm exec vitest run src/commit.test.ts"],
					},
				}),
				verdict: "Blocking issues found (1 pre-existing)",
			},
		]
		for (const { source, verdict } of cases) {
			expect(buildReviewResultMarkdown(source, false)).toContain(`**Verdict:** ${verdict}`)
			expect(stripTerminalSequences(renderReviewResultLines(source, testTheme, 120, false).join("\n"))).toContain(
				verdict,
			)
		}
	})

	it("keeps incomplete and failed headline variants with partial-coverage notes", () => {
		const partial = details({
			coverage: { ...details().coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 1 },
		})
		expect(buildReviewResultMarkdown(partial, false)).toContain("## ▲ 1 of 2 reviewers finished · no findings")
		expect(buildReviewResultMarkdown(partial, false)).toContain(
			"**Checks:** Relevant-test outcome unknown: No relevant-test outcome was reported before the review fin… · 1 of 2 reviewers finished; some areas may not have been checked.",
		)
		const failed = details({
			coverage: { ...details().coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 0 },
		})
		const markdown = buildReviewResultMarkdown(failed, false)
		expect(markdown).toContain("## ✖ Review could not be completed · no findings")
		expect(markdown).toContain("**Verdict:** Review not completed")
		expect(markdown).not.toContain("**Verdict:** No issues found")
		const failedWithFinding = details({
			coverage: failed.coverage,
			findings: [finding("src/p3.ts", 3, "P3")],
		})
		expect(buildReviewResultMarkdown(failedWithFinding, false)).toContain("**Verdict:** Only minor issues found")
		const preExisting = finding("src/existing.ts", 1, "P1")
		const failedWithPreExisting = details({
			coverage: failed.coverage,
			findings: [preExisting],
			preExistingFindingIds: [preExisting.id],
		})
		expect(buildReviewResultMarkdown(failedWithPreExisting, false)).toContain(
			"**Verdict:** No issues introduced by this change (1 pre-existing)",
		)
		expect(markdown).toContain(
			"**Checks:** Relevant-test outcome unknown: No relevant-test outcome was reported before the review fin… · 0 of 2 reviewers finished; some areas may not have been checked.",
		)
		expect(markdown).not.toContain("accepted candidate")
		expect(markdown).not.toContain("Priority counts:")
		expect(markdown).not.toContain("## ✔ Review done")
	})

	it("shows non-empty triage sections compactly and omits them when absent", () => {
		const source = details({
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted; 0 final findings from 1 accepted candidate. Priority counts: none.\nOrchestrator: checked the pinned base and realistic triggers.\nRelevant tests: full. Focused tests passed.",
			summaryTriage: {
				preExisting: [
					{
						title: "Existing parser limit",
						path: "src/parser.ts:12",
						note: "Legacy inputs can be rejected.",
					},
				],
				outsideScope: [],
				edgeCases: ["Synthetic double cancellation checked; no proportional fix recommended."],
			},
			suiteOutcome: { status: "full", note: "Focused tests passed." },
		})
		for (const expanded of [false, true]) {
			const markdown = buildReviewResultMarkdown(source, expanded)
			expect(markdown).toContain("### Pre-existing issues")
			expect(markdown).toContain("- Existing parser limit — src/parser.ts:12 — Legacy inputs can be rejected.")
			expect(markdown).toContain("**Edge cases considered:** Synthetic double cancellation checked")
			expect(markdown).toContain("**Verdict:** No issues found")
		}
		const terminal = stripTerminalSequences(renderReviewResultLines(source, testTheme, 120, false).join("\n"))
		expect(terminal).toContain("Pre-existing issues")
		expect(terminal).toContain("• Existing parser limit — src/parser.ts:12 — Legacy inputs can be rejected.")
		expect(terminal).toContain("Edge cases considered: Synthetic double cancellation checked")

		const without = details()
		expect(buildReviewResultMarkdown(without, false)).not.toContain("Pre-existing issues")
		expect(buildReviewResultMarkdown(without, true)).not.toContain("Edge cases considered")
		expect(stripTerminalSequences(renderReviewResultLines(without, testTheme, 120, true).join("\n"))).not.toContain(
			"Pre-existing issues",
		)
	})

	it("preserves marker lines in orchestrator prose without promoting them into triage sections", () => {
		const source = details({
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted.\nOrchestrator: The analysis discussed these labels:\nPre-existing issues:\n- prose-only bullet\nOutside stated scope: prose-only outside\nEdge cases considered: prose-only note\nRelevant tests: full. Focused tests passed.",
			suiteOutcome: { status: "full", note: "Focused tests passed." },
		})
		const collapsed = buildReviewResultMarkdown(source, false)
		expect(collapsed).not.toContain("### Pre-existing issues")
		expect(collapsed).not.toContain("### Outside stated scope")
		expect(collapsed).not.toContain("**Edge cases considered:**")
		expect(collapsed).not.toContain("prose-only bullet")
		expect(collapsed).not.toContain("prose-only outside")
		expect(collapsed).not.toContain("prose-only note")
		const expanded = buildReviewResultMarkdown(source, true)
		expect(expanded).not.toContain("### Pre-existing issues")
		expect(expanded).not.toContain("### Outside stated scope")
		expect(expanded).not.toContain("**Edge cases considered:**")
		expect(expanded).toContain("Pre-existing issues:")
		expect(expanded).toContain("- prose-only bullet")
		expect(expanded).toContain("Edge cases considered: prose-only note")
	})

	it("keeps cached semantic orchestration visible for a non-reconciled result", () => {
		const scope: ResolvedReviewScope = {
			kind: "branch",
			refs: { branch: "feature", base: "main", resolvedBase: "main", head: "feature" },
			includeWorkingTree: false,
			baseSource: "explicit",
			pinned: { baseSha: "a".repeat(40), headSha: "b".repeat(40), tipSha: "b".repeat(40) },
			headKind: "commit",
			dirty: false,
			files: { changed: 0, anchorable: 0, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath: "/fixture/repository",
			contextDir: "/fixture/context",
			commentableLinesPath: "/fixture/context/commentable-lines.json",
			limitations: [],
		}
		const selection = resolveReviewPanel({ lenses: ["spec"], all: false, concurrency: 1 })
		const state = createInitialPanelState(
			{ scope, cleanup: async () => {} },
			selection,
			{ lenses: ["spec"], all: false, concurrency: 1 },
			"/fixture/output",
		)
		const suiteOutcome = { status: "partial" as const, note: "The final cached check did not finish." }
		state.reconciliation = {
			status: "fallback",
			reason: "Cached semantic orchestration remains available.",
			provenance: {},
			provenanceTruncatedCount: 0,
			semantic: {
				schema_version: REVIEW_RECONCILIATION_VERSION,
				findings: [],
				decisions: [],
				threads: [],
				orchestration: {
					summary: "Cached process summary.",
					reviewed: "Examined the cached parser review and its focused checks.",
					suite_outcome: suiteOutcome,
					unresolved_questions: [],
				},
			},
		}
		const result = reviewResultDetails(scope, {
			state,
			progress: {
				phase: "complete",
				lenses: [],
				counts: { queued: 0, running: 0, submitted: 1, failed: 0, cancelled: 0, candidates: 0 },
				coverage: details().coverage,
				reconciliation: { status: state.reconciliation.status, reason: state.reconciliation.reason },
			},
			findings: [],
			summaryPath: "/fixture/output/summary/final.json",
			summary: reviewSummaryFixture(),
		})
		expect(result.reviewed).toBe("Examined the cached parser review and its focused checks.")
		expect(result.suiteOutcome).toEqual(suiteOutcome)
	})

	it("renders outside-stated-scope entries without creating a finding or ordinary prose section", () => {
		const source = details({
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted; 0 final findings from 1 accepted candidate. Priority counts: none.\nOutside stated scope: Legacy mode differs — src/legacy.ts:8 — P1 bug, deferred by the PR: Non-goal described in intent.md.",
			summaryTriage: {
				preExisting: [],
				outsideScope: [
					{
						title: "Legacy mode differs",
						path: "src/legacy.ts:8",
						note: "P1 bug, deferred by the PR: Non-goal described in intent.md.",
					},
				],
				edgeCases: [],
			},
		})
		for (const expanded of [false, true]) {
			const markdown = buildReviewResultMarkdown(source, expanded)
			expect(markdown).toContain("### Outside stated scope")
			expect(markdown).toContain(
				"- Legacy mode differs — src/legacy.ts:8 — P1 bug, deferred by the PR: Non-goal described in intent.md.",
			)
			expect(markdown).toContain("**Verdict:** No issues found")
			expect(markdown).not.toContain("### How it was reviewed")
			const terminal = renderReviewResultLines(source, testTheme, 120, expanded).join("\n")
			expect(terminal).toContain("Outside stated scope")
			expect(terminal).toContain("Legacy mode differs")
			expect(terminal).toContain("P1 bug, deferred by the PR:")
		}
	})

	it("states static execution once in the expanded review account", () => {
		const source = buildReviewResultMarkdown(details({ staticReview: true }), true)
		expect(source.split("Static review: no repository code was run.")).toHaveLength(2)
		expect(source).toContain("### How it was reviewed\n\nStatic review: no repository code was run.")
	})

	it("sorts P0 through P4, then path and line", () => {
		const source = buildReviewResultMarkdown(
			details({
				findings: [
					finding("z.ts", 2, "P4"),
					finding("b.ts", 2, "P2"),
					finding("z.ts", 4, "P0"),
					finding("a.ts", 10, "P2"),
					finding("a.ts", 1, "P4"),
				],
			}),
			false,
		)
		const order = ["### P0", "### P2", "### P4"].map((value) => source.indexOf(value))
		expect(order).toEqual([...order].sort((left, right) => left - right))
		expect(source.indexOf("a.ts:10")).toBeLessThan(source.indexOf("b.ts:2"))
		expect(source.indexOf("a.ts:1")).toBeLessThan(source.indexOf("z.ts:2"))
	})
})

describe("review Markdown fields and escaping", () => {
	it("hides explanation and Fix fields while collapsed and includes them while expanded", () => {
		const source = details({
			findings: [finding("src/value.ts", 42, "P1", "The complete description stays visible while collapsed.")],
		})
		for (const priority of ["P0", "P1", "P2", "P3", "P4"] as const) {
			source.findings.push(finding(`src/${priority}.ts`, 2, priority))
		}
		const collapsed = buildReviewResultMarkdown(source, false)
		expect(collapsed).toContain("The complete description stays visible while collapsed.")
		expect(collapsed).not.toContain("**Explanation**")
		expect(collapsed).not.toContain("**Fix**")
		expect(collapsed).toContain("_ctrl+o for full details_")
		const expanded = buildReviewResultMarkdown(source, true)
		for (const record of source.findings) {
			expect(expanded).toContain(record.title)
			expect(expanded).toContain(`bug · \`${record.path}:${record.line}\``)
			expect(expanded).toContain(record.description)
			expect(expanded).toContain(`**Explanation**\n\n     ${record.explanation}`)
			expect(expanded).toContain(`**Fix**\n\n     ${record.suggestion}`)
		}
		expect(expanded).toContain("_ctrl+o to collapse details_")
	})

	it("neutralises reviewer Markdown and terminal sequences without changing the result structure", () => {
		const source = buildReviewResultMarkdown(
			details({
				findings: [
					finding("src/`tick`.ts", 1, "P1", "## This cannot become a heading\n\u001b[31mred\u001b[0m", {
						title: "**Injected** [title](https://example.invalid)",
						explanation: "<script>alert('no')</script>",
					}),
				],
			}),
			false,
		)
		expect(source).toContain("\\*\\*Injected\\*\\* \\[title\\](https://example.invalid)")
		expect(source).toContain("\\#\\# This cannot become a heading")
		expect(source).not.toContain("\u001b[31m")
		expect(source).not.toContain("<script>")
		expect(source).toContain("``src/`tick`.ts:1``")
		expect(source.match(/^### P\d · Blocking · 1$/gm)).toEqual(["### P1 · Blocking · 1"])
	})

	it("abbreviates paths relative to cwd or the user's home directory", () => {
		expect(buildReviewResultMarkdown(details(), false)).toContain("Report: `summary/final.json`")
		const source = details({ summaryPath: join(homedir(), "nested", "final.json"), cwd: undefined })
		expect(buildReviewResultMarkdown(source, false)).toContain("Report: `~/nested/final.json`")
	})
})

describe("review result terminal presentation", () => {
	it("deduplicates and caps unresolved gaps, collapses resolved gaps, and compacts relevant tests", () => {
		const gaps = Array.from({ length: 7 }, (_, index) => ({
			who: `follow-up-${index + 1}:1`,
			kind: "missing_tool",
			name: `fixture-gap-${index}`,
			note: `First sentence for gap ${index}. Additional diagnostics must stay only in the full report.`,
		}))
		const encountered = gaps
			.map((gap, index) => `${gap.who} ${gap.kind}/${gap.name}: ${gap.note}${index === 0 ? " [resolved]" : ""}`)
			.join("; ")
		const unresolved = gaps
			.slice(1)
			.map((gap) => `${gap.who} ${gap.kind}/${gap.name}: ${gap.note}`)
			.join("; ")
		const source = details({
			reviewSummary: `Coverage: complete. All 2 selected lenses submitted.\nEnvironment gaps encountered by lenses: ${encountered}\nUnresolved environment gaps: ${unresolved}\nRelevant tests: partial. First test sentence passed. Second test sentence explains the focused scope. Third test sentence is omitted from the compact result.`,
		})
		const output = stripTerminalSequences(renderReviewResultLines(source, testTheme, 60, true).join("\n"))
		expect(output).not.toContain("Environment gaps encountered")
		expect(output).not.toContain("Unresolved environment gaps")
		expect(output).not.toContain("fixture-gap-0")
		expect(output).toContain("1 gap resolved by the orchestrator")
		expect(output).toContain("• fixture-gap-1")
		expect(output).toContain("missing tool · follow-up-2")
		expect(output).not.toContain("missing_tool")
		expect(output).not.toContain("follow-up-2:1")
		expect(output).toContain("+1 more in summary/final.json")
		expect(output).not.toContain("Additional diagnostics")
		expect(output).toContain("First test sentence passed.")
		expect(compactText(output)).toContain(compactText("Second test sentence explains the focused scope."))
		expect(output).toContain("Third test sentence")
	})

	it("reads the coordinator's deduplicated gap bullets", () => {
		const source = details({
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted.\nEnvironment gaps:\n- spec:1 dependency/private-fixture: Credentials unavailable. [unresolved]\n- follow-up-1:1 missing_tool/nightly: Token unavailable. [resolved]",
		})
		const output = stripTerminalSequences(renderReviewResultLines(source, testTheme, 60, true).join("\n"))
		expect(compactText(output)).toContain(compactText("• private-fixture dependency · spec Credentials unavailable."))
		expect(output).toContain("1 gap resolved by the orchestrator")
		expect(output).not.toContain("nightly")
		const markdown = buildReviewResultMarkdown(source, true)
		expect(markdown).toContain("_1 gap resolved by the orchestrator_")
		expect(markdown).toContain("- **private-fixture**\n  dependency · spec\n  Credentials unavailable.")
		expect(markdown).not.toContain("**nightly**")
	})

	it("does not split environment-gap notes inside backtick spans or before whitespace-free periods", () => {
		const command =
			"`python -c 'import pytest; print(pytest.__version__)'` failed with `ModuleNotFoundError: No module named 'pytest'`"
		const source = details({
			reviewSummary: `Coverage: complete. All 2 selected lenses submitted.\nEnvironment gaps:\n- spec:1 missing_tool/pytest: ${command}, so the focused Python fixture could not start. Additional diagnostics stay in the report. [unresolved]`,
		})
		for (const theme of [testTheme, undefined]) {
			const rows = renderReviewResultLines(source, theme, 60, true)
			const output = compactText(rows.join("\n"))
			expect(output).toContain(compactText(command))
			expect(output).toContain("sothefocusedPythonfixturecouldnotsta…")
			expect(output).not.toContain("Additionaldiagnostics")
			expect(rows.map(stripTerminalSequences).join("\n")).not.toMatch(/^\s*__version__/m)
			if (theme === undefined) expect(rows.every((row) => !row.includes("\u001b"))).toBe(true)
		}
	})

	it.each([60, 100, 220])("keeps every ANSI-stripped line within width %i in both expansion states", (width) => {
		const source = details({
			findings: [
				finding(
					"src/a/very/long/path/that/keeps/going/AuthorizationHandler.ts",
					42,
					"P1",
					"Long description ".repeat(30),
					{
						title: "A verbose finding title ".repeat(8),
					},
				),
			],
			reviewSummary: `Coverage: complete. All 2 selected lenses submitted.\nOrchestrator: ${"Reviewed the migration and reconciled all retained findings with focused evidence. ".repeat(12)}\nEnvironment gaps:\n- spec:1 missing_tool/pytest: \`python -c 'import pytest; print(pytest.__version__)'\` failed with \`ModuleNotFoundError: No module named 'pytest'\`, so the focused fixture could not start. [unresolved]\nRelevant tests: partial. ${"The focused command completed with documented fixture limitations. ".repeat(8)}`,
		})
		for (const expanded of [false, true]) {
			const rows = renderReviewResultLines(source, testTheme, width, expanded, 1)
			const overflow = rows
				.map((row) => stripTerminalSequences(row))
				.map((row, index) => ({ index, width: visibleWidth(row), row }))
				.filter((row) => row.width > width)
			expect(overflow, `${expanded ? "expanded" : "collapsed"}`).toEqual([])
		}
	})

	it("styles status words, severity headings, and accent finding paths", () => {
		const source = details({
			findings: [
				finding("src/p1.ts", 1, "P1"),
				finding("src/p2.ts", 2, "P2"),
				finding("src/p3.ts", 3, "P3"),
				finding("src/p4.ts", 4, "P4"),
			],
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted.\nRelevant tests: full. The focused checks passed.",
		})
		const output = renderReviewResultLines(source, testTheme, 120, false, 1).join("\n")
		expect(output).toContain(testTheme.bold("Verdict:"))
		expect(output).toContain(testTheme.bold("Checks:"))
		expect(output).toContain(testTheme.fg("error", "Blocking issues found"))
		expect(output).toContain("Relevant tests ran")
		for (const [priority, color] of [
			["P1", "error"],
			["P2", "warning"],
			["P3", "accent"],
			["P4", "dim"],
		] as const) {
			const label = priority === "P1" ? "Blocking" : priority === "P2" ? "Worth fixing" : "Minor"
			expect(output).toContain(testTheme.bold(testTheme.fg(color, `${priority} · ${label} · 1`)))
			expect(output).toContain(testTheme.fg("accent", `src/${priority.toLowerCase()}.ts:${Number(priority.slice(1))}`))
		}

		const partial = details({
			coverage: { ...details().coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 1 },
			reviewSummary:
				"Coverage: partial. Unfinished lenses: spec. 1/2 selected lenses submitted.\nRelevant tests: not_run. No command ran.",
		})
		const partialOutput = renderReviewResultLines(partial, testTheme, 100, false, 1).join("\n")
		expect(partialOutput).toContain(testTheme.fg("warning", "Relevant tests didn't run: No command ran."))
		expect(stripTerminalSequences(partialOutput).replace(/\s+/g, " ")).toContain(
			"1 of 2 reviewers finished; some areas may not have been checked.",
		)
		expect(partialOutput).toContain(testTheme.bold(testTheme.fg("warning", "▲ 1 of 2 reviewers finished · ")))
		expect(partialOutput).not.toContain("not fully verified")

		const staticOutput = renderReviewResultLines(details({ staticReview: true }), testTheme, 100, false, 1).join("\n")
		expect(staticOutput).toContain(testTheme.fg("muted", "Code not run (static review)"))
		expect(staticOutput).not.toContain("code not run ·")
	})

	it("moves the process summary, full test note, and gaps to the expanded appendix", () => {
		const orchestrator = `${"Reviewed setup and findings with focused source verification. ".repeat(6)}final migration decision.`
		const source = details({
			reviewed: "Examined parser and verifier paths, then ran focused regression checks.",
			reviewSummary: `Coverage: complete. All 2 selected lenses submitted.\nOrchestrator: ${orchestrator}\nEnvironment gaps:\n- follow-up-1:1 missing_tool/nightly: Token unavailable. [unresolved]\nRelevant tests: partial. First focused test sentence passed with extensive supporting context. Second sentence describes the complete scope with additional verification detail. Third sentence must remain complete in the expanded tests section.`,
		})
		const collapsed = compactText(renderReviewResultLines(source, testTheme, 100, false).join("\n"))
		expect(collapsed).toContain("Reviewed:Examinedparserandverifierpaths")
		expect(collapsed).not.toContain("Howitwasreviewed")
		expect(collapsed).not.toContain("Testsrun")
		expect(collapsed).not.toContain("Environmentgaps")
		expect(collapsed).not.toContain(compactText(orchestrator))

		const expandedRows = renderReviewResultLines(source, testTheme, 100, true)
		const expanded = compactText(expandedRows.join("\n"))
		expect(expanded).toContain(compactText(orchestrator))
		expect(expanded).toContain("finalmigrationdecision.")
		expect(expanded).toContain("Thirdsentencemustremaincomplete")
		expect(expanded).toContain("Environmentgaps")
		const how = expanded.indexOf("Howitwasreviewed")
		const tests = expanded.indexOf("Testsrun")
		const gaps = expanded.indexOf("Environmentgaps")
		expect(tests).toBeGreaterThan(how)
		expect(gaps).toBeGreaterThan(tests)
		expect(buildReviewResultMarkdown(source, true)).toContain(orchestrator)
	})

	it("wraps prose with hanging indents and separates globally numbered findings", () => {
		const source = details({
			findings: [
				finding(
					"src/one.ts",
					1,
					"P2",
					"A long finding body that wraps under its numbered title without losing the left alignment.".repeat(2),
					{
						title: "A long P2 finding title that wraps across a narrow terminal while retaining its number",
					},
				),
				finding("src/two.ts", 2, "P2"),
				finding("src/zero.ts", 3, "P1"),
			],
			reviewSummary:
				"Coverage: complete. All 2 selected lenses submitted.\nOrchestrator: This is a deliberately long accountable summary whose wrapped lines should retain the same indentation at a narrow width.",
		})
		const rows = renderReviewResultLines(source, testTheme, 40, false)
		const plain = rows.map(stripTerminalSequences)
		expect(rows.every((row) => visibleWidth(row) <= 40)).toBe(true)
		const reviewed = details({
			reviewed: "Examined parser and verifier paths, then ran focused regression checks across the affected areas.",
		})
		const reviewedRows = renderReviewResultLines(reviewed, testTheme, 40, false).map(stripTerminalSequences)
		const reviewedStart = reviewedRows.findIndex((row) => row.includes("Reviewed:"))
		expect(reviewedRows[reviewedStart + 1]).toMatch(/^ {10}\S/)
		const firstTitle = plain.findIndex((row) => row.includes("2. A long P2 finding title"))
		expect(plain[firstTitle + 1]).toMatch(/^ {3}\S/)
		expect(plain.findIndex((row) => row.includes("P1 · Blocking · 1"))).toBeGreaterThanOrEqual(0)
		expect(plain.findIndex((row) => row.includes("P2 · Worth fixing · 2"))).toBeGreaterThanOrEqual(0)
		expect(plain[firstTitle - 1]).toBe("P2 · Worth fixing · 2")
		const lastTitle = plain.findIndex((row) => row.includes("3. P2 finding title"))
		expect(plain[lastTitle - 1]).toBe("")
		expect(plain[lastTitle + 1]).toMatch(/^\s+bug · src\//)
	})
})

describe("assistant-style Markdown rendering", () => {
	it.each(WIDTHS)("keeps collapsed and expanded Markdown within width %i", (width) => {
		const source = details({
			findings: [
				finding(
					"src/非常に長いディレクトリ/checkout/💥/AuthorizationHandler.ts",
					82,
					"P1",
					"長い説明文 🚨 ".repeat(20),
					{
						title: "認可チェックを再検証してください 🚨 ".repeat(4),
						type: "security",
					},
				),
			],
		})
		for (const expanded of [false, true]) {
			const rows = renderReviewResultLines(source, testTheme, width, expanded, width > 5 ? 1 : 0)
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true)
			if (width >= 60) {
				expect(rows.some((row) => row.includes("Review done"))).toBe(true)
				expect(
					rows.some((row) => row.includes(expanded ? "ctrl+o to collapse details" : "ctrl+o for full details")),
				).toBe(true)
			}
		}
	})

	it("retains complete expanded fields through the standard custom-message renderer", () => {
		const source = details({ findings: [finding("src/value.ts", 42, "P1", "Long description ".repeat(20))] })
		const message = {
			role: "custom" as const,
			customType: REVIEW_RESULT_CUSTOM_TYPE,
			content: "",
			display: true,
			details: source,
			timestamp: 0,
		}
		const renderer = reviewResultRenderer(message, messageRenderOptions(true, 1), testTheme)
		if (!renderer) throw new Error("Expected the review Markdown renderer")
		const output = compactText(renderer.render(80).join(""))
		for (const field of [
			...source.findings.flatMap((record) => [
				record.title,
				`${record.path}:${record.line}`,
				record.description,
				record.explanation,
				record.suggestion,
			]),
			"reconciled the findings carefully.",
		]) {
			expect(output).toContain(compactText(field))
		}
		expect(output).toContain("Relevant-testoutcomeunknown:Norelevant-testoutcomewasreportedbeforethereviewfin…")
		expect(renderReviewResult(source)).toBe(buildReviewResultMarkdown(source, true))
	})
})
