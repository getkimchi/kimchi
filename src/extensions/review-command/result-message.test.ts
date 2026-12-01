import { homedir } from "node:os"
import { join } from "node:path"
import { initTheme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import { FINDING_SCHEMA_VERSION, type ReviewFindingRecord } from "../review-submit/store.js"
import type { ReviewResultDetails } from "./result-message.js"
import {
	buildReviewResultMarkdown,
	REVIEW_RESULT_CUSTOM_TYPE,
	renderReviewResult,
	renderReviewResultLines,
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
		summaryPath: "/tmp/review/summary/final.json",
		cwd: "/tmp/review",
		...overrides,
	}
}

function compactText(value: string): string {
	return stripTerminalSequences(value).replace(/\s+/g, "")
}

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
		expect(source).toContain("## ✔ Review done · 2 findings (1 P3, 1 P4)")
		expect(source).toContain("`feature` → `main`")
		expect(source).toContain("Coverage: complete. All 2 selected lenses submitted.")
		expect(source).not.toContain("final findings from")
		expect(source).not.toContain("accepted candidate")
		expect(source).not.toContain("Priority counts:")
		expect(source).toContain("Orchestrator: reconciled the findings carefully.")
		expect(source.indexOf("### P3")).toBeLessThan(source.indexOf("### P4"))
		for (const target of [
			["P3 finding title", "src/second.ts:4", "A reliability-level description."],
			["P4 finding title", "src/first.ts:2", "A documentation-level description."],
		]) {
			expect(source).toContain(`**${target[0]}**`)
			expect(source).toContain(`\`bug\` · \`${target[1]}\``)
			expect(source).toContain(target[2])
		}
		expect(source).toContain("Report: `summary/final.json`")
		expect(source).toContain("_ctrl+o for full details_")
	})

	it("keeps incomplete and failed headline variants with partial-coverage notes", () => {
		const partial = details({
			coverage: { ...details().coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 1 },
		})
		expect(buildReviewResultMarkdown(partial, false)).toContain("## ▲ Review incomplete · no findings")
		expect(buildReviewResultMarkdown(partial, false)).toContain("▲ Partial coverage: spec did not finish.")
		const failed = details({
			coverage: { ...details().coverage, status: "partial", unfinished_lenses: ["spec"], submitted_lenses: 0 },
		})
		const markdown = buildReviewResultMarkdown(failed, false)
		expect(markdown).toContain("## ✖ Review failed · no findings")
		expect(markdown).toContain("Coverage: partial. Unfinished lenses: spec. 0/2 selected lenses submitted.")
		expect(markdown).not.toContain("accepted candidate")
		expect(markdown).not.toContain("Priority counts:")
		expect(markdown).not.toContain("## ✔ Review done")
	})

	it("states static execution in the summary and avoids repeating it", () => {
		const source = buildReviewResultMarkdown(details({ staticReview: true }), false)
		expect(source.split("Static review: no repository code was run.")).toHaveLength(2)
		expect(source).toContain("Static review: no repository code was run.\n\nCoverage: complete.")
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
		expect(collapsed).not.toContain("Explanation:")
		expect(collapsed).not.toContain("Fix:")
		expect(collapsed).toContain("_ctrl+o for full details_")
		const expanded = buildReviewResultMarkdown(source, true)
		for (const record of source.findings) {
			expect(expanded).toContain(`**${record.title}**`)
			expect(expanded).toContain(`\`bug\` · \`${record.path}:${record.line}\``)
			expect(expanded).toContain(record.description)
			expect(expanded).toContain(`Explanation: ${record.explanation}`)
			expect(expanded).toContain(`Fix: ${record.suggestion}`)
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
		expect(source.match(/^### P\d$/gm)).toEqual(["### P1"])
	})

	it("abbreviates paths relative to cwd or the user's home directory", () => {
		expect(buildReviewResultMarkdown(details(), false)).toContain("Report: `summary/final.json`")
		const source = details({ summaryPath: join(homedir(), "nested", "final.json"), cwd: undefined })
		expect(buildReviewResultMarkdown(source, false)).toContain("Report: `~/nested/final.json`")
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
		const renderer = reviewResultRenderer(message, { expanded: true, outputPad: 1 }, testTheme)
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
			"Orchestrator: reconciled the findings carefully.",
		]) {
			expect(output).toContain(compactText(field))
		}
		expect(output).toContain("Coverage:complete.All2selectedlensessubmitted.")
		expect(renderReviewResult(source)).toBe(buildReviewResultMarkdown(source, true))
	})
})
