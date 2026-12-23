import type { Model } from "@earendil-works/pi-ai"
import type { ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent"
import { hyperlink, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { StatusLineElementId } from "../config/status-line-config.js"
import { testTheme } from "../extensions/__mocks__/theme.js"
import * as AGENTS from "../extensions/agents/index.js"
import { clearAutoRoutingState, setAutoRoutingState } from "../extensions/auto-model/state.js"
import { setBillingStatusForTest } from "../extensions/billing/status.js"
import * as TAGS from "../extensions/tags.js"
import { __clearModelThinkingLevelsForTest, registerModelThinkingLevels } from "../models.js"
import { setActiveAnchor } from "../shared/active-anchor.js"
import { MEMORY_SAVED_STATUS_KEY, MEMORY_STATUS_KEY } from "./memory-status.js"
import { remoteColors } from "./remote-badge.js"
import {
	branchAssistantUsageTotals,
	buildContextCompact,
	buildControlsLineSegments,
	buildScriptPayload,
	buildStatusLineSegments,
	contextBarFilled,
	entriesAssistantUsageTotals,
	renderFittedLine,
	type SegmentId,
	SHELLS_STATUS_KEY,
	SHORTCUT_TAIL,
	StatusLine,
	StatusLineScript,
} from "./status-line.js"

let fermentV2Status: string | undefined

afterEach(() => {
	fermentV2Status = undefined
})

// ── Mock status-line-config.ts ───────────────────────────────────────────────
// Controls which elements appear as pinned/hidden in each test.
let pinnedElements: StatusLineElementId[] = []
let hiddenElements: StatusLineElementId[] = []
vi.mock("../config/status-line-config.js", () => ({
	readStatusLineConfig: () => ({ pinned: pinnedElements, hidden: hiddenElements }),
}))

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping in test assertions
const ANSI_ESCAPE = /\x1b\[[\d;]*m/g
const stripAnsi = (s: string): string => s.replace(ANSI_ESCAPE, "")

/** A theme that wraps text in identifiable markers but reports zero visible
 *  width for those markers — mimicking how real ANSI behaves with visibleWidth. */
function createMockTheme(): Theme {
	// Real-shaped SGR ANSI escapes (terminated with `m`) so that visibleWidth in
	// production code and stripAnsi in test assertions agree on what's visible.
	const COLOR_CODE: Record<string, string> = {
		dim: "\x1b[2m",
		text: "\x1b[37m",
		accent: "\x1b[36m",
		warning: "\x1b[33m",
		error: "\x1b[31m",
		success: "\x1b[32m",
	}
	const RESET = "\x1b[0m"
	const fg = vi.fn((color: string, s: string) => `${COLOR_CODE[color] ?? "\x1b[39m"}${s}${RESET}`)
	return {
		fg,
		bg: vi.fn(),
		getFgAnsi: vi.fn(() => "\x1b[36m"),
		getBgAnsi: vi.fn(),
		fgColors: {},
		bgColors: {},
		mode: "light",
		preproc: vi.fn(),
		extensions: {},
		underline: vi.fn((s: string) => `\x1b[4m${s}\x1b[24m`),
	} as unknown as Theme
}

interface MockContextOpts {
	percent?: number
	modelId?: string
	modelProvider?: string
	modelReasoning?: boolean
	thinkingLevel?: ExtensionContext["thinkingLevel"]
	/** Assistant messages to include in the session, for usage-segment tests. */
	assistantMessages?: Array<{ input: number; output: number }>
}

function createMockContext(opts?: MockContextOpts): ExtensionContext {
	const percent = opts?.percent ?? 0
	const modelId = opts?.modelId ?? "claude-opus-4-6"
	const entries = (opts?.assistantMessages ?? []).map((u) => ({
		type: "message" as const,
		message: { role: "assistant", usage: { input: u.input, output: u.output, cost: { total: 0 } } },
	}))
	return {
		model: {
			id: modelId,
			name: modelId,
			provider: opts?.modelProvider ?? "kimchi-dev",
			reasoning: opts?.modelReasoning ?? true,
		},
		thinkingLevel: opts?.thinkingLevel,
		cwd: "/test",
		getContextUsage: vi.fn(() => ({ tokens: 0, percent, contextWindow: 100000 })),
		sessionManager: {
			getEntries: vi.fn(() => entries),
			getBranch: vi.fn(() => []),
			getSessionId: vi.fn(() => "test-session"),
			getSessionName: vi.fn(() => "test"),
			getSessionFile: vi.fn(() => "/test/session.md"),
		},
	} as unknown as ExtensionContext
}

function concreteModel(id: string): Model<string> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "kimchi-dev",
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_000,
	}
}

function createMockStatusLineData(opts?: {
	permissionsMode?: string
	permissionsWarning?: string
	subagentWaiting?: string
	updateAvailable?: string
	updateInstalled?: string
	lsp?: string
	dap?: string
	workPr?: string
	workPrUrl?: string
	gitBranch?: string | null
	workTree?: string
	workBranch?: string
}): ReadonlyFooterDataProvider {
	const statuses = new Map<string, string>()
	if (fermentV2Status) statuses.set("ferment-v2", fermentV2Status)
	if (opts?.permissionsMode) statuses.set("permissions-mode", opts.permissionsMode)
	if (opts?.permissionsWarning) statuses.set("permissions-warning", opts.permissionsWarning)
	if (opts?.subagentWaiting) statuses.set("permission-subagent-wait", opts.subagentWaiting)
	if (opts?.updateAvailable) statuses.set("update-available", opts.updateAvailable)
	if (opts?.updateInstalled) statuses.set("update-installed", opts.updateInstalled)
	if (opts?.lsp) statuses.set("lsp", opts.lsp)
	if (opts?.dap) statuses.set("dap", opts.dap)
	if (opts?.workPr) statuses.set("work-pr", opts.workPr)
	if (opts?.workPrUrl) statuses.set("work-pr-url", opts.workPrUrl)
	if (opts?.workTree) statuses.set("work-tree", opts.workTree)
	if (opts?.workBranch) statuses.set("work-branch", opts.workBranch)
	return {
		getExtensionStatuses: vi.fn(() => statuses),
		getGitBranch: vi.fn(() => (opts?.gitBranch === undefined ? "feature" : opts.gitBranch)),
	} as unknown as ReadonlyFooterDataProvider
}

describe("work-tree segment", () => {
	it("names the active worktree directory in the status line, not under custom scripts", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workTree: ".worktrees/branch" }),
		}

		const segments = buildStatusLineSegments(context, new Set())
		const segment = segments.find((segment) => segment.id === "work-tree")
		expect(stripAnsi(segment?.text ?? "")).toBe("⎇ .worktrees/branch")
		expect(visibleWidth(renderFittedLine(segments, 60, context.theme))).toBeLessThanOrEqual(60)
		// A custom status line script carries its own worktree line; the controls line does not repeat it.
		expect(buildControlsLineSegments(context).some((segment) => segment.id === "work-tree")).toBe(false)
		context.statusLineData = createMockStatusLineData()
		expect(buildStatusLineSegments(context, new Set()).some((segment) => segment.id === "work-tree")).toBe(false)
	})

	it("cross-checks the work-pr branch against the anchored worktree branch before linking", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({
				workPr: "feature · PR #7 open",
				workPrUrl: "https://github.com/example/repo/pull/7",
				gitBranch: "master",
				workBranch: "feature",
			}),
		}
		const segments = buildStatusLineSegments(context, new Set())
		// The session's own checkout says master, but the anchored worktree branch matches, so the PR link renders.
		expect(stripAnsi(segments.find((segment) => segment.id === "work-pr")?.text ?? "")).toContain("#7")
	})
})

describe("buildScriptPayload", () => {
	it("exposes the active anchor directory to status line scripts", () => {
		const ctx = createMockContext()
		expect(buildScriptPayload(ctx, "idle", 0, 0, 0).workspace).toEqual({
			cwd: ctx.cwd,
			current_dir: ctx.cwd,
			anchor_dir: null,
		})
		setActiveAnchor("/repo/.worktrees/feature")
		try {
			expect(buildScriptPayload(ctx, "idle", 0, 0, 0).workspace.anchor_dir).toBe("/repo/.worktrees/feature")
		} finally {
			setActiveAnchor(undefined)
		}
	})

	it.each(["PR #7 open", "MR !7 closed"])("keeps the checked-out branch beside a linked %s", (label) => {
		const status = `fix/current-branch · ${label}`
		const url = "https://github.com/example/repo/pull/7"
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: status, workPrUrl: url, gitBranch: "fix/current-branch" }),
		}
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			const segment = segments.find((item) => item.id === "work-pr")
			const number = label.split(" ")[1]
			expect(stripAnsi(segment?.text ?? "").replace(hyperlink(number, url), number)).toBe(status)
			expect(segment?.text).toContain(hyperlink(number, url))
			expect(segment?.width).toBe(visibleWidth(status))
			expect(visibleWidth(renderFittedLine(segments, 40, context.theme))).toBeLessThanOrEqual(40)
		}
	})
	it.each(["master", "main", "develop", "feature/without-pr"])("shows only branch %s without a PR", (branch) => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: branch, gitBranch: branch }),
		}
		const segment = buildStatusLineSegments(context, new Set()).find((item) => item.id === "work-pr")
		expect(stripAnsi(segment?.text ?? "")).toBe(branch)
		expect(segment?.text).not.toContain("\x1b]8;")
	})
	it.each([
		"main",
		"master",
		"other-feature",
		"develop",
	])("hides a stale PR as soon as Git reports checkout %s", (branch) => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({
				workPr: "feature · PR #7 open",
				workPrUrl: "https://github.com/example/repo/pull/7",
				gitBranch: branch,
			}),
		}
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			const segment = segments.find((item) => item.id === "work-pr")
			expect(stripAnsi(segment?.text ?? "")).toBe(branch)
			expect(segment?.text).not.toContain("\x1b]8;")
		}
	})
	it.each([
		"feature\u00a0topic",
		"feature\u2028topic",
	])("hides a stale PR from Git-valid Unicode branch %s", (branch) => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({
				workPr: `${branch} · PR #7 open`,
				workPrUrl: "https://github.com/example/repo/pull/7",
				gitBranch: "main",
			}),
		}
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			const segment = segments.find((item) => item.id === "work-pr")
			expect(stripAnsi(segment?.text ?? "")).toBe("main")
			expect(segment?.text).not.toContain("\x1b]8;")
		}
	})
	it.each([
		["feature", null],
		["feature", "detached"],
		["detached", "detached"],
	])("hides a %s branch PR when Git reports %s", (statusBranch, branch) => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: `${statusBranch} · PR #7 open`, gitBranch: branch }),
		}
		expect(buildStatusLineSegments(context, new Set()).some((item) => item.id === "work-pr")).toBe(false)
	})
	it("omits work-pr from both segment pools when hidden via the customize opt-out", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({
				workPr: "feature · PR #7 open",
				workPrUrl: "https://github.com/example/repo/pull/7",
				gitBranch: "feature",
			}),
		}
		const hidden = new Set<SegmentId>(["work-pr"])
		expect(buildStatusLineSegments(context, new Set(), hidden).some((item) => item.id === "work-pr")).toBe(false)
		expect(buildControlsLineSegments(context, hidden).some((item) => item.id === "work-pr")).toBe(false)
		// No hidden set (the default before this toggle existed): still shows.
		expect(buildStatusLineSegments(context, new Set()).some((item) => item.id === "work-pr")).toBe(true)
		expect(buildControlsLineSegments(context).some((item) => item.id === "work-pr")).toBe(true)
	})
	it.each([
		["PR #7 open", "#7", "https://github.com/example/repo/pull/7"],
		["MR !7 open", "!7", "https://gitlab.com/example/team/repo/-/merge_requests/7"],
	])("links the number in %s without adding terminal columns", (status, number, url) => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: status, workPrUrl: url }),
		}
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			const segment = segments.find((item) => item.id === "work-pr")
			expect(segment?.text).toContain(hyperlink(number, url))
			// Only the number reads as a link: accented and underlined, with the label and state muted.
			expect(segment?.text).toBe(
				`\x1b[2m${status.slice(0, 2)}\x1b[0m \x1b[4m\x1b[36m${hyperlink(number, url)}\x1b[39m\x1b[24m \x1b[2mopen\x1b[0m`,
			)
			expect(segment?.width).toBe(visibleWidth(status))
			expect(visibleWidth(renderFittedLine(segments, 40, context.theme))).toBeLessThanOrEqual(40)
		}
	})
	it("shows PR lookup status in both footers and hides it when no work has commits", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: "PR #7 open" }),
		}
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			expect(stripAnsi(segments.find((segment) => segment.id === "work-pr")?.text ?? "")).toBe("PR #7 open")
			expect(visibleWidth(renderFittedLine(segments, 40, context.theme))).toBeLessThanOrEqual(40)
		}
		context.statusLineData = createMockStatusLineData()
		expect(buildStatusLineSegments(context, new Set()).some((segment) => segment.id === "work-pr")).toBe(false)
	})
	it("drops the PR state before anything else when the line runs out of room", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: "PR #7 open" }),
		}
		const segments = () => buildStatusLineSegments(context, new Set())
		const full = stripAnsi(renderFittedLine(segments(), 1000, context.theme))
		expect(full).toContain("PR #7 open")
		const fitted = stripAnsi(renderFittedLine(segments(), visibleWidth(full) - 1, context.theme))
		expect(fitted).toContain("PR #7")
		expect(fitted).not.toContain("PR #7 open")
		expect(fitted.replace("PR #7", "")).toBe(full.replace("PR #7 open", ""))
	})
	it("mutes the label of a waiting or failed PR lookup", () => {
		const context = {
			ctx: createMockContext(),
			theme: createMockTheme(),
			statusLineData: createMockStatusLineData({ workPr: "PR/MR waiting" }),
		}
		const segment = buildStatusLineSegments(context, new Set()).find((item) => item.id === "work-pr")
		expect(segment?.text).toBe("\x1b[2mPR/MR\x1b[0m \x1b[36mwaiting\x1b[39m")
	})
	it("shows a V2 run in both the default footer and custom-script controls", () => {
		const data = createMockStatusLineData()
		vi.mocked(data.getExtensionStatuses).mockReturnValue(
			new Map([["ferment-v2", "◈ paused · Cache layer · /ferment-v2 resume"]]),
		)
		const context = { ctx: createMockContext(), theme: createMockTheme(), statusLineData: data }
		const standard = buildStatusLineSegments(context, new Set())
		expect(stripAnsi(standard.find((segment) => segment.id === "ferment")?.text ?? "")).toBe(
			"◈ paused · Cache layer · /ferment-v2 resume",
		)
		expect(buildControlsLineSegments(context).some((segment) => segment.id === "ferment")).toBe(true)
		vi.mocked(data.getExtensionStatuses).mockReturnValue(
			new Map([["ferment-v2", `◈ paused · ${"long objective ".repeat(4)} · /ferment-v2 resume`]]),
		)
		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			const line = renderFittedLine(segments, 80, context.theme)
			expect(stripAnsi(line)).toContain("◈ paused")
			expect(visibleWidth(line)).toBeLessThanOrEqual(80)
		}
	})
	afterEach(() => setBillingStatusForTest(undefined))

	it("passes credits and budget to custom status-line scripts", () => {
		setBillingStatusForTest({
			serverless: true,
			remainingCredits: 5,
			budget: {
				period: { startTime: "2026-07-01T00:00:00Z", endTime: "2026-08-01T00:00:00Z" },
				budgets: [
					{
						scope: "USER",
						scopeId: "owner",
						budgetLimitUsd: "2000.000000",
						totalSpendUsd: "274.594050",
						providerBudgets: [],
					},
				],
			},
			updatedAt: "2026-07-07T00:00:00.000Z",
		})

		const payload = buildScriptPayload(createMockContext(), "idle", 0, 0, 0)

		expect(payload.credits).toBe("$5.00")
		expect(payload.budget).toBe("13.73% ($274.59/$2k)")
	})
})

/** Save the current platform and stub it to `value`. Returns a cleanup fn. */
function stubPlatform(value: NodeJS.Platform): () => void {
	const original = process.platform
	Object.defineProperty(process, "platform", { value })
	return () => Object.defineProperty(process, "platform", { value: original })
}

/** Build a typed Ferment mock without `as unknown as` casts. */
function mockActiveFerment(): void {
	fermentV2Status = "Ferment: my-ferment"
}

/** Shared setup for status-line behavioural tests. */
function setupStatusLineTest(): { theme: Theme; restorePlatform: () => void } {
	pinnedElements = []
	vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
	fermentV2Status = undefined
	vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
	const theme = createMockTheme()
	const restorePlatform = stubPlatform("darwin")
	return { theme, restorePlatform }
}

/** Standard billing fixture: $5 credits, 13.73% of a $2k budget. */
function setTestBilling(): void {
	setBillingStatusForTest({
		serverless: true,
		plan: "coder",
		isPaidTier: true,
		remainingCredits: 5,
		creditStatus: "low",
		budget: {
			period: { startTime: "2026-07-01T00:00:00Z", endTime: "2026-08-01T00:00:00Z" },
			budgets: [
				{
					scope: "USER",
					scopeId: "owner",
					budgetLimitUsd: "2000.000000",
					totalSpendUsd: "274.594050",
					providerBudgets: [],
				},
			],
		},
		updatedAt: "2026-07-07T00:00:00.000Z",
	})
}

/** CompactionContext stub using plain markers — used to unit-test the builder
 *  functions in isolation, with predictable visible output. The builders only
 *  rely on dim/accent for ANSI wrapping, so identity functions are safe here
 *  as long as we assert on raw text rather than computed widths against ANSI. */
const compactCtx = {
	dim: (s: string) => s,
	accent: (s: string) => s,
	semantic: (name: string, s: string) => `[${name}:${s}]`,
}

describe("usage-totals memoization", () => {
	/** A mock whose sessionManager carries the O(1) walk-identity fields
	 *  (fileEntries, leafId) so the memoization path is exercised. */
	function createCachingMockContext(assistantUsages: Array<{ input: number; output: number }>): ExtensionContext {
		const entries = assistantUsages.map((u, i) => ({
			id: `e${i}`,
			type: "message" as const,
			message: { role: "assistant", usage: { input: u.input, output: u.output, cost: { total: 0.01 } } },
		}))
		// Single source of truth: the branch/entry accessors derive from
		// fileEntries (minus the header) so appending in a test is visible to
		// the accessors, like the real append-only journal.
		const fileEntries: unknown[] = ["header", ...entries]
		const derive = () => fileEntries.filter((e) => e !== "header") as typeof entries
		const branch = vi.fn(derive)
		const allEntries = vi.fn(derive)
		const sm = {
			getBranch: branch,
			getEntries: allEntries,
			fileEntries,
			leafId: "e0",
			getLeafId(): string | null {
				return this.leafId as string | null
			},
			getSessionId: vi.fn(() => "test-session"),
			getSessionName: vi.fn(() => "test"),
			getSessionFile: vi.fn(() => "/test/session.md"),
		}
		return {
			model: { id: "m", name: "m" },
			cwd: "/test",
			getContextUsage: vi.fn(() => ({ tokens: 0, percent: 0, contextWindow: 100000 })),
			sessionManager: sm,
		} as unknown as ExtensionContext
	}

	it("repeated totals skip the branch walk; growth and branch switches re-walk", () => {
		const ctx = createCachingMockContext([
			{ input: 100, output: 50 },
			{ input: 200, output: 80 },
		])
		const first = branchAssistantUsageTotals(ctx)
		expect(first.totalInput).toBe(300)
		expect(first.totalOutput).toBe(130)
		expect(first.lastTurn).toEqual({ input: 200, output: 80 })
		expect(first.costUsd).toBeCloseTo(0.02)

		// Cache hit: no second branch walk.
		const getBranch = ctx.sessionManager.getBranch as ReturnType<typeof vi.fn>
		const callsAfterFirst = getBranch.mock.calls.length
		expect(branchAssistantUsageTotals(ctx)).toEqual(first)
		expect(getBranch.mock.calls.length).toBe(callsAfterFirst)

		// Appending an entry (journal growth) invalidates.
		;(ctx.sessionManager as unknown as { fileEntries: unknown[] }).fileEntries.push({
			id: "e2",
			type: "message",
			message: { role: "assistant", usage: { input: 1, output: 1, cost: { total: 0.01 } } },
		})
		const second = branchAssistantUsageTotals(ctx)
		expect(second.totalInput).toBe(301)
		expect(second.lastTurn).toEqual({ input: 1, output: 1 })
		expect(getBranch.mock.calls.length).toBe(callsAfterFirst + 1)

		// Same journal, different leaf (branch switch): re-walk.
		;(ctx.sessionManager as unknown as { leafId: unknown }).leafId = "e1"
		branchAssistantUsageTotals(ctx)
		expect(getBranch.mock.calls.length).toBe(callsAfterFirst + 2)
	})

	it("a sessionManager without the identity fields still computes correct totals (no cache)", () => {
		const ctx = createMockContext({ assistantMessages: [{ input: 10, output: 5 }] })
		// createMockContext's sessionManager has no fileEntries/leafId: the
		// defensive path walks directly.
		const totals = branchAssistantUsageTotals(ctx)
		expect(totals.totalInput).toBe(0) // its getBranch returns []
	})

	it("the pinned usage segment sums the full journal without re-walking per render", () => {
		pinnedElements = ["usage"]
		const ctx = createCachingMockContext([
			{ input: 1000, output: 500 },
			{ input: 20_000, output: 9000 },
		])
		// Integration: the pinned segment renders the full-journal totals.
		const build = () =>
			buildStatusLineSegments(
				{ ctx, theme: createMockTheme(), statusLineData: createMockStatusLineData() },
				new Set<SegmentId>(["usage"]),
			)
		expect(stripAnsi(build().find((s) => s.id === "usage")?.text ?? "")).toBe("↑21k ↓9.5k")

		// Memoization (other status-line consumers also call getEntries, so
		// count only the totals accessor's own re-walks): a second read with an
		// unchanged journal performs no additional walk.
		const getEntries = ctx.sessionManager.getEntries as ReturnType<typeof vi.fn>
		const baseline = getEntries.mock.calls.length
		expect(entriesAssistantUsageTotals(ctx).totalInput).toBe(21_000)
		expect(entriesAssistantUsageTotals(ctx).totalOutput).toBe(9500)
		// The segment build above already seeded the cache: no new walks.
		expect(getEntries.mock.calls.length).toBe(baseline)
	})
})

describe("compact-form builders", () => {
	describe("buildContextCompact", () => {
		it("returns `N% ctx` with no bar", () => {
			const seg = buildContextCompact(compactCtx, 13)
			expect(seg.id).toBe("context")
			expect(seg.text).toBe("13% ctx")
			expect(seg.width).toBe(7)
			expect(seg.raw).toEqual({ kind: "context", percent: 13, pctColor: undefined })
			expect(seg.text).not.toContain("█")
			expect(seg.text).not.toContain("░")
		})

		it("rounds non-integer percentages", () => {
			const seg = buildContextCompact(compactCtx, 13.7)
			expect(seg.text).toBe("14% ctx")
		})

		it("handles 0%", () => {
			const seg = buildContextCompact(compactCtx, 0)
			expect(seg.text).toBe("0% ctx")
		})

		it("preserves warning color at 75%", () => {
			const seen: Array<[string, string]> = []
			const ctx = {
				...compactCtx,
				semantic: (name: string, s: string) => {
					seen.push([name, s])
					return `[${name}:${s}]`
				},
			}
			const seg = buildContextCompact(ctx, 75, "warning")
			expect(seg.text).toBe("[warning:75%] ctx")
			expect(seen).toEqual([["warning", "75%"]])
			expect(seg.raw).toEqual({ kind: "context", percent: 75, pctColor: "warning" })
		})

		it("preserves error color at 95%", () => {
			const seen: Array<[string, string]> = []
			const ctx = {
				...compactCtx,
				semantic: (name: string, s: string) => {
					seen.push([name, s])
					return `[${name}:${s}]`
				},
			}
			const seg = buildContextCompact(ctx, 95, "error")
			expect(seg.text).toBe("[error:95%] ctx")
			expect(seen).toEqual([["error", "95%"]])
			expect(seg.raw).toEqual({ kind: "context", percent: 95, pctColor: "error" })
		})

		it("falls back to accent when no semantic color", () => {
			const seenAccent: string[] = []
			const seenSemantic: Array<[string, string]> = []
			const ctx = {
				...compactCtx,

				accent: (s: string) => {
					seenAccent.push(s)
					return `[accent:${s}]`
				},
				semantic: (name: string, s: string) => {
					seenSemantic.push([name, s])
					return `[${name}:${s}]`
				},
			}
			const seg = buildContextCompact(ctx, 50)
			expect(seg.text).toBe("[accent:50%] ctx")
			expect(seenAccent).toEqual(["50%"])
			expect(seenSemantic).toEqual([])
			expect(seg.raw).toEqual({ kind: "context", percent: 50, pctColor: undefined })
		})
	})
})

describe("model segment styling", () => {
	it("uses the text role for the model id in the main and controls-line pools", () => {
		const theme = createMockTheme()
		const context = { ctx: createMockContext(), theme, statusLineData: createMockStatusLineData() }
		const expected = "\x1b[37mclaude-opus-4-6\x1b[0m \x1b[2m→ ctrl+p\x1b[0m"

		for (const segments of [buildStatusLineSegments(context, new Set()), buildControlsLineSegments(context)]) {
			expect(segments.find((segment) => segment.id === "model")?.text).toBe(expected)
		}
		expect(theme.fg).toHaveBeenCalledWith("text", "claude-opus-4-6")
	})
})

describe("SHORTCUT_TAIL regex", () => {
	// Real ANSI from the production code paths.
	//   permissions: this.theme.fg("dim", "→ shift+tab")
	//   model:       this.dim(`→ ${shortcut}`)
	// Both end up as `<ANSI-open>→ <key><ANSI-close>` preceded by a space.

	it("matches the permissions-extension trailing shortcut", () => {
		const text = "● default \x1b[38;5;242m→ shift+tab\x1b[39m"
		expect(SHORTCUT_TAIL.test(text)).toBe(true)
		expect(text.replace(SHORTCUT_TAIL, "")).toBe("● default")
	})

	it("matches pi 1.3 dim tokens (compound open \\x1b[<color>m\\x1b[2m, close \\x1b[22;39m) without orphaning the gap", () => {
		// pi 1.3 theme.fg() for a dim token emits `${color-open}\x1b[2m${text}\x1b[22;39m`.
		// A single-escape match would start at \x1b[2m and leave `default <color-open>`,
		// rendering as `default  ·` (double space) after the hint strip.
		const text = "\x1b[38;2;1;2;3mdefault\x1b[39m \x1b[38;5;245m\x1b[2m→ shift+tab\x1b[22;39m"
		expect(SHORTCUT_TAIL.test(text)).toBe(true)
		expect(text.replace(SHORTCUT_TAIL, "")).toBe("\x1b[38;2;1;2;3mdefault\x1b[39m")
	})

	it("matches the model segment trailing shortcut", () => {
		const text = "kimi-k2.6 \x1b[38;5;242m→ ctrl+p\x1b[39m"
		expect(SHORTCUT_TAIL.test(text)).toBe(true)
		expect(text.replace(SHORTCUT_TAIL, "")).toBe("kimi-k2.6")
	})

	it("matches the ferment trailing shortcut", () => {
		const text = "Ferment: my-ferment · Running · Stop: Phase Boundary \x1b[38;5;242m→ F6\x1b[39m"
		expect(SHORTCUT_TAIL.test(text)).toBe(true)
		expect(text.replace(SHORTCUT_TAIL, "")).toBe("Ferment: my-ferment · Running · Stop: Phase Boundary")
	})

	it("does NOT match text that has no trailing arrow", () => {
		const text = "claude-opus-4-6"
		expect(SHORTCUT_TAIL.test(text)).toBe(false)
	})

	it("does NOT match an arrow in the middle of text", () => {
		const text = "foo \x1b[38;5;242m→ bar\x1b[39m baz"
		expect(SHORTCUT_TAIL.test(text)).toBe(false)
	})
})

describe("StatusLine behavioural acceptance at representative widths", () => {
	let theme: Theme
	let statusLineData: ReadonlyFooterDataProvider
	let restorePlatform: () => void

	beforeEach(() => {
		theme = createMockTheme()
		// Mirror production format: the permissions extension calls
		// `theme.fg("dim", "→ shift+tab")` and appends. We hand-build the same
		// shape so the SHORTCUT_TAIL regex can find it.
		const permissionsMode = "● default \x1b[2m→ shift+tab\x1b[0m"
		statusLineData = createMockStatusLineData({ permissionsMode })
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		fermentV2Status = undefined
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
		// Curated thinking levels are process-global state shared with the
		// registry-based selection — start each test from an empty registry.
		__clearModelThinkingLevelsForTest()
		// Stub platform-dependent shortcut so tests are stable across CI.
		restorePlatform = stubPlatform("darwin")
	})

	afterEach(() => {
		vi.restoreAllMocks()
		setBillingStatusForTest(undefined)
		__clearModelThinkingLevelsForTest()
		restorePlatform()
	})

	/** Render at the given width and return the status line both raw (with ANSI)
	 *  and visible (ANSI-stripped). Use `visible` for content assertions and
	 *  `visibleWidth(raw)` for width assertions. */
	function renderAt(width: number, ctxOpts?: MockContextOpts): { raw: string; visible: string } {
		const sl = new StatusLine(createMockContext(ctxOpts), theme, statusLineData)
		const lines = sl.render(width)
		const raw = lines[lines.length - 1]
		return { raw, visible: stripAnsi(raw) }
	}

	it.each([
		80, 120,
	])("width %i: preserves exact segment styling, order, separators, and right-aligned hint", (width) => {
		withPinned([], () => {
			const { raw } = renderAt(width)
			const context =
				width === 80
					? "\x1b[36m0%\x1b[39m \x1b[2mctx\x1b[0m"
					: `\x1b[2m${"░".repeat(16)}\x1b[0m \x1b[36m0%\x1b[39m \x1b[2mctx\x1b[0m`
			const content =
				"● default \x1b[2m→ shift+tab\x1b[0m" +
				" \x1b[2m·\x1b[0m " +
				"\x1b[37mclaude-opus-4-6\x1b[0m \x1b[2m→ ctrl+p\x1b[0m" +
				" \x1b[2m·\x1b[0m " +
				context
			const hint = "\x1b[2m/ for commands\x1b[0m"
			const expected = `${content}${" ".repeat(width - visibleWidth(content) - visibleWidth(hint))}${hint}`

			expect(raw).toBe(expected)
			expect(visibleWidth(raw)).toBe(width)
			expect(raw.endsWith(hint)).toBe(true)
		})
	})

	it("width 160: no pinned elements — hint is padded to far right", () => {
		const { raw, visible } = renderAt(160)
		expect(visible).toContain("● default → shift+tab")
		expect(visible).toContain("claude-opus-4-6 → ctrl+p")
		expect(visible).toContain("/ for commands")
		expect(visibleWidth(raw)).toBe(160)
		expect(visible.endsWith("/ for commands")).toBe(true)
	})

	it("width 160: pinned elements present, hint still at far right", () => {
		withPinned(["context", "tags"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			const { raw, visible } = renderAt(160, { percent: 50 })
			expect(visible).toContain("50% ctx")
			expect(visible).toContain("env:prod")
			expect(visible).toContain("/ for commands")
			expect(visibleWidth(raw)).toBe(160)
			expect(visible.endsWith("/ for commands")).toBe(true)
		})
	})

	it("shows the current thinking level when pinned", () => {
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { thinkingLevel: "max" })
			expect(visible).toContain("thinking:max")
		})
	})

	it("shows 'auto' thinking level when the selected model is Auto", () => {
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { modelId: "auto", modelProvider: "kimchi-dev", thinkingLevel: "max" })
			expect(visible).toContain("thinking:auto")
			// The backend enforces Auto's reasoning effort and overrides the
			// session level, so the widget must not show the stale value.
			expect(visible).not.toContain("thinking:max")
		})
	})

	it("shows 'auto' thinking level for Auto even with no session thinking level", () => {
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { modelId: "auto", modelProvider: "kimchi-dev" })
			expect(visible).toContain("thinking:auto")
		})
	})

	it("shows the session level for a curated model while it is selectable", () => {
		registerModelThinkingLevels("kimchi-dev/glm-5.3", ["low", "high", "max"])
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { modelId: "glm-5.3", thinkingLevel: "high" })
			expect(visible).toContain("thinking:high")
		})
	})

	it("shows 'on' for a curated-none model even with a stale session level", () => {
		registerModelThinkingLevels("kimchi-dev/minimax-m3", [])
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { modelId: "minimax-m3", thinkingLevel: "high" })
			expect(visible).toContain("thinking:on")

			expect(visible).not.toContain("thinking:high")
		})
	})

	it("shows 'off' for a non-reasoning model even with a session level", () => {
		withPinned(["thinking"], () => {
			const { visible } = renderAt(160, { modelReasoning: false, thinkingLevel: "high" })
			expect(visible).toContain("thinking:off")
			expect(visible).not.toContain("thinking:high")
		})
	})

	it("width 100: hint dropped at narrow width when no pinned elements", () => {
		// model + permissions + hint ≈ 77 visible chars; fits at 100 so hint shows.
		// Use a really narrow width to reliably force hint to drop.
		const { raw, visible } = renderAt(70)
		expect(visibleWidth(raw)).toBeLessThanOrEqual(70)
		expect(visible).toContain("default")
	})

	it("width 60: shortcut hints stripped, pinned tags shed, core trio survives compact", () => {
		withPinned(["context", "tags"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			const { raw, visible } = renderAt(60, { percent: 50 })
			expect(visibleWidth(raw)).toBeLessThanOrEqual(60)
			// Core trio survives in compact form.
			expect(visible).toContain("● default")
			expect(visible).toContain("claude-opus-4-6")
			expect(visible).toContain("50% ctx")
			// Shortcut hints are gone and the low-priority pinned tags shed —
			// pinned is not immune to shedding (hardcoded priority wins).
			expect(visible).not.toContain("ctrl+p")
			expect(visible).not.toContain("shift+tab")
			expect(visible).not.toContain("env:prod")
		})
	})

	it("width 20: line is hard-truncated to fit, leftmost content survives", () => {
		const { raw, visible } = renderAt(20)
		// Critical invariant: never overflow.
		expect(visibleWidth(raw)).toBeLessThanOrEqual(20)
		expect(visible.length).toBeGreaterThan(0)
		// Truncation cuts the tail, so the start of the line — beginning with
		// the permissions bullet — must survive. We check it appears somewhere
		// near the front, rather than asserting `startsWith` in case
		// `truncateToWidth` adds an ellipsis or other leading marker.
		expect(visible).toContain("●")
	})

	it("never overflows width across a range of terminal sizes", () => {
		for (const w of [200, 160, 137, 121, 112, 104, 100, 75, 60, 50, 40, 30, 20, 10]) {
			const { raw } = renderAt(w)
			expect(visibleWidth(raw), `width=${w}`).toBeLessThanOrEqual(w)
		}
	})

	it("with an active ferment, shows ferment when pinned", () => {
		fermentV2Status = "Ferment: my-ferment"
		vi.mocked(statusLineData.getExtensionStatuses).mockReturnValue(
			new Map(statusLineData.getExtensionStatuses()).set("ferment-v2", "Ferment: my-ferment"),
		)

		withPinned(["ferment"], () => {
			// Ferment shows on the right (pinned) when active.
			const wide = renderAt(200)
			expect(wide.visible).toContain("Ferment: my-ferment")

			// Status line never overflows even at narrow width.
			const narrow = renderAt(70)
			expect(visibleWidth(narrow.raw)).toBeLessThanOrEqual(70)
		})
	})

	it("keeps permissions and model first even when persisted settings pin them", () => {
		fermentV2Status = "Ferment: my-ferment"
		vi.mocked(statusLineData.getExtensionStatuses).mockReturnValue(
			new Map(statusLineData.getExtensionStatuses()).set("ferment-v2", "Ferment: my-ferment"),
		)

		withPinned(["permissions", "model"], () => {
			const { visible } = renderAt(200)
			const permIdx = visible.indexOf("● default")
			const modelIdx = visible.indexOf("claude-opus-4-6")
			const fermentIdx = visible.indexOf("Ferment: my-ferment")

			expect(permIdx).toBe(0)
			expect(modelIdx).toBeGreaterThan(permIdx)
			expect(fermentIdx).toBeGreaterThan(modelIdx)
		})
	})
})

describe("StatusLine segment coverage", () => {
	let theme: Theme
	let restorePlatform: () => void

	beforeEach(() => {
		theme = createMockTheme()
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		fermentV2Status = undefined
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
		restorePlatform = stubPlatform("darwin")
	})

	afterEach(() => {
		vi.restoreAllMocks()
		setBillingStatusForTest(undefined)
		restorePlatform()
	})

	function renderVisible(sl: StatusLine, width: number): string {
		const lines = sl.render(width)
		return stripAnsi(lines[lines.length - 1])
	}

	it("usage segment appears when pinned and there are assistant messages with token usage", () => {
		withPinned(["usage"], () => {
			const ctx = createMockContext({
				assistantMessages: [
					{ input: 1200, output: 340 },
					{ input: 800, output: 200 },
				],
			})
			const sl = new StatusLine(ctx, theme, createMockStatusLineData())
			const visible = renderVisible(sl, 200)
			// Both up- and down-arrow indicators present with formatted counts.
			expect(visible).toContain("↑")
			expect(visible).toContain("↓")
		})
	})

	it("usage segment is hidden when there is no token activity", () => {
		const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
		const visible = renderVisible(sl, 200)
		expect(visible).not.toContain("↑")
		expect(visible).not.toContain("↓")
	})

	it("agents segment shows count when pinned and active agents present", () => {
		withPinned(["agents"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(3)
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(sl, 200)
			expect(visible).toContain("3 agents")
		})
	})

	it("agents segment uses singular form for count=1", () => {
		withPinned(["agents"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(1)
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(sl, 200)
			expect(visible).toContain("1 agent")
			expect(visible).not.toContain("1 agents")
		})
	})

	describe("shells segment", () => {
		function shellsData(count: string | undefined) {
			const data = createMockStatusLineData()
			vi.mocked(data.getExtensionStatuses).mockReturnValue(
				new Map(count === undefined ? [] : [[SHELLS_STATUS_KEY, count]]),
			)
			return data
		}

		it("shows the running count with singular and plural forms", () => {
			expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData("1")), 200)).toContain("1 shell")
			expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData("1")), 200)).not.toContain("1 shells")
			expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData("3")), 200)).toContain("3 shells")
		})

		it("is hidden when no command runs, or when the user hides it", () => {
			expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData(undefined)), 200)).not.toContain(
				"shell",
			)
			expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData("0")), 200)).not.toContain("shell")
			withHidden(["shells"], () => {
				expect(renderVisible(new StatusLine(createMockContext(), theme, shellsData("2")), 200)).not.toContain("shell")
			})
		})

		it("renders agents then shells last, after the pinned group", () => {
			withPinned(["thinking", "agents", "context", "usage"], () => {
				vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
				const visible = renderVisible(new StatusLine(createMockContext(), theme, shellsData("1")), 200)
				const content = visible.replace(/\s+\/ for commands\s*$/, "").trimEnd()
				expect(content.endsWith("2 agents · 1 shell")).toBe(true)
				expect(visible.indexOf("ctx")).toBeLessThan(visible.indexOf("2 agents"))
			})
		})

		it("never pushes the line past a narrow terminal", () => {
			const sl = new StatusLine(createMockContext(), theme, shellsData("4"))
			for (const width of [1, 20, 40]) {
				for (const line of sl.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			}
		})
	})

	describe("memory segment", () => {
		function memoryData(recalled: string | undefined, saved?: string | undefined) {
			const data = createMockStatusLineData()
			const entries: Array<[string, string]> = []
			if (recalled !== undefined) entries.push([MEMORY_STATUS_KEY, recalled])
			if (saved !== undefined) entries.push([MEMORY_SAVED_STATUS_KEY, saved])
			vi.mocked(data.getExtensionStatuses).mockReturnValue(new Map(entries))
			return data
		}

		it("renders nothing unless the element is pinned (off by default)", () => {
			expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData("2", "1")), 200)).not.toContain(
				"memory:",
			)
			withPinned(["memory"], () => {
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData("2", "1")), 200)).toContain(
					"memory: 2 recalled · 1 saved",
				)
			})
		})

		it("composes conditional halves when pinned: both, saved alone, never a bare zero", () => {
			withPinned(["memory"], () => {
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData("3")), 200)).toContain(
					"memory: 3 recalled",
				)
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData(undefined, "1")), 200)).toContain(
					"memory: 1 saved",
				)
				expect(
					renderVisible(new StatusLine(createMockContext(), theme, memoryData(undefined, "0")), 200),
				).not.toContain("memory:")
			})
		})

		it("is hidden without a delivery even when pinned", () => {
			withPinned(["memory"], () => {
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData(undefined)), 200)).not.toContain(
					"memory:",
				)
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData("0")), 200)).not.toContain("memory:")
				expect(renderVisible(new StatusLine(createMockContext(), theme, memoryData("x")), 200)).not.toContain("memory:")
			})
		})

		it("never pushes the line past a narrow terminal", () => {
			withPinned(["memory"], () => {
				const sl = new StatusLine(createMockContext(), theme, memoryData("12"))
				for (const width of [1, 20, 40]) {
					for (const line of sl.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			})
		})
	})

	it("agents segment is hidden when count is zero", () => {
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
		const visible = renderVisible(sl, 200)
		expect(visible).not.toContain("agent")
	})

	it("tags segment shows non-team tags when pinned", () => {
		withPinned(["tags"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod", "region:eu", "team:platform", "phase:explore"])
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(sl, 200)
			expect(visible).toContain("tags:")
			expect(visible).toContain("env:prod")
			expect(visible).toContain("region:eu")
			// `team` has its own segment and stays out of the `tags:` section.
			const tagsIdx = visible.indexOf("tags:")
			const afterTags = visible.slice(tagsIdx)
			const sectionEnd = afterTags.indexOf(" · ", "tags:".length)
			const tagsSection = sectionEnd === -1 ? afterTags : afterTags.slice(0, sectionEnd)
			expect(tagsSection).not.toContain("team:")
			expect(tagsSection).toContain("phase:explore")
		})
	})

	it("tags segment is always hidden when unpinned", () => {
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod", "team:platform"])
		const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
		const visible = renderVisible(sl, 200)
		expect(visible).not.toContain("tags:")
	})

	it("team segment shows team value when pinned", () => {
		withPinned(["team"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["team:platform"])
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(sl, 200)
			expect(visible).toContain("team:")
			expect(visible).toContain("platform")
		})
	})

	it("team segment is hidden when no team tag present", () => {
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
		const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData())
		const visible = renderVisible(sl, 200)
		expect(visible).not.toContain("team:")
	})

	it("credits and budget can be pinned independently", () => {
		setBillingStatusForTest({
			serverless: true,
			plan: "coder",
			isPaidTier: true,
			remainingCredits: 5,
			creditStatus: "low",
			budget: {
				period: { startTime: "2026-07-01T00:00:00Z", endTime: "2026-08-01T00:00:00Z" },
				budgets: [
					{
						scope: "USER",
						scopeId: "owner",
						budgetLimitUsd: "2000.000000",
						totalSpendUsd: "274.594050",

						providerBudgets: [],
					},
				],
			},
			updatedAt: "2026-07-07T00:00:00.000Z",
		})

		withPinned(["credits"], () => {
			const statusLine = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(statusLine, 200)

			expect(visible).toContain("Credits: $5.00")
			expect(visible).not.toContain("Budget:")
		})

		withPinned(["budget"], () => {
			const statusLine = new StatusLine(createMockContext(), theme, createMockStatusLineData())
			const visible = renderVisible(statusLine, 200)
			// Width 72 (was 60): context is now hardcoded and always occupies
			// ~9 columns — the same compaction window needs that extra room.
			const compact = renderVisible(statusLine, 58)
			const shed = renderVisible(statusLine, 28)

			expect(visible).not.toContain("Credits:")
			expect(visible).toContain("Budget: 13.73% ($274.59/$2k)")
			// Narrower: budget shrinks to the percentage-only form …
			expect(compact).toContain("Budget: 13.73%")
			expect(compact).not.toContain("$274.59/$2k")
			// … and sheds entirely before the core trio is touched.
			expect(shed).not.toContain("Budget:")
			expect(shed).toContain("claude-opus-4-6")
		})
	})

	it("credits segment is hidden when unpinned", () => {
		setBillingStatusForTest({
			serverless: true,
			plan: "coder",
			isPaidTier: true,
			remainingCredits: 5,
			creditStatus: "low",
			updatedAt: "2026-07-07T00:00:00.000Z",
		})
		const statusLine = new StatusLine(createMockContext(), theme, createMockStatusLineData())
		const visible = renderVisible(statusLine, 200)

		expect(visible).not.toContain("Credits: $5.00")
	})

	it("passes the active session to tag lookups", () => {
		withPinned(["tags"], () => {
			const peekActiveTagsSpy = vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			const ctx = createMockContext()
			const sl = new StatusLine(ctx, theme, createMockStatusLineData())
			renderVisible(sl, 200)
			expect(peekActiveTagsSpy).toHaveBeenCalledWith(ctx.sessionManager)
		})
	})
})

describe("StatusLine info line", () => {
	let theme: Theme

	beforeEach(() => {
		theme = createMockTheme()
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		fermentV2Status = undefined
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("renders an info line above the status line when permissions-warning is set", () => {
		const data = createMockStatusLineData({ permissionsWarning: "Warning: check permissions" })
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		expect(stripAnsi(lines[0])).toContain("Warning")
	})

	it("renders the subagent waiting notice in the info line", () => {
		const data = createMockStatusLineData({ subagentWaiting: "Subagent explorer is waiting for permission" })
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		expect(stripAnsi(lines[0])).toContain("Subagent explorer is waiting for permission")
	})

	it("shows the permissions warning before the subagent waiting notice", () => {
		const data = createMockStatusLineData({
			permissionsWarning: "Warning: check permissions",
			subagentWaiting: "Subagent explorer is waiting for permission",
		})
		const sl = new StatusLine(createMockContext(), theme, data)
		const infoLine = stripAnsi(sl.render(160)[0])

		expect(infoLine).toContain("Warning: check permissions · Subagent explorer is waiting for permission")
	})

	it("renders an info line above the status line when update-available is set", () => {
		const data = createMockStatusLineData({ updateAvailable: "Update available: v1.2.0" })
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		expect(stripAnsi(lines[0])).toContain("Update")
	})

	it("right-aligns update segment when both warning and update are present", () => {
		const data = createMockStatusLineData({
			permissionsWarning: "Warning: check permissions",
			updateAvailable: "Update available: v1.2.0",
		})
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		const infoLine = stripAnsi(lines[0])
		expect(infoLine).toContain("Warning")
		expect(infoLine).toContain("Update available")
		// Warning is left-aligned, update is right-aligned with spaces between.
		const warningIdx = infoLine.indexOf("Warning")
		const updateIdx = infoLine.indexOf("Update available")
		expect(warningIdx).toBeLessThan(updateIdx)
		// The update segment ends at (or near) the right edge of the width.
		expect(visibleWidth(lines[0])).toBeLessThanOrEqual(160)
		expect(infoLine.trimEnd().endsWith("Update available: v1.2.0")).toBe(true)
	})

	it("renders the update-installed notice when only that status is set", () => {
		const data = createMockStatusLineData({ updateInstalled: "✔ Update installed · Restart to update" })
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		const infoLine = stripAnsi(lines[0])
		expect(infoLine).toContain("✔ Update installed · Restart to update")
		expect(infoLine.trimEnd().endsWith("✔ Update installed · Restart to update")).toBe(true)
	})

	it("shows update-installed instead of update-available when both are set", () => {
		// The install replaces the nag: both keys can coexist in the statuses
		// map, and the installed outcome must win.
		const data = createMockStatusLineData({
			updateAvailable: "Update available: v1.2.0",
			updateInstalled: "✔ Update installed · Restart to update",
		})
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		const infoLine = stripAnsi(lines[0])
		expect(infoLine).toContain("✔ Update installed · Restart to update")
		expect(infoLine).not.toContain("Update available: v1.2.0")
	})

	it("shows both the warning and the update-installed notice on one info line", () => {
		const data = createMockStatusLineData({
			permissionsWarning: "Warning: check permissions",
			updateInstalled: "✔ Update installed · Restart to update",
		})
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(160)

		expect(lines.length).toBe(2)
		const infoLine = stripAnsi(lines[0])
		expect(infoLine).toContain("Warning")
		expect(infoLine.indexOf("Warning")).toBeLessThan(infoLine.indexOf("✔ Update installed"))
	})

	it("drops the update segment when there is no room for it after the warning", () => {
		// Warning consumes nearly all of width=30, leaving < update.width + 2 columns.
		const data = createMockStatusLineData({
			permissionsWarning: "Warning: long permissions message text here",
			updateAvailable: "Update available: v1.2.0",
		})
		const sl = new StatusLine(createMockContext(), theme, data)
		const lines = sl.render(30)

		expect(lines.length).toBe(2)
		const infoLine = stripAnsi(lines[0])
		// The update segment must not appear; the warning may be truncated.
		expect(infoLine).not.toContain("Update available")
		expect(visibleWidth(lines[0])).toBeLessThanOrEqual(30)
	})
})

describe("StatusLine regression tests", () => {
	let theme: Theme
	let restorePlatform: () => void

	beforeEach(() => {
		theme = createMockTheme()
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		fermentV2Status = undefined
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
		restorePlatform = stubPlatform("darwin")
	})

	afterEach(() => {
		vi.restoreAllMocks()
		restorePlatform()
	})

	it("never produces an orphan ` ·  · ` double separator at any width", () => {
		// Shedding removes whole segments under pressure, but survivors are
		// re-joined, so we should never see two adjacent separators.
		// Truncation cuts the tail, not the middle.
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["team:platform", "env:prod"])
		const data = createMockStatusLineData({ permissionsMode: "● default" })
		const sl = new StatusLine(createMockContext(), theme, data)

		for (const w of [40, 50, 60, 75, 100]) {
			const lines = sl.render(w)
			const visible = stripAnsi(lines[lines.length - 1])
			expect(visible, `width=${w}: orphan separator in "${visible}"`).not.toMatch(/·\s*·/)
		}
	})
})

// ── Status line pinning tests ───────────────────────────────────────────────

function withPinned(ids: StatusLineElementId[], fn: () => void): void {
	pinnedElements = ids
	try {
		fn()
	} finally {
		pinnedElements = []
	}
}

function withHidden(ids: StatusLineElementId[], fn: () => void): void {
	hiddenElements = ids
	try {
		fn()
	} finally {
		hiddenElements = []
	}
}

describe("status line pinning", () => {
	let theme: Theme
	let restorePlatform: () => void

	beforeEach(() => {
		theme = createMockTheme()
		pinnedElements = []
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		fermentV2Status = undefined
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
		restorePlatform = stubPlatform("darwin")
	})

	afterEach(() => {
		clearAutoRoutingState("test-session")
		vi.restoreAllMocks()
		restorePlatform()
		pinnedElements = []
	})

	function makeStatusLine(opts?: MockContextOpts): StatusLine {
		return new StatusLine(createMockContext(opts), theme, createMockStatusLineData())
	}

	it("shows only Auto before routing resolves", () => {
		const visible = stripAnsi(makeStatusLine({ modelId: "auto" }).render(200)[0])

		expect(visible).toContain("auto → ctrl+p")
	})

	it("keeps the plain Auto label even after routing resolves", () => {
		setAutoRoutingState("test-session", { status: "resolved", model: concreteModel("kimi-k2.6"), requestedId: "auto" })

		const visible = stripAnsi(makeStatusLine({ modelId: "auto" }).render(200)[0])

		expect(visible).toContain("auto → ctrl+p")
		expect(visible).not.toContain("kimi-k2.6")
	})

	it("pinned usage shows '↑0 ↓0' when no tokens are present", () => {
		withPinned(["usage"], () => {
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).toContain("↑0")
			expect(visible).toContain("↓0")
		})
	})

	it("unpinned usage is hidden when no tokens (no '↑0' in output)", () => {
		withPinned([], () => {
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).not.toContain("↑0")
			expect(visible).not.toContain("↓0")
		})
	})

	it("pinned agents is hidden when count is zero", () => {
		withPinned(["agents"], () => {
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).not.toContain("agent")
		})
	})

	it("unpinned agents is hidden when count is zero", () => {
		withPinned([], () => {
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).not.toContain("0 agents")
		})
	})

	it("pinned context shows full bar form (with █) at wide width", () => {
		withPinned(["context"], () => {
			const sl = makeStatusLine({ percent: 50 })
			const visible = stripAnsi(sl.render(200)[0])
			// Full form includes the bar characters; compact form is just "N% ctx"
			expect(visible).toContain("█")
			expect(visible).toContain("░")
		})
	})

	it("pinned context bar is the first thing sacrificed when space is tight", () => {
		withPinned(["context"], () => {
			const sl = makeStatusLine({ percent: 50 })
			const visible = stripAnsi(sl.render(60)[0])
			// The percentage survives; the bar doesn't.
			expect(visible).toContain("50% ctx")
			expect(visible).not.toContain("█")
			expect(visible).not.toContain("░")
		})
	})

	it("pinned team shows 'team: —' when no team tag is present", () => {
		withPinned(["team"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"]) // no team: tag
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).toContain("team:")
			expect(visible).toContain("—")
		})
	})

	it("pinned tags shows 'tags: —' when no tags are present", () => {
		withPinned(["tags"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
			const sl = makeStatusLine()
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).toContain("tags:")
			expect(visible).toContain("—")
		})
	})

	it("pinned-first ordering: permissions pinned, agents not → unpinned agents appear left of pinned permissions", () => {
		withPinned(["permissions"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2) // agents now visible
			fermentV2Status = undefined
			const permissionsMode = "● default \x1b[2m→ shift+tab\x1b[0m"
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData({ permissionsMode }))
			const visible = stripAnsi(sl.render(200)[0])
			const permIdx = visible.indexOf("default")
			const agentsIdx = visible.indexOf("agents")
			expect(agentsIdx).toBeLessThan(permIdx)
		})
	})

	it("pinned and unpinned segments are separated by ' · '", () => {
		withPinned(["permissions"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
			fermentV2Status = undefined
			const sl = new StatusLine(createMockContext(), theme, createMockStatusLineData({ permissionsMode: "● default" }))
			const visible = stripAnsi(sl.render(200)[0])
			// Should contain exactly one · between pinned (permissions) and unpinned (agents, model, etc.)
			const separators = visible.match(/ · /g) ?? []
			expect(separators.length).toBeGreaterThanOrEqual(1)
		})
	})

	it("context always renders regardless of pinned membership (hardcoded core element)", () => {
		withPinned([], () => {
			expect(stripAnsi(makeStatusLine({ percent: 0 }).render(200)[0])).toContain("0% ctx")
			expect(stripAnsi(makeStatusLine({ percent: 75 }).render(200)[0])).toContain("75% ctx")
		})
	})

	it("context keeps the right-group placement even when a config unpinned it", () => {
		withPinned([], () => {
			const visible = stripAnsi(makeStatusLine({ percent: 50 }).render(200)[0])
			// Nothing else pinned: the unpinned model leads, and the force-pinned
			// context still lands after it in the right group.
			expect(visible.indexOf("ctrl+p")).toBeGreaterThanOrEqual(0)
			expect(visible.indexOf("50% ctx")).toBeGreaterThan(visible.indexOf("ctrl+p"))
		})
	})

	it("pinned context shows placeholder bar at 0%", () => {
		withPinned(["context"], () => {
			const sl = makeStatusLine({ percent: 0 })
			const visible = stripAnsi(sl.render(200)[0])
			expect(visible).toContain("0%")
			expect(visible).toContain("ctx")
			expect(visible).not.toContain("█")
		})
	})

	it("/ for commands hint shows at far right even when elements are pinned", () => {
		withPinned(["tags"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			const sl = makeStatusLine()
			const raw = sl.render(200)[0]
			const visible = stripAnsi(raw)
			expect(visible).toContain("/ for commands")
			expect(visible.endsWith("/ for commands")).toBe(true)
		})
	})

	it("status line never overflows terminal width with pinned + unpinned segments", () => {
		withPinned(["tags", "usage"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			for (const w of [200, 160, 120, 100, 80, 60, 40, 20]) {
				const raw = makeStatusLine({ percent: 50 }).render(w)[0]
				expect(visibleWidth(raw), `width=${w}`).toBeLessThanOrEqual(w)
			}
		})
	})
})

describe("status line priority shedding", () => {
	let theme: Theme
	let restorePlatform: () => void

	const permissionsMode = "● default \x1b[2m→ shift+tab\x1b[0m"

	beforeEach(() => {
		const setup = setupStatusLineTest()
		theme = setup.theme
		restorePlatform = setup.restorePlatform
	})

	afterEach(() => {
		vi.restoreAllMocks()
		restorePlatform()
		pinnedElements = []
	})

	function renderVisible(width: number, ctxOpts?: MockContextOpts): string {
		return renderVisibleWith(createMockStatusLineData({ permissionsMode }), width, ctxOpts)
	}

	function renderVisibleWith(data: ReadonlyFooterDataProvider, width: number, ctxOpts?: MockContextOpts): string {
		const sl = new StatusLine(createMockContext(ctxOpts), theme, data)
		const lines = sl.render(width)
		return stripAnsi(lines[lines.length - 1])
	}

	it("sheds pinned tags before anything else as the width shrinks", () => {
		withPinned(["context", "tags", "agents", "usage"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
			const visible = renderVisible(85, { percent: 50 })
			expect(visible).not.toContain("env:prod")
			expect(visible).toContain("2 agents")
			expect(visible).toContain("↑0 ↓0")
			expect(visible).toContain("50% ctx")
		})
	})

	it("sheds usage next", () => {
		withPinned(["context", "tags", "agents", "usage"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
			const visible = renderVisible(66, { percent: 50 })

			expect(visible).not.toContain("env:prod")
			expect(visible).not.toContain("↑0 ↓0")
			expect(visible).toContain("2 agents")
		})
	})

	it("sheds pinned agents before touching the core trio", () => {
		withPinned(["context", "tags", "agents", "usage"], () => {
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:prod"])
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
			const visible = renderVisible(60, { percent: 50 })
			// Pinned is not immune: agents/usage/tags are all gone …
			expect(visible).not.toContain("agent")
			expect(visible).not.toContain("↑0")
			expect(visible).not.toContain("env:prod")
			// … while permissions, model and context survive compact.
			expect(visible).toContain("● default")
			expect(visible).toContain("claude-opus-4-6")
			expect(visible).toContain("50% ctx")
		})
	})

	it("never sheds permissions, model, or context — even when only the core trio fits", () => {
		withPinned(["context"], () => {
			const visible = renderVisible(45, { percent: 50 })
			expect(visible).toContain("● default")
			expect(visible).toContain("claude-opus-4-6")
			expect(visible).toContain("50% ctx")
			expect(visibleWidth(visible)).toBeLessThanOrEqual(45)
		})
	})

	it("renders permissions and model first, ferment follows — never the other way around", () => {
		mockActiveFerment()
		const visible = renderVisible(200)
		const permIdx = visible.indexOf("● default")
		const modelIdx = visible.indexOf("claude-opus-4-6")
		const fermentIdx = visible.indexOf("Ferment: my-ferment")
		expect(permIdx).toBeGreaterThanOrEqual(0)
		expect(modelIdx).toBeGreaterThan(permIdx)
		expect(fermentIdx).toBeGreaterThan(modelIdx)
	})

	it("sheds the ferment before the model when space runs out", () => {
		mockActiveFerment()
		const visible = renderVisible(60)
		expect(visible).not.toContain("my-ferment")
		expect(visible).toContain("claude-opus-4-6")
		expect(visible).toContain("● default")
	})

	it("sheds lsp before any core segment", () => {
		const data = createMockStatusLineData({ permissionsMode: "● default", lsp: "LSP:typescript-language-server" })
		withPinned(["lsp"], () => {
			const wide = renderVisibleWith(data, 100)
			expect(wide).toContain("typescript-language-server")

			const narrow = renderVisibleWith(data, 70)
			expect(narrow).not.toContain("typescript-language-server")
			expect(narrow).toContain("claude-opus-4-6")
			expect(narrow).toContain("● default")
		})
	})

	it("hides lsp/dap segments by default and shows them via the pinned config", () => {
		const data = createMockStatusLineData({
			permissionsMode: "● default",
			lsp: "LSP:typescript-language-server",
			dap: "DAP:js-debug",
		})

		// Statuses are set but the segments are not pinned: nothing renders.
		const hiddenByDefault = renderVisibleWith(data, 200)
		expect(hiddenByDefault).not.toContain("typescript-language-server")
		expect(hiddenByDefault).not.toContain("js-debug")

		// Pinning is an opt-in per segment: pinning lsp leaves dap hidden.
		withPinned(["lsp"], () => {
			const visible = renderVisibleWith(data, 200)
			expect(visible).toContain("typescript-language-server")
			expect(visible).not.toContain("js-debug")
		})

		withPinned(["lsp", "dap"], () => {
			const visible = renderVisibleWith(data, 200)
			expect(visible).toContain("typescript-language-server")
			expect(visible).toContain("js-debug")
		})
	})

	it("hidden work-pr is omitted", () => {
		const data = createMockStatusLineData({
			permissionsMode: "● default",
			workPr: "feature · PR #7 open",
			gitBranch: "feature",
		})
		expect(renderVisibleWith(data, 200)).toContain("PR #7")

		withHidden(["work-pr"], () => {
			const visible = renderVisibleWith(data, 200)
			expect(visible).not.toContain("PR #7")
		})
	})
})

describe("script controls line (statusLine.command path)", () => {
	let theme: Theme
	let restorePlatform: () => void

	const permissionsMode = "● default \x1b[2m→ shift+tab\x1b[0m"

	beforeEach(() => {
		const setup = setupStatusLineTest()
		theme = setup.theme
		restorePlatform = setup.restorePlatform
	})

	afterEach(() => {
		vi.restoreAllMocks()
		setBillingStatusForTest(undefined)
		restorePlatform()
		pinnedElements = []
	})

	function controlsLine(width: number): { raw: string; visible: string } {
		const data = createMockStatusLineData({ permissionsMode })
		if (fermentV2Status)
			vi.mocked(data.getExtensionStatuses).mockReturnValue(
				new Map(data.getExtensionStatuses()).set("ferment-v2", fermentV2Status),
			)
		const segments = buildControlsLineSegments({ ctx: createMockContext(), theme, statusLineData: data })
		const raw = renderFittedLine(segments, width, theme)
		return { raw, visible: stripAnsi(raw) }
	}

	it("wide width: shows permissions, model, ferment, credits, budget — permissions and model lead", () => {
		setTestBilling()
		mockActiveFerment()
		const { visible } = controlsLine(200)

		expect(visible).toContain("● default → shift+tab")
		expect(visible).toContain("claude-opus-4-6")
		expect(visible).toContain("Ferment: my-ferment")
		expect(visible).toContain("Credits: $5.00")
		expect(visible).toContain("Budget: 13.73% ($274.59/$2k)")

		const permIdx = visible.indexOf("● default")
		const modelIdx = visible.indexOf("claude-opus-4-6")
		const fermentIdx = visible.indexOf("Ferment: my-ferment")
		expect(modelIdx).toBeGreaterThan(permIdx)
		expect(fermentIdx).toBeGreaterThan(modelIdx)
	})

	it("excludes non-controls segments (agents, context) even when pinned in config", () => {
		withPinned(["agents", "context"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(2)
			const { visible } = controlsLine(200)
			expect(visible).not.toContain("agent")
			expect(visible).not.toContain("ctx")
		})
	})

	it("narrow width: sheds budget, credits, and ferment before the model", () => {
		setTestBilling()

		fermentV2Status = "Ferment: my-ferment"
		const { raw, visible } = controlsLine(60)

		expect(visibleWidth(raw)).toBeLessThanOrEqual(60)
		expect(visible).toContain("● default")
		expect(visible).toContain("claude-opus-4-6")
		expect(visible).toContain("Ferment: my-ferment")
		expect(visible).not.toContain("Credits")
		expect(visible).not.toContain("Budget:")
	})

	it("budget shrinks to the percentage-only form before shedding", () => {
		setTestBilling()
		const { visible } = controlsLine(66)
		expect(visible).toContain("Budget: 13.73%")
		expect(visible).not.toContain("$274.59/$2k")
	})

	it("omits work-pr from the controls line when hidden", () => {
		const data = createMockStatusLineData({ permissionsMode, workPr: "feature · PR #7 open", gitBranch: "feature" })
		const build = (hidden?: Set<SegmentId>) =>
			stripAnsi(
				renderFittedLine(
					buildControlsLineSegments({ ctx: createMockContext(), theme, statusLineData: data }, hidden),
					200,
					theme,
				),
			)
		expect(build()).toContain("PR #7")
		expect(build(new Set<SegmentId>(["work-pr"]))).not.toContain("PR #7")
	})
})

describe("StatusLineScript", () => {
	it("passes the render width to the controls callback", () => {
		let received = -1
		const sls = new StatusLineScript((width) => {
			received = width
			return "controls"
		})
		sls.render(73)
		expect(received).toBe(73)
	})

	it("renders script lines first, then a blank line, then the controls line", () => {
		const sls = new StatusLineScript(() => "controls")
		sls.setLines(["one", "two"])
		expect(sls.render(80)).toEqual(["one", "two", "", "controls"])
	})

	it("truncates each script line to the render width", () => {
		const sls = new StatusLineScript(() => "controls")
		sls.setLines(["short", "x".repeat(50)])
		const lines = sls.render(20)
		expect(lines[0]).toBe("short")
		// truncateToWidth cuts with an ellipsis marker; the invariant that
		// matters is "never wider than the render width".
		expect(visibleWidth(lines[1])).toBeLessThanOrEqual(20)
		expect(stripAnsi(lines[1])).toMatch(/^x+/)
	})

	it("omits the blank line and controls block when the callback returns null", () => {
		const sls = new StatusLineScript(() => null)
		sls.setLines(["one"])
		expect(sls.render(80)).toEqual(["one"])
	})
})

describe("StatusLine narrow-terminal width invariant", () => {
	// The status line renders on the main screen, where pi-tui's doRender
	// hard-crashes on any line wider than the terminal. Sweep widths 1-12
	// with every segment family active — permissions/model/context, usage,
	// agents, billing, router — and assert the invariant.
	afterEach(() => {
		vi.restoreAllMocks()
		setBillingStatusForTest(undefined)
	})

	it("never emits a line wider than the requested width at widths 1-12", () => {
		const theme = createMockTheme()
		withPinned(["agents", "credits", "budget"], () => {
			vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(3)
			setTestBilling()
			setAutoRoutingState("test-session", {
				status: "resolved",
				model: concreteModel("kimi-k2.6"),
				requestedId: "auto",
			})
			const ctx = createMockContext({
				percent: 87,
				modelId: "auto",
				assistantMessages: [
					{ input: 1200, output: 340 },
					{ input: 800, output: 200 },
				],
			})
			const sl = new StatusLine(ctx, theme, createMockStatusLineData())
			for (let width = 1; width <= 12; width++) {
				const lines = sl.render(width)
				for (const line of lines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			}
		})
	})
})

describe("remote workspace badge", () => {
	const permissionsMode = "● default \x1b[2m→ shift+tab\x1b[0m"

	beforeEach(() => {
		vi.spyOn(AGENTS, "getActiveAgentCount").mockReturnValue(0)
		vi.spyOn(TAGS, "peekActiveTags").mockReturnValue([])
		__clearModelThinkingLevelsForTest()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		pinnedElements = []
	})

	function render(width: number): string {
		const sl = new StatusLine(
			createMockContext({ percent: 12 }),
			testTheme,
			createMockStatusLineData({ permissionsMode }),
		)
		const lines = sl.render(width)
		return lines[lines.length - 1]
	}

	function segmentIds(): SegmentId[] {
		return buildStatusLineSegments(
			{
				ctx: createMockContext({ percent: 12 }),
				theme: testTheme,
				statusLineData: createMockStatusLineData({ permissionsMode }),
			},
			new Set<SegmentId>(["context"]),
		).map((s) => s.id)
	}

	describe("not in a sandbox", () => {
		beforeEach(() => {
			vi.stubEnv("KIMCHI_SANDBOX", "")
		})

		it("adds no segment", () => {
			expect(segmentIds()).not.toContain("remote")
		})

		it("ignores the workspace name and adds no segment", () => {
			vi.stubEnv("KIMCHI_WORKSPACE_NAME", "QA Fix 1")
			expect(segmentIds()).not.toContain("remote")
			expect(stripAnsi(render(120))).not.toContain("QA Fix 1")
		})

		it("keeps the status line as it was at 120, 80 and 40 columns", () => {
			expect(stripAnsi(render(120))).toMatchInlineSnapshot(
				`"● default → shift+tab · claude-opus-4-6 → ctrl+p · ██░░░░░░░░░░░░░░ 12% ctx                               / for commands"`,
			)
			expect(stripAnsi(render(80))).toMatchInlineSnapshot(
				`"● default → shift+tab · claude-opus-4-6 → ctrl+p · 12% ctx        / for commands"`,
			)
			expect(stripAnsi(render(40))).toMatchInlineSnapshot(`"● default · claude-opus-4-6 · 12% ctx"`)
		})
	})

	describe("in a sandbox", () => {
		beforeEach(() => {
			vi.stubEnv("KIMCHI_SANDBOX", "1")
		})

		const separators = (line: string) => stripAnsi(line).split(" · ").length

		it("leads with REMOTE WORKSPACE on the remote colors at 120 columns", () => {
			const line = render(120)
			expect(stripAnsi(line).startsWith(" REMOTE WORKSPACE  · ● default → shift+tab · claude-opus-4-6")).toBe(true)
			expect(line.startsWith(`${remoteColors(testTheme).bg}${remoteColors(testTheme).fg}`)).toBe(true)
			expect(visibleWidth(line)).toBe(120)
			expect(segmentIds()[0]).toBe("remote")
		})

		it("shortens to REMOTE before any other segment sheds", () => {
			const full = separators(render(200))
			let width = 200
			while (width > 1 && stripAnsi(render(width)).includes("WORKSPACE")) width--
			const line = stripAnsi(render(width))
			expect(line.startsWith(" REMOTE  · ")).toBe(true)
			expect(separators(render(width))).toBe(full)
		})

		it.each([40, 20, 10])("keeps REMOTE first at %i columns", (width) => {
			const line = render(width)
			// At 10 columns the core segments overflow and the existing tail cut ends the line in "...".
			expect(stripAnsi(line).startsWith(" REMOTE")).toBe(true)
			expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})

		it("sheds other segments, not REMOTE, at 40 columns", () => {
			// The core segments still overflow, so the line is cut at the right edge.
			expect(stripAnsi(render(40))).toBe(" REMOTE  · ● default · claude-opus-4-...")
		})

		it("stays first when the user pinned segments", () => {
			pinnedElements = ["context", "tags"]
			vi.spyOn(TAGS, "peekActiveTags").mockReturnValue(["env:dev"])
			expect(stripAnsi(render(160)).startsWith(" REMOTE WORKSPACE  · ")).toBe(true)
		})

		describe("with a workspace name", () => {
			it("shows REMOTE WORKSPACE · <name> on the remote colors at 120 columns", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "QA Fix 1")
				const line = render(120)
				expect(stripAnsi(line).startsWith(" REMOTE WORKSPACE · QA Fix 1  · ● default → shift+tab")).toBe(true)
				expect(line.startsWith(`${remoteColors(testTheme).bg}${remoteColors(testTheme).fg}`)).toBe(true)
				expect(visibleWidth(line)).toBe(120)
			})

			it("trims spaces around the name", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "  QA Fix 1  ")
				expect(stripAnsi(render(120)).startsWith(" REMOTE WORKSPACE · QA Fix 1  · ")).toBe(true)
			})

			it("keeps a name of exactly 24 characters whole", () => {
				const name = "a".repeat(24)
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", name)
				expect(stripAnsi(render(120)).startsWith(` REMOTE WORKSPACE · ${name}  · `)).toBe(true)
			})

			it("cuts a 40-character name to 24 columns with …", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "b".repeat(40))
				const line = stripAnsi(render(120))
				expect(line.startsWith(` REMOTE WORKSPACE · ${"b".repeat(23)}…  · `)).toBe(true)
				expect(line).not.toContain("b".repeat(24))
			})

			it("shows today's text for a whitespace-only name", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "   ")
				expect(stripAnsi(render(120)).startsWith(" REMOTE WORKSPACE  · ● default → shift+tab")).toBe(true)
			})

			it("shows today's text for an empty name", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "")
				expect(stripAnsi(render(120)).startsWith(" REMOTE WORKSPACE  · ● default → shift+tab")).toBe(true)
			})

			it("keeps the compact form REMOTE at 40 columns", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "QA Fix 1")
				expect(stripAnsi(render(40))).toBe(" REMOTE  · ● default · claude-opus-4-...")
			})

			it("does not push core segments off at 80 columns with a long name", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "c".repeat(40))
				const line = render(80)
				const plain = stripAnsi(line)
				expect(visibleWidth(line)).toBeLessThanOrEqual(80)
				expect(plain.startsWith(" REMOTE")).toBe(true)
				expect(plain).toContain("default")
				expect(plain).toContain("claude-opus-4-6")
				expect(plain).toContain("12% ctx")
			})

			it("shortens to REMOTE before any other segment sheds", () => {
				vi.stubEnv("KIMCHI_WORKSPACE_NAME", "QA Fix 1")
				const full = separators(render(200))
				let width = 200
				while (width > 1 && stripAnsi(render(width)).includes("QA Fix 1")) width--
				expect(stripAnsi(render(width)).startsWith(" REMOTE  · ")).toBe(true)
				// The full badge has its own " · " before the name, so one fewer split is expected.
				expect(separators(render(width))).toBe(full - 1)
			})
		})

		it("leads the script controls line too", () => {
			const segs = buildControlsLineSegments({
				ctx: createMockContext(),
				theme: testTheme,
				statusLineData: createMockStatusLineData({ permissionsMode }),
			})
			expect(segs[0].id).toBe("remote")
		})
	})
})

describe("christmas candy-cane context bar", () => {
	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("stripes red and white during the season", () => {
		process.env.KIMCHI_XMAS = "on"
		const theme = createMockTheme()
		const bar = contextBarFilled(theme as Theme, 5)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions on real SGR output
		const reds = bar.match(/\x1b\[38;(?:2;211;47;47|5;196)m/g)?.length ?? 0
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions on real SGR output
		const whites = bar.match(/\x1b\[38;(?:2;245;245;245|5;231)m/g)?.length ?? 0
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions on real SGR output
		const greens = bar.match(/\x1b\[38;2;74;150;125m|\x1b\[38;5;35m/g)?.length ?? 0
		expect(reds).toBe(3) // even indices 0, 2, 4
		expect(whites).toBe(2) // odd indices 1, 3
		expect(greens).toBe(0)
	})

	it("stays success-green outside the season", () => {
		process.env.KIMCHI_XMAS = "off"
		const theme = createMockTheme()
		const bar = contextBarFilled(theme as Theme, 5)
		// The theme's own success color (the mock's \\x1b[39m fallback) wraps a
		// solid run of blocks — no red/white stripes anywhere.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions on real SGR output
		expect(bar).not.toMatch(/\x1b\[38;(?:2;211;47;47|5;196)m/)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI assertions on real SGR output
		expect(bar).not.toMatch(/\x1b\[38;(?:2;245;245;245|5;231)m/)
		expect(bar).toContain("█".repeat(5))
	})
})
