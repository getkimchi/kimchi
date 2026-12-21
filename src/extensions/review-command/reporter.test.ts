import { stripTerminalSequences, Text, type TUI, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { customReviewLensFixture } from "../__mocks__/review-lenses.js"
import { testTheme } from "../__mocks__/theme.js"
import { type ReviewPanelSelectionInput, resolveReviewPanel } from "../review-panel/lenses.js"
import type {
	ReviewFollowUpProgress,
	ReviewOrchestrationProgress,
	ReviewPanelProgress,
	ReviewPanelResult,
} from "../review-panel/types.js"
import { FINDING_SCHEMA_VERSION } from "../review-submit/store.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import { reporter } from "./command.js"
import { isReviewWidgetMounted, showReviewStartupIndicator, stopReviewProgressAnimation } from "./progress-widget.js"
import { REVIEW_RESULT_CUSTOM_TYPE } from "./result-message.js"

const BASE_SHA = "a".repeat(40)
const HEAD_SHA = "b".repeat(40)
const CHECKOUT_PATH = "/private/review/checkout/must-not-appear"
const WIDTHS = [60, 80, 120] as const
const contexts = new Set<ReturnType<typeof createCommandContext>>()

function commandContext() {
	const ctx = createCommandContext()
	contexts.add(ctx)
	return ctx
}

afterEach(() => {
	for (const ctx of contexts) stopReviewProgressAnimation(ctx)
	contexts.clear()
	vi.useRealTimers()
})

function target(): ResolvedReviewTarget {
	return {
		scope: {
			kind: "branch",
			refs: { branch: "feature", base: "main", resolvedBase: "refs/heads/main", head: "feature" },
			includeWorkingTree: false,
			baseSource: "explicit",
			pinned: { baseSha: BASE_SHA, headSha: HEAD_SHA, tipSha: HEAD_SHA },
			headKind: "commit",
			dirty: false,
			files: { changed: 3, anchorable: 3, unanchorable: 0 },
			anchorSource: "local",
			checkoutPath: CHECKOUT_PATH,
			contextDir: "/private/review/context",
			commentableLinesPath: "/private/review/context/commentable-lines.json",
			limitations: [],
		},
		cleanup: async () => {},
	}
}

function selection(input: ReviewPanelSelectionInput = { concurrency: 1 }) {
	return resolveReviewPanel({
		...(input.lenses === undefined && input.customLenses ? { lenses: input.customLenses.map((lens) => lens.id) } : {}),
		...input,
	})
}

function coverage(lensCount: number): ReviewPanelProgress["coverage"] {
	return {
		status: "complete",
		unfinished_lenses: [],
		selected_lenses: lensCount,
		submitted_lenses: lensCount,
		failed_lenses: 0,
		cancelled_lenses: 0,
		candidate_count: 3,
		final_finding_count: 1,
		provenance_truncated_count: 0,
		findings_by_priority: { P0: 0, P1: 0, P2: 1, P3: 0, P4: 0 },
	}
}

function progress(selected: ReturnType<typeof selection>, complete = false): ReviewPanelProgress {
	return {
		phase: complete ? "complete" : "reviewing",
		lenses: selected.lenses.map((lens, index) => ({
			id: lens.id,
			...(lens.name === undefined ? {} : { name: lens.name }),
			writer: lens.writer,
			status: complete ? "submitted" : index === 0 ? "submitted" : index === 1 ? "running" : "queued",
			reasons: lens.reasons,
			candidateCount: index === 0 ? 2 : index === 1 ? 1 : 0,
			...(index === 2 ? { error: "diagnostic text that must not enter the widget" } : {}),
		})),
		counts: {
			queued: complete ? 0 : Math.max(0, selected.lenses.length - 2),
			running: complete || selected.lenses.length < 2 ? 0 : 1,
			submitted: complete ? selected.lenses.length : 1,
			failed: 0,
			cancelled: 0,
			candidates: 3,
		},
		coverage: coverage(selected.lenses.length),
		reconciliation: complete
			? { status: "reconciled", reason: "All candidates reconciled." }
			: { status: "pending", reason: "Reconciliation pending." },
	}
}

function result(
	selected: ReturnType<typeof selection>,
): Pick<ReviewPanelResult, "progress" | "findings" | "summaryPath" | "summary"> {
	return {
		progress: progress(selected, true),
		findings: [
			{
				schema_version: FINDING_SCHEMA_VERSION,
				id: "finding-1",
				writer: "final",
				seq: 1,
				created_at: "2026-11-25T12:00:00Z",
				path: "src/value.ts",
				line: 2,
				title: "The new export lacks a behavior guard",
				description: "The new export changes behavior without a guard.",
				explanation: "Static inspection confirms the missing guard.",
				suggestion: "Guard the changed behavior.",
				priority: "P2",
				type: "bug",
				derived_from: ["candidate-1"],
			},
		],
		summaryPath: "/private/review/output/summary/final.json",
		summary: {
			schema_version: "review-summary/v1",
			writer: "final",
			created_at: "2026-11-25T12:00:00Z",
			body: "Coverage: complete.",
			environment_gaps: [],
			coverage: progress(selected, true).coverage,
		},
	}
}

function activity(
	phase: ReviewOrchestrationProgress["phase"],
	followUps: ReviewFollowUpProgress[] = [],
	fallback = false,
): ReviewOrchestrationProgress {
	return { phase, followUps, fallback }
}

function widgetRows(ctx: ReturnType<typeof createCommandContext>, width: number): string[] {
	const content = vi.mocked(ctx.ui.setWidget).mock.calls.at(-1)?.[1]
	expect(typeof content).toBe("function")
	if (typeof content !== "function") return []
	const factory = content as unknown as (tui: TUI, theme: typeof testTheme) => { render(width: number): string[] }
	return factory({ requestRender: vi.fn() } as unknown as TUI, testTheme).render(width)
}

function expectWidgetBudget(ctx: ReturnType<typeof createCommandContext>, width: number): string[] {
	const rows = widgetRows(ctx, width)
	expect(rows.length, rows.join("\n")).toBeLessThanOrEqual(13)
	for (const row of rows) if (row) expect(new Text(row, 0, 0).render(width)).toHaveLength(1)
	return rows
}

describe("orchestrated TUI review progress", () => {
	it("animates startup feedback and updates its current step", () => {
		vi.useFakeTimers()
		const ctx = commandContext()
		showReviewStartupIndicator(ctx, "Starting review…")
		expect(stripTerminalSequences(widgetRows(ctx, 120).join("\n"))).toContain("⠋ Starting review…")
		vi.advanceTimersByTime(80)
		expect(stripTerminalSequences(widgetRows(ctx, 120).join("\n"))).toContain("⠙ Starting review…")
		showReviewStartupIndicator(ctx, "Resolving target…")
		expect(stripTerminalSequences(widgetRows(ctx, 120).join("\n"))).toContain("⠙ Resolving target…")
		stopReviewProgressAnimation(ctx)
		expect(vi.getTimerCount()).toBe(0)
		expect(isReviewWidgetMounted(ctx)).toBe(false)
	})

	it("moves Setup, Review, Verify, and Report through their lifecycle", () => {
		vi.useFakeTimers()
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec", "standards"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		expect(widgetRows(ctx, 120).find((row) => row.includes("1 Setup"))).toContain("preparing worktrees")
		report.selection(selected)
		report.progress(progress(selected))
		report.orchestration(activity("reviewing"))
		const first = widgetRows(ctx, 120).join("\n")
		expect(first).toContain("⠋")
		expect(first).toContain("2 Review")
		expect(first).toContain("3 Verify")
		expect(isReviewWidgetMounted(ctx)).toBe(true)

		vi.advanceTimersByTime(80)
		report.orchestration(activity("reconciling"))
		const reconciling = widgetRows(ctx, 120)
		expect(reconciling.find((row) => row.includes("3 Verify"))).toContain("verifying & reconciling")
		expect(reconciling.find((row) => row.includes("4 Report"))).toContain("○")
		report.orchestration(activity("finalizing"))
		expect(widgetRows(ctx, 120).find((row) => row.includes("4 Report"))).toContain("⠙")

		report.orchestration(activity("complete"))
		expect(widgetRows(ctx, 120).find((row) => row.includes("4 Report"))).toContain("findings written")
		report.result(result(selected))
		expect(vi.getTimerCount()).toBe(0)
		expect(isReviewWidgetMounted(ctx)).toBe(false)
	})

	it("aligns phase and agent status columns and colours every row by state", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec", "standards", "operational"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(progress(selected))
		report.orchestration(activity("reviewing"))
		const rows = widgetRows(ctx, 120)
		const plain = rows.map(stripTerminalSequences)
		const review = plain.find((row) => row.includes("2 Review"))
		const running = plain.find((row) => row.includes("standards"))
		expect(running?.indexOf("⠋")).toBe(review?.indexOf("⠋"))
		const done = plain.find((row) => row.includes("spec"))
		expect(done).toContain("2 issues")
		expect(done).not.toContain("done")

		const green = testTheme.fg("success", "marker").split("marker")[0]
		const yellow = testTheme.fg("warning", "marker").split("marker")[0]
		const dim = testTheme.fg("dim", "marker").split("marker")[0]
		expect(rows.find((row) => row.includes("spec"))?.startsWith(green)).toBe(true)
		expect(rows.find((row) => row.includes("standards"))?.startsWith(yellow)).toBe(true)
		expect(rows.find((row) => row.includes("operational"))?.startsWith(dim)).toBe(true)
		expect(rows.find((row) => row.includes("3 Verify"))?.startsWith(dim)).toBe(true)
	})

	it.each(["数据库数据库数据库", "e\u0301".repeat(10)])("aligns statuses by display cells for %s", (name) => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({
			customLenses: [customReviewLensFixture("wide-display", name, "Check display width.")],
		})
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(progress(selected))
		report.orchestration(activity("reviewing"))
		const plain = widgetRows(ctx, 120).map(stripTerminalSequences)
		const expectedColumn = Math.max(20, visibleWidth(name) + 7)
		expect(expectedColumn).not.toBe(Math.max(20, name.length + 7))
		for (const row of [plain.find((line) => line.includes("2 Review")), plain.find((line) => line.includes(name))]) {
			if (!row) throw new Error("Expected a review stage and custom-lens row")
			const marker = row.indexOf("●")
			expect(marker).toBeGreaterThanOrEqual(0)
			expect(visibleWidth(row.slice(0, marker))).toBe(expectedColumn)
		}
	})

	it("shows follow-ups, the short pinned head SHA, and the deterministic fallback without diagnostic reasons", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ all: true, concurrency: 2 })
		const prTarget = target()
		prTarget.scope.pullRequest = {
			provider: "github",
			url: "https://github.com/owner/repository/pull/42",
			number: 42,
			title: "Improve review target handling",
			reportedHeadSha: HEAD_SHA,
			headMoved: false,
		}
		const report = reporter(ctx, true, api)
		report.scope(prTarget)
		report.selection(selected)
		report.progress(progress(selected, true))
		report.orchestration(
			activity(
				"reconciling",
				[
					{ id: "follow-up-1", status: "submitted", candidateCount: 2 },
					{ id: "follow-up-2", status: "running", candidateCount: 1 },
					{ id: "follow-up-3", status: "failed", candidateCount: 0 },
				],
				true,
			),
		)
		const rows = expectWidgetBudget(ctx, 120)
		const plain = rows.map(stripTerminalSequences)
		const output = plain.join("\n")
		expect(output).toContain(`feature  →  main · ${HEAD_SHA.slice(0, 7)}`)
		expect(output).not.toContain("Improve review target handling")
		expect(output).toContain("5 reviewers done")
		expect(output).toContain("deterministic fallback")
		expect(output).not.toContain("more follow-ups")
		expect(output).not.toContain("candidates")
		expect(output).not.toContain("diagnostic text")
		expect(output).not.toContain(CHECKOUT_PATH)
		expect(output).not.toContain(HEAD_SHA)
		expect(plain.find((row) => row.includes("follow-up-1"))).toContain("● 2 issues")
		expect(plain.find((row) => row.includes("follow-up-2"))).toContain("1 issue so far")
		expect(plain.find((row) => row.includes("follow-up-3"))).toContain("✖ failed")
		expect(plain.findIndex((row) => row.includes("3 Verify"))).toBeLessThan(
			plain.findIndex((row) => row.includes("follow-up-1")),
		)
		expect(plain.at(-1)).toContain("4 Report")
		expect(rows).toHaveLength(13)
	})

	it.each(["branch", "working-tree"] as const)("shows the short pinned head SHA for a %s target", (kind) => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const scopedTarget = target()
		scopedTarget.scope.kind = kind
		const report = reporter(ctx, true, api)
		report.scope(scopedTarget)
		const expected = `Reviewing  feature  →  main · ${HEAD_SHA.slice(0, 7)}`
		expect(widgetRows(ctx, 120)[0]).toBe(testTheme.bold(expected))
	})

	it("omits the head qualifier when no pinned SHA is available", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const scopedTarget = target()
		scopedTarget.scope.pinned.headSha = ""
		const report = reporter(ctx, true, api)
		report.scope(scopedTarget)
		expect(stripTerminalSequences(widgetRows(ctx, 120)[0] ?? "")).toBe("Reviewing  feature  →  main")
	})

	it("keeps overlapping Review and Verify independent and places follow-ups under Verify", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec", "standards"], concurrency: 2 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(progress(selected))
		report.orchestration({
			...activity("reviewing", [{ id: "follow-up-1", status: "running", candidateCount: 0 }]),
			activity: "starting follow-up",
		})
		const plain = widgetRows(ctx, 120).map(stripTerminalSequences)
		const review = plain.find((row) => row.includes("2 Review"))
		const verifyIndex = plain.findIndex((row) => row.includes("3 Verify"))
		const followUpIndex = plain.findIndex((row) => row.includes("follow-up-1"))
		expect(review).toContain("running · 1/2 done")
		expect(review).not.toContain("1/3")
		expect(plain[verifyIndex]).toContain("starting follow-up")
		expect(plain[verifyIndex]).toContain("⠋")
		expect(followUpIndex).toBeGreaterThan(verifyIndex)
	})

	it("runs Verify during the post-lens checking gap instead of leaving it waiting", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec", "standards"], concurrency: 2 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(progress(selected, true))
		report.orchestration(activity("reviewing"))
		const plain = widgetRows(ctx, 120).map(stripTerminalSequences)
		expect(plain.find((row) => row.includes("2 Review"))).toContain("2 reviewers done")
		expect(plain.find((row) => row.includes("3 Verify"))).toContain("checking findings")
		expect(plain.find((row) => row.includes("3 Verify"))).toContain("⠋")
		expect(plain.find((row) => row.includes("4 Report"))).toContain("waiting")
	})

	it("keeps running stages and work rows free of elapsed durations", () => {
		vi.useFakeTimers()
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec", "standards"], concurrency: 2 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(progress(selected))
		report.orchestration({
			...activity("reviewing", [{ id: "follow-up-1", status: "running", candidateCount: 1 }]),
			activity: "running commands",
		})
		vi.advanceTimersByTime(60_100)
		const output = widgetRows(ctx, 120).map(stripTerminalSequences).join("\n")
		expect(output).toContain("running commands")
		expect(output).toContain("follow-up-1")
		expect(output).not.toMatch(/\d+(?:\.\d+)?(?:ms|s)\b/)

		report.orchestration({
			...activity("reviewing", [{ id: "follow-up-1", status: "running", candidateCount: 1 }]),
			activity: "reviewing findings",
		})
		const verify = widgetRows(ctx, 120)
			.map(stripTerminalSequences)
			.find((row) => row.includes("3 Verify"))
		expect(verify).toContain("reviewing findings")
		expect(verify).not.toContain("running commands")
	})

	it("says no issues only for a completed empty lens and never emits zero issue counts", () => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec"], concurrency: 1 })
		const current = progress(selected, true)
		current.lenses[0].candidateCount = 0
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(current)
		report.orchestration(activity("reviewing"))
		const rows = widgetRows(ctx, 120)
		const output = rows.join("\n")
		expect(output).toContain("no issues")
		expect(output).not.toContain("0 issues")
		const green = testTheme.fg("success", "marker").split("marker")[0]
		expect(rows.find((row) => row.includes("no issues"))?.startsWith(green)).toBe(true)
	})

	it.each([
		{ count: 6, hidden: 2, running: 1 },
		{ count: 8, hidden: 4, running: 3 },
	])("collapses $count custom lenses within the widget budget while retaining failures", async ({
		count,
		hidden,
		running,
	}) => {
		const ctx = commandContext()
		const { api } = createExtensionApi()
		const selected = selection({
			customLenses: Array.from({ length: count }, (_, index) =>
				customReviewLensFixture(`lens-${index + 1}`, `Lens ${index + 1}`, "Check boundaries."),
			),
		})
		const current = progress(selected)
		for (const lens of current.lenses.slice(1, -1)) lens.status = "running"
		const last = current.lenses.at(-1)
		if (last) last.status = "failed"
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.progress(current)
		report.orchestration(
			activity("reviewing", [
				{ id: "follow-up-1", status: "submitted", candidateCount: 1 },
				{ id: "follow-up-2", status: "running", candidateCount: 0 },
				{ id: "follow-up-3", status: "failed", candidateCount: 0 },
			]),
		)

		const plain = expectWidgetBudget(ctx, 120).map(stripTerminalSequences)
		expect(plain.some((row) => row.includes(`+${hidden} more lenses: ${running} running, 1 done`))).toBe(true)
		expect(plain.some((row) => row.includes("Lens 2") && row.includes("issue so far"))).toBe(true)
		expect(plain.some((row) => row.includes(`Lens ${count}`) && row.includes("failed"))).toBe(true)
		expect(plain).toHaveLength(13)
	})

	for (const input of [
		{ lenses: ["spec"], concurrency: 1 },
		{ concurrency: 2 },
		{ all: true, concurrency: 2 },
	] satisfies ReviewPanelSelectionInput[]) {
		for (const width of WIDTHS) {
			it(`keeps ${JSON.stringify(input)} within one terminal row per line at width ${width}`, () => {
				const ctx = commandContext()
				const { api } = createExtensionApi()
				const selected = selection(input)
				const report = reporter(ctx, true, api)
				report.scope(target())
				report.selection(selected)
				report.progress(progress(selected))
				report.orchestration(activity("reviewing"))
				expectWidgetBudget(ctx, width)
			})
		}
	}

	it("removes the widget and publishes one custom transcript result", () => {
		const ctx = commandContext()
		const { api, sendMessage } = createExtensionApi()
		const selected = selection({ lenses: ["spec"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		report.scope(target())
		report.selection(selected)
		report.result(result(selected))
		expect(vi.mocked(ctx.ui.setWidget).mock.calls.at(-1)?.[1]).toBeUndefined()
		expect(sendMessage).toHaveBeenCalledOnce()
		expect(sendMessage.mock.calls[0]?.[0].customType).toBe(REVIEW_RESULT_CUSTOM_TYPE)
		expect(String(sendMessage.mock.calls[0]?.[0].content)).toContain("✔ Review done · 1 finding")
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})

describe("unchanged non-TUI review reporting", () => {
	it("keeps duplicate lens IDs visible in reviewer lists and 52-column progress rows", () => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api } = createExtensionApi()
		const name = "x".repeat(40)
		const selected = selection({
			customLenses: [
				customReviewLensFixture("first", name, "First focus."),
				customReviewLensFixture("second", name, "Second focus."),
			],
		})
		const [first, second] = selected.lenses
		if (!first || !second) throw new Error("Expected two custom lenses")
		const report = reporter(ctx, true, api)

		report.selection(selected)
		report.progress(progress(selected))

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			`Reviewers:\n${first.id} (Selected with --lens.; global config)\n${second.id} (Selected with --lens.; global config)\nEffective concurrency: 2`,
			"info",
		)
		const rows = vi.mocked(ctx.ui.setWidget).mock.calls.at(-1)?.[1]
		expect(rows).toEqual(
			expect.arrayContaining([
				expect.stringContaining(`✓ ${first.id}: submitted`),
				expect.stringContaining(`▶ ${second.id}: running`),
			]),
		)
	})

	it("uses custom display names in selection notices and progress rows", () => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api } = createExtensionApi()
		const selected = selection({
			customLenses: [
				customReviewLensFixture("db-migrations", "Database Migrations", "Review migration safety.", "project"),
			],
		})
		const report = reporter(ctx, true, api)

		report.selection(selected)
		report.progress(progress(selected))

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			"Reviewers:\nDatabase Migrations (Selected with --lens.; project config)\nEffective concurrency: 1",
			"info",
		)
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(
			"review-panel",
			expect.arrayContaining([expect.stringContaining("✓ Database Migrations: submitted")]),
			{ placement: "aboveEditor" },
		)
		const widgetText = vi
			.mocked(ctx.ui.setWidget)
			.mock.calls.flatMap(([, content]) => (Array.isArray(content) ? content : []))
			.join("\n")
		expect(widgetText).not.toContain("db-migrations")
	})

	it("uses custom display names for unfinished reviewers in result summaries", () => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api } = createExtensionApi()
		const selected = selection({
			customLenses: [customReviewLensFixture("local-lens", "Local Lens", "Check local behavior.")],
		})
		const unfinished = result(selected)
		unfinished.progress.coverage = {
			...unfinished.progress.coverage,
			status: "partial",
			submitted_lenses: 0,
			unfinished_lenses: ["local-lens"],
		}
		const report = reporter(ctx, true, api)

		report.result(unfinished)

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("unfinished reviewers: Local Lens."),
			"info",
		)
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("local-lens"), "info")
	})

	it("keeps the exact notification and string-array widget sequence", () => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api, sendMessage } = createExtensionApi()
		const selected = selection({ lenses: ["spec"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		report.scope(target(), "/private/review/run")
		report.selection(selected)
		report.progress(progress(selected))
		const beforeActivity = vi.mocked(ctx.ui.setWidget).mock.calls.length
		report.orchestration(activity("finalizing"))
		expect(vi.mocked(ctx.ui.setWidget).mock.calls).toHaveLength(beforeActivity)
		report.result(result(selected))
		expect(vi.mocked(ctx.ui.notify).mock.calls.map(([message]) => message)).toEqual([
			`Review scope pinned:\n${BASE_SHA}..${HEAD_SHA}\nCheckout: ${CHECKOUT_PATH}\nRun directory: /private/review/run`,
			"Reviewers:\nspec (Selected with --lens.)\nEffective concurrency: 1",
			"Review complete: 1 final finding.\nComplete reviewer coverage.\nP2 src/value.ts:2 The new export lacks a behavior guard\nReport: /private/review/output/summary/final.json",
		])
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(
			"review-panel",
			["Review complete: 1 final finding.", "Complete reviewer coverage."],
			{ placement: "aboveEditor" },
		)
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it("marks deferred findings and exposes their non-blocking verdict in the existing result notification", () => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		const deferredResult = result(selected)
		deferredResult.findings[0].deferred = true
		deferredResult.summary.body = "Verdict: Only deferred issues found (1 deferred)\nCoverage: complete."
		report.result(deferredResult)

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			"Review complete: 1 final finding.\nComplete reviewer coverage.\nVerdict: Only deferred issues found (1 deferred)\nP2 src/value.ts:2 The new export lacks a behavior guard [deferred]\nReport: /private/review/output/summary/final.json",
			"info",
		)
		expect(ctx.ui.setWidget).toHaveBeenLastCalledWith(
			"review-panel",
			[
				"Review complete: 1 final finding.",
				"Complete reviewer coverage.",
				"Verdict: Only deferred issues found (1 deferred)",
			],
			{ placement: "aboveEditor" },
		)
	})

	it.each([
		{
			name: "summary-only deferrals",
			verdict: "Verdict: Only deferred issues found (1 deferred)",
			outsideScope:
				"Outside stated scope: Legacy exporter — src/legacy.ts:1 — P2 bug, deferred by the PR: Documented non-goal.",
		},
		{
			name: "pre-existing exclusions",
			verdict: "Verdict: No issues introduced by this change (1 pre-existing)",
		},
	])("includes the verdict for $name in the existing ACP result notification", ({ verdict, outsideScope }) => {
		const ctx = commandContext()
		ctx.mode = "rpc"
		const { api } = createExtensionApi()
		const selected = selection({ lenses: ["spec"], concurrency: 1 })
		const report = reporter(ctx, true, api)
		const excludedResult = result(selected)
		excludedResult.findings = []
		excludedResult.summary.body = [verdict, "Coverage: complete.", ...(outsideScope ? [outsideScope] : [])].join("\n")
		report.result(excludedResult)

		const summary = [
			"Review complete: 0 final findings.",
			"Complete reviewer coverage.",
			verdict,
			...(outsideScope ? [outsideScope] : []),
		]
		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
			[...summary, "No findings.", "Report: /private/review/output/summary/final.json"].join("\n"),
			"info",
		)
	})
})
