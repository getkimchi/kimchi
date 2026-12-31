import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent"
import {
	Box,
	type Component,
	Container,
	getCapabilities,
	SettingsList,
	type SettingsListTheme,
	setCapabilities,
	type TerminalCapabilities,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { liveTheme } from "../components/live-theme.js"
import { ToolBlockView } from "../components/tool-block.js"
import { createContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { createReadImageComponent } from "./__mocks__/read-image-tool.js"
import { createSideChatHost } from "./__mocks__/side-chat-host.js"
import { testTheme } from "./__mocks__/theme.js"
import { retainThinkingStepsPatch } from "./thinking-steps/internal-patch.js"
import { resetThinkingStepsViewState } from "./thinking-steps/state.js"
import { configureTranscriptTimestamps, installTranscriptTimestampAdapters } from "./timestamps.js"
import registerToolGrouping, {
	buildCurrentToolLine,
	buildGroupSummaryText,
	buildRowView,
	formatSummary,
	getParent,
	maybeInjectCollapseWorkSetting,
	patchAddChild,
	renderWorkRow,
	renderWorkRowFooter,
	resetToolGroupingSessionState,
	rowHint,
} from "./tool-grouping.js"
import toolRenderingExtension, { clearUserImagePreviewHover, patchAssistantMessageRender } from "./tool-rendering.js"
import type { FoldSegment } from "./work-collapse/fold-plan.js"
import { collectFoldUnits, resetFoldPlanCache } from "./work-collapse/fold-units.js"
import { messagePartKind, tagThinkingPart } from "./work-collapse/message-parts.js"
import { setQuietWorkOverrideForTest } from "./work-collapse/quiet-work.js"
import { formatRowFooterLine } from "./work-collapse/row-footer.js"
import { classifyTool } from "./work-collapse/tool-category.js"
import { applyExpandStep, getWorkViewLevel, isRowOpen, toggleRowOpen } from "./work-collapse/view-state.js"

// cli.ts registers tool-rendering before tool-grouping, so the grouping patch
// wraps the cached assistant render. Install in the same order here, and keep
// the renders as they were before grouping, to compare against.
initTheme("default")
patchAssistantMessageRender()
const classicAssistantRender = AssistantMessageComponent.prototype.render
const classicToolRender = ToolExecutionComponent.prototype.render

// The fold mode is the only input these render paths take from settings; keep it
// controllable per test instead of touching the user's real settings file.
const settings = vi.hoisted(() => ({ mode: "tools" as "all" | "tools" | "off", reads: 0, writeFails: false }))
const getSideChatHostMock = vi.hoisted(() => vi.fn())

vi.mock("./side-chat/harness.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./side-chat/harness.js")>()),
	getSideChatHost: getSideChatHostMock,
}))

import type * as WorkCollapseSettings from "./work-collapse-settings.js"

vi.mock("./work-collapse-settings.js", async (importOriginal) => ({
	...(await importOriginal<typeof WorkCollapseSettings>()),
	readCollapseWorkMode: () => {
		settings.reads += 1
		return settings.mode
	},
	writeCollapseWorkMode: (mode: "all" | "tools" | "off") => {
		if (settings.writeFails) return { ok: false as const, error: "ENOTDIR: not a directory" }
		settings.mode = mode
		return { ok: true as const, path: "/tmp/mock-settings.json", scope: "global" as const }
	},
	resolveCollapseWorkProjectTrust: () => false,
	isCollapseWorkOverriddenByProject: () => false,
}))

// These tests pin the collapse-work view without quiet work. Quiet work tests
// turn it on themselves.
beforeEach(() => {
	setQuietWorkOverrideForTest(false)
})

afterEach(() => {
	setQuietWorkOverrideForTest(undefined)
	vi.useRealTimers()
	settings.mode = "tools"
	settings.reads = 0
	settings.writeFails = false
	resetToolGroupingSessionState()
})

describe("classifyTool", () => {
	it("classifies read tool as file", () => {
		expect(classifyTool("read", { path: "foo.ts" })).toBe("file")
	})
	it("classifies grep as pattern", () => {
		expect(classifyTool("grep", { pattern: "foo" })).toBe("pattern")
	})
	it("classifies find as pattern", () => {
		expect(classifyTool("find", { pattern: "*.ts" })).toBe("pattern")
	})
	it("classifies ls as directory", () => {
		expect(classifyTool("ls", {})).toBe("directory")
	})
	it("classifies write as edit", () => {
		expect(classifyTool("write", { file_path: "foo.ts" })).toBe("edit")
	})
	it("classifies edit as edit", () => {
		expect(classifyTool("edit", { file_path: "foo.ts" })).toBe("edit")
	})
	it("classifies multiedit as edit", () => {
		expect(classifyTool("multiedit", {})).toBe("edit")
	})
	it("classifies bash ls as directory", () => {
		expect(classifyTool("bash", { command: "ls src/" })).toBe("directory")
	})
	it("classifies bash fd as directory", () => {
		expect(classifyTool("bash", { command: "fd . src/" })).toBe("directory")
	})
	it("classifies bash find as directory", () => {
		expect(classifyTool("bash", { command: "find . -name '*.ts'" })).toBe("directory")
	})
	it("classifies bash grep as pattern", () => {
		expect(classifyTool("bash", { command: "grep -r foo src/" })).toBe("pattern")
	})
	it("classifies bash rg as pattern", () => {
		expect(classifyTool("bash", { command: "rg 'pattern' src/" })).toBe("pattern")
	})
	it("classifies bash cat as file", () => {
		expect(classifyTool("bash", { command: "cat src/foo.ts" })).toBe("file")
	})
	it("classifies bash head as file", () => {
		expect(classifyTool("bash", { command: "head -20 foo.ts" })).toBe("file")
	})
	it("classifies bash tail as file", () => {
		expect(classifyTool("bash", { command: "tail -f log" })).toBe("file")
	})
	it("counts a plain bash command as a command", () => {
		expect(classifyTool("bash", { command: "git status" })).toBe("command")
		expect(classifyTool("bash", { command: "pnpm test" })).toBe("command")
		expect(classifyTool("bash", { command: "ls -la" })).toBe("directory")
	})
	it.each([
		["web_fetch", "web-fetch"],
		["web_search", "web-search"],
		["Agent", "agent"],
		["subagent", "agent"],
		["lsp_rename", "edit"],
		["mcp_x", "operation"],
	])("classifies %s as %s", (name, cat) => expect(classifyTool(name, {})).toBe(cat))
	it("classifies unknown tool as operation", () => {
		expect(classifyTool("some_mcp_tool", {})).toBe("operation")
	})
})

describe("formatSummary", () => {
	it("formats past tense singular file", () => {
		expect(formatSummary(new Map([["file", 1]]), false)).toBe("read 1 file")
	})
	it("formats past tense plural files", () => {
		expect(formatSummary(new Map([["file", 3]]), false)).toBe("read 3 files")
	})
	it("formats past tense pattern singular", () => {
		expect(formatSummary(new Map([["pattern", 1]]), false)).toBe("searched for 1 pattern")
	})
	it("formats past tense pattern", () => {
		expect(formatSummary(new Map([["pattern", 2]]), false)).toBe("searched for 2 patterns")
	})
	it("formats past tense directory singular", () => {
		expect(formatSummary(new Map([["directory", 1]]), false)).toBe("listed 1 directory")
	})
	it("formats past tense directory plural", () => {
		expect(formatSummary(new Map([["directory", 2]]), false)).toBe("listed 2 directories")
	})
	it("formats past tense edit", () => {
		expect(formatSummary(new Map([["edit", 1]]), false)).toBe("made 1 edit")
	})
	it("formats past tense command", () => {
		expect(formatSummary(new Map([["command", 3]]), false)).toBe("ran 3 commands")
	})
	it("formats past tense operation", () => {
		expect(formatSummary(new Map([["operation", 2]]), false)).toBe("ran 2 operations")
	})
	it("formats continuous tense file", () => {
		expect(formatSummary(new Map([["file", 2]]), true)).toBe("reading 2 files")
	})
	it("formats continuous tense pattern singular", () => {
		expect(formatSummary(new Map([["pattern", 1]]), true)).toBe("searching for 1 pattern")
	})
	it("formats continuous tense directory", () => {
		expect(formatSummary(new Map([["directory", 2]]), true)).toBe("listing 2 directories")
	})
	it("formats continuous tense command", () => {
		expect(formatSummary(new Map([["command", 1]]), true)).toBe("running 1 command")
	})
	it("formats continuous tense edit", () => {
		expect(formatSummary(new Map([["edit", 1]]), true)).toBe("editing 1 file")
	})
	it("formats the new categories", () => {
		expect(
			formatSummary(
				new Map([
					["command", 2],
					["web-fetch", 1],
					["web-search", 3],
					["agent", 1],
				]),
				false,
			),
		).toBe("ran 2 commands, fetched 1 page, ran 3 web searches, ran 1 agent")
		expect(formatSummary(new Map([["agent", 2]]), true)).toBe("running 2 agents")
		expect(formatSummary(new Map([["web-fetch", 2]]), true)).toBe("fetching 2 pages")
		expect(formatSummary(new Map([["web-search", 1]]), true)).toBe("running 1 web search")
	})
	it("formats continuous tense operation", () => {
		expect(formatSummary(new Map([["operation", 2]]), true)).toBe("2 operations")
	})
	it("joins multiple categories with comma", () => {
		expect(
			formatSummary(
				new Map([
					["file", 2],
					["pattern", 1],
				]),
				false,
			),
		).toBe("read 2 files, searched for 1 pattern")
	})
})

describe("patchAddChild / getParent", () => {
	it("returns undefined for a component with no parent", () => {
		patchAddChild()
		const child = new Container()
		expect(getParent(child)).toBeUndefined()
	})

	it("records parent when addChild is called", () => {
		patchAddChild()
		const parent = new Container()
		const child = new Container()
		parent.addChild(child)
		expect(getParent(child)).toBe(parent)
	})

	it("is idempotent — calling patchAddChild twice does not double-wrap", () => {
		patchAddChild()
		patchAddChild()
		const parent = new Container()
		const child = new Container()
		parent.addChild(child)
		expect(getParent(child)).toBe(parent)
	})

	it("returns the closest parent when re-added to a different container", () => {
		patchAddChild()
		const parent1 = new Container()
		const parent2 = new Container()
		const child = new Container()
		parent1.addChild(child)
		parent2.addChild(child)
		expect(getParent(child)).toBe(parent2)
	})

	it("tolerates non-object components — delegates without throwing", () => {
		// Regression test: a stale image-source reuse in upstream updateDisplay once
		// handed addChild(undefined) on --continue replay, and the WeakMap tracker
		// turned that into a fatal TypeError. Tracking must never throw.
		patchAddChild()
		const parent = new Container()
		expect(() => parent.addChild(undefined as any)).not.toThrow()
		expect(() => parent.addChild("not-a-component" as any)).not.toThrow()
	})
})

function mockTool(id: string, opts: { isPartial?: boolean; isError?: boolean } = {}): object {
	return {
		toolName: "read",
		toolCallId: id,
		args: { path: `file-${id}.ts` },
		isPartial: opts.isPartial ?? false,
		result: opts.isError ? { isError: true } : undefined,
		render: (_width: number) => [],
		invalidate: () => {},
	}
}

function mockToolFull(toolName: string, args: Record<string, unknown>, opts: { isPartial?: boolean } = {}): object {
	return {
		toolName,
		toolCallId: Math.random().toString(36),
		args,
		isPartial: opts.isPartial ?? false,
		result: undefined,
		render: (_width: number) => [],
		invalidate: () => {},
	}
}

describe("buildGroupSummaryText", () => {
	it("aggregates by category, first-appearance order", () => {
		const run = [
			mockToolFull("read", { path: "a.ts" }),
			mockToolFull("bash", { command: "ls src/" }),
			mockToolFull("read", { path: "b.ts" }),
			mockToolFull("grep", { pattern: "foo" }),
		]
		expect(buildGroupSummaryText(segmentOf(run).tools)).toBe("read 2 files, listed 1 directory, searched for 1 pattern")
	})

	it("uses continuous tense for running tools only", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("bash", { command: "ls src/" })]
		for (const tool of run) (tool as any).isPartial = true
		expect(buildGroupSummaryText(segmentOf(run).tools)).toBe("reading 1 file, listing 1 directory")
	})

	it("puts finished tools in past tense, then running ones in continuous tense", () => {
		const run = [
			mockToolFull("read", { path: "a.ts" }),
			mockToolFull("bash", { command: "ls src/" }, { isPartial: true }),
			mockToolFull("read", { path: "b.ts" }, { isPartial: true }),
		]
		expect(buildGroupSummaryText(segmentOf(run).tools)).toBe("read 1 file, listing 1 directory, reading 1 file")
	})

	it("puts an interrupted tool in past tense when the agent is idle", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" }, { isPartial: true })]
		expect(buildGroupSummaryText(segmentOf(run, true).tools)).toBe("read 2 files")
	})

	it("returns empty text for no tools", () => {
		expect(buildGroupSummaryText([])).toBe("")
	})
})

describe("buildCurrentToolLine", () => {
	it("bash tool shows $ prefix with command", () => {
		const tool = mockToolFull("bash", { command: "git diff HEAD~1" })
		expect(buildCurrentToolLine(tool)).toBe("$ git diff HEAD~1")
	})

	it("bash command truncated to 60 chars", () => {
		const long = "x".repeat(80)
		const tool = mockToolFull("bash", { command: long })
		const line = buildCurrentToolLine(tool)
		expect(line.startsWith("$ ")).toBe(true)
		expect(line.length).toBeLessThanOrEqual(62) // "$ " + 60
	})

	it("read tool shows reading prefix with path", () => {
		const tool = mockToolFull("read", { path: "src/foo.ts" })
		expect(buildCurrentToolLine(tool)).toBe("reading src/foo.ts")
	})

	it("grep tool shows searching prefix with pattern", () => {
		const tool = mockToolFull("grep", { pattern: "TODO" })
		expect(buildCurrentToolLine(tool)).toBe('searching "TODO"')
	})

	it("ls tool shows ls prefix with path", () => {
		const tool = mockToolFull("ls", { path: "src/" })
		expect(buildCurrentToolLine(tool)).toBe("ls src/")
	})

	it("ls tool defaults to . when no path", () => {
		const tool = mockToolFull("ls", {})
		expect(buildCurrentToolLine(tool)).toBe("ls .")
	})

	it("unknown tool shows toolName …", () => {
		const tool = mockToolFull("some_mcp_tool", {})
		expect(buildCurrentToolLine(tool)).toBe("some_mcp_tool …")
	})
})

const HINT = "(ctrl+o to expand)"

/** A segment over real tool fakes, built through the real units adapter. */
function segmentOf(run: object[], agentIdle = false): FoldSegment {
	const tools = collectFoldUnits(run, agentIdle).flatMap((u) => (u.kind === "tool" ? [u] : []))
	return {
		key: tools[0]?.key ?? "none",
		members: tools,
		tools,
		inProgress: tools.some((t) => t.running),
		failedCount: tools.filter((t) => t.failed).length,
		interruptedCount: tools.filter((t) => t.interrupted).length,
		open: false,
	}
}

describe("buildRowView", () => {
	const plainTheme = {
		fg: (_key: string, value: string) => value,
	}

	it("appends timer to right header when a tool is in-progress", () => {
		const now = new Date("2026-01-01T00:00:05.000Z")
		vi.useFakeTimers()
		vi.setSystemTime(now)
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" }, { isPartial: true })]
		;(run[1] as any).rendererState = { _executionStartedAt: now.getTime() - 5000 }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const lines = view.render(120)
		const headerLine = lines[0]
		expect(headerLine).toContain("ctrl+o to expand")
		expect(headerLine).toContain("5s")
	})

	it("appends timer for sub-second elapsed", () => {
		const now = new Date("2026-01-01T00:00:00.500Z")
		vi.useFakeTimers()
		vi.setSystemTime(now)
		const run = [mockToolFull("read", { path: "a.ts" }, { isPartial: true })]
		;(run[0] as any).rendererState = { _executionStartedAt: now.getTime() - 500 }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const lines = view.render(120)
		const headerLine = lines[0]
		expect(headerLine).toContain("ctrl+o to expand")
		expect(headerLine).toContain("<1s")
	})

	it("appends timer for completed groups", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" })]
		;(run[1] as any).rendererState = { _executionStartedAt: Date.now() - 5000, _executionEndedAt: Date.now() }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const lines = view.render(120)
		const headerLine = lines[0]
		expect(headerLine).toContain("ctrl+o to expand")
		expect(headerLine).toContain("5s")
	})

	it("shows 'Worked for' duration, counts, and failed count when completed", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockTool("b", { isError: true })]
		;(run[0] as any).rendererState = { _executionStartedAt: Date.now() - 5000, _executionEndedAt: Date.now() }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const headerLine = view.render(120)[0]
		expect(headerLine).toContain("Worked for 5s")
		expect(headerLine).toContain("read 2 files")
		expect(headerLine).toContain("1 failed")
	})

	it("shows 'Working for' with duration while in progress", () => {
		const now = new Date("2026-01-01T00:00:05.000Z")
		vi.useFakeTimers()
		vi.setSystemTime(now)
		const run = [
			mockToolFull("read", { path: "a.ts" }),
			mockToolFull("bash", { command: "cargo build" }, { isPartial: true }),
		]
		;(run[1] as any).rendererState = { _executionStartedAt: now.getTime() - 5000 }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const headerLine = view.render(120)[0]
		expect(headerLine).toContain("Working for 5s")
		expect(headerLine).toContain("ctrl+o to expand")
	})

	it("falls back to a bare status label when no timestamps are available", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" })]
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const headerLine = view.render(120)[0]
		expect(headerLine).toContain("Done")
		expect(headerLine).toContain("read 2 files")
	})

	it("renders an error glyph and an error-coloured failure count for failed runs", () => {
		const run = [mockTool("a", { isError: true }), mockTool("b", { isError: true })]
		;(run[0] as any).rendererState = { _executionStartedAt: Date.now() - 5000, _executionEndedAt: Date.now() }
		const view = buildRowView(segmentOf(run), plainTheme, HINT)
		const headerLine = view.render(120)[0]
		expect(headerLine).toContain("✗")
		expect(headerLine).not.toContain("✓")
		expect(headerLine).toContain("2 failed calls")
	})
})

describe("row text with thinking time", () => {
	const plainTheme = { fg: (_key: string, value: string) => value }
	function finishedRun(now = Date.now()): object[] {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" })]
		;(run[1] as any).rendererState = { _executionStartedAt: now - 5000, _executionEndedAt: now }
		return run
	}
	const header = (segment: FoldSegment) => buildRowView(segment, plainTheme, HINT).render(120)[0] ?? ""

	it("puts thought first in the counts", () => {
		const segment = { ...segmentOf(finishedRun()), thought: { durationMs: 8_000 } }
		expect(header(segment)).toContain("✓ Worked for 5s · thought 8s, read 2 files")
	})

	it("rounds the thinking time down to whole seconds, like the Worked for line", () => {
		const segment = { ...segmentOf(finishedRun()), thought: { durationMs: 2_600 } }
		expect(header(segment)).toContain("· thought 2s, read 2 files")
	})

	it("spans the row time over its thinking too", () => {
		const now = Date.now()
		const segment = {
			...segmentOf(finishedRun(now)),
			thought: { durationMs: 3_000, startedAt: now - 9_000, endedAt: now - 6_000 },
		}
		expect(header(segment)).toContain("✓ Worked for 9s · thought 3s, read 2 files")
	})

	it("ends the row time at thinking that comes after its tools", () => {
		const now = Date.now()
		const segment = {
			...segmentOf(finishedRun(now)),
			thought: { durationMs: 2_000, startedAt: now + 1_000, endedAt: now + 3_000 },
		}
		expect(header(segment)).toContain("✓ Worked for 8s")
	})

	it("keeps a running row's timer on the clock with thinking before it", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
		const now = Date.now()
		const run = [mockToolFull("read", { path: "a.ts" }, { isPartial: true })]
		;(run[0] as any).rendererState = { _executionStartedAt: now - 2_000 }
		const segment = { ...segmentOf(run), thought: { durationMs: 4_000, startedAt: now - 7_000, endedAt: now - 3_000 } }
		expect(header(segment)).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working for 7s · thought 4s, reading 1 file/)
	})

	it("says thought <1s for a short think", () => {
		const segment = { ...segmentOf(finishedRun()), thought: { durationMs: 400 } }
		expect(header(segment)).toContain("· thought <1s, read 2 files")
	})

	it("says thought without seconds when no duration is known", () => {
		const segment = { ...segmentOf(finishedRun()), thought: {} }
		expect(header(segment)).toContain("· thought, read 2 files")
	})

	it("has no thought text when the row has no thinking", () => {
		expect(header(segmentOf(finishedRun()))).not.toContain("thought")
	})

	it("counts only tools and thinking when a kept note joins the row", () => {
		const base = { ...segmentOf(finishedRun()), thought: { durationMs: 3_000 } }
		const [first, ...rest] = base.members
		const note = { kind: "text" as const, ref: {}, live: false }
		const joined = { ...base, members: [...(first ? [first] : []), note, ...rest] }
		expect(header(joined)).toBe(header(base))
		expect(header(joined)).toContain("· thought 3s, read 2 files")
	})
})

describe("buildRowView live timer on mixed runs", () => {
	const plainTheme = {
		fg: (_key: string, value: string) => value,
	}

	it("keeps advancing while a completed member sits in the same run", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
		const now = Date.now()
		const completed = mockToolFull("read", { path: "a.ts" })
		;(completed as any).rendererState = { _executionStartedAt: now - 8000, _executionEndedAt: now - 7000 }
		const running = mockToolFull("bash", { command: "cargo build" }, { isPartial: true })
		;(running as any).rendererState = { _executionStartedAt: now - 1000 }

		const header = buildRowView(segmentOf([completed, running]), plainTheme, HINT).render(120)[0]
		expect(header).toContain("Working")
		// Live elapsed (8s from the run start), not the frozen completed span (1s).
		expect(header).toContain("8s")
		expect(header).not.toContain("1s")

		vi.advanceTimersByTime(3000)
		const later = buildRowView(segmentOf([completed, running]), plainTheme, HINT).render(120)[0]
		expect(later).toContain("11s")
	})

	it("keeps the frozen run span once every member has completed", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
		const now = Date.now()
		const completed = mockToolFull("read", { path: "a.ts" })
		;(completed as any).rendererState = { _executionStartedAt: now - 8000, _executionEndedAt: now - 7000 }
		vi.advanceTimersByTime(3000)
		const header = buildRowView(segmentOf([completed]), plainTheme, HINT).render(120)[0]
		expect(header).toContain("Worked for 1s")
	})

	it("says Done and stays still when the only member was interrupted after it started", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
		const interrupted = mockToolFull("read", { path: "a.ts" }, { isPartial: true })
		;(interrupted as any).rendererState = { _executionStartedAt: Date.now() - 2000 }

		const header = buildRowView(segmentOf([interrupted], true), plainTheme, HINT).render(120)[0]
		expect(header).toContain("✓ Done · read 1 file · 1 interrupted call")
		expect(header).not.toContain("Worked for")

		vi.advanceTimersByTime(5000)
		const later = buildRowView(segmentOf([interrupted], true), plainTheme, HINT).render(120)[0]
		expect(later).toBe(header)
	})

	it("ends the span at the last finished member when another member was interrupted", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
		const now = Date.now()
		const completed = mockToolFull("read", { path: "a.ts" })
		;(completed as any).rendererState = { _executionStartedAt: now - 8000, _executionEndedAt: now - 7000 }
		const interrupted = mockToolFull("read", { path: "b.ts" }, { isPartial: true })
		;(interrupted as any).rendererState = { _executionStartedAt: now - 6000 }

		vi.advanceTimersByTime(5000)
		const header = buildRowView(segmentOf([completed, interrupted], true), plainTheme, HINT).render(120)[0]
		expect(header).toContain("Worked for 1s")
		expect(header).toContain("1 interrupted call")
	})
})

describe("row time memory", () => {
	const plainTheme = { fg: (_key: string, value: string) => value }
	const header = (segment: FoldSegment) => buildRowView(segment, plainTheme, HINT).render(120)[0] ?? ""
	const readCall = () => ({
		...mockTool("k"),
		rendererState: { _executionStartedAt: 90_000, _executionEndedAt: 95_000 },
	})
	const pendingCall = () => ({
		...mockTool("k", { isPartial: true }),
		rendererState: { _executionStartedAt: 90_000 },
	})
	const finished = () => segmentOf([readCall()], true)
	const working = () => ({ ...finished(), inProgress: true })

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(100_000)
	})

	it("keeps the last time shown when the row finishes, also for a rebuilt component", () => {
		expect(header(working())).toContain("Working for 10s")
		expect(header(finished())).toContain("Worked for 10s")
	})

	it("uses the tool time when the row was never seen running", () => {
		expect(header(finished())).toContain("Worked for 5s")
	})

	it("forgets the time on a new session", () => {
		header(working())
		resetToolGroupingSessionState()
		expect(header(finished())).toContain("Worked for 5s")
	})

	describe("when the collapse mode setting changes", () => {
		function changeMode(value: string): void {
			const list = { items: [], onChange: () => {} }
			maybeInjectCollapseWorkSetting(list)
			;(list.onChange as (id: string, value: string) => void)("collapse-work", value)
		}

		// Both modes key a row by its first call, but the rows hold different calls.
		it("forgets the time of the old mode's row", () => {
			header(working())
			changeMode("all")
			expect(header(finished())).toContain("Worked for 5s")
		})

		it("keeps the time when the mode stays the same", () => {
			header(working())
			changeMode("tools")
			expect(header(finished())).toContain("Worked for 10s")
		})

		it("keeps the time when the write fails", () => {
			header(working())
			settings.writeFails = true
			changeMode("all")
			expect(header(finished())).toContain("Worked for 10s")
		})
	})

	it("does not go backwards when the clock does", () => {
		header(working())
		vi.setSystemTime(80_000)
		expect(header(working())).toContain("Working for 10s")
	})

	it("keeps the time of an interrupted call that showed one", () => {
		expect(header(segmentOf([pendingCall()], false))).toContain("Working for 10s")
		expect(header(segmentOf([pendingCall()], true))).toContain("Worked for 10s")
	})

	it("keeps the times of two rows apart", () => {
		header(working())
		const other = { ...mockTool("other"), rendererState: { _executionStartedAt: 90_000, _executionEndedAt: 93_000 } }
		expect(header(segmentOf([other], true))).toContain("Worked for 3s")
	})

	it("shows the tool time when it is longer than the last time shown", () => {
		vi.setSystemTime(92_000)
		expect(header(working())).toContain("Working for 2s")
		expect(header(finished())).toContain("Worked for 5s")
	})
})

describe("rowHint", () => {
	it("names what the next ctrl+o press does", () => {
		expect(rowHint("folded")).toMatch(/^\(.+ to expand\)$/)
		expect(rowHint("open")).toMatch(/^\(.+ for full output\)$/)
		expect(rowHint("full")).toMatch(/^\(.+ to collapse\)$/)
	})
})

describe("renderWorkRow", () => {
	const theme = { fg: (_key: string, value: string) => value }
	const done = () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" })]
		;(run[0] as any).rendererState = { _executionStartedAt: Date.now() - 5000, _executionEndedAt: Date.now() }
		return run
	}

	it("draws a finished row under exactly one blank line", () => {
		const lines = renderWorkRow(segmentOf(done()), 80, theme, HINT, "default")
		expect(lines).toHaveLength(2)
		expect(lines[0]).toBe("")
		expect(lines[1]).toContain("✓ Worked for 5s · read 2 files")
		expect(lines[1]).toContain(HINT)
	})

	it("marks a failed row with the error glyph and count", () => {
		const run = [mockTool("a", { isError: true }), mockTool("b", { isError: true })]
		const lines = renderWorkRow(segmentOf(run), 80, theme, HINT, "default")
		expect(lines[1]).toContain("✗")
		expect(lines[1]).toContain("2 failed calls")
	})

	it("pins the padding of an in-progress row", () => {
		const run = [
			mockToolFull("read", { path: "a.ts" }),
			mockToolFull("bash", { command: "sleep 9" }, { isPartial: true }),
		]
		;(run[0] as any).rendererState = { _executionStartedAt: Date.now() - 2000, _executionEndedAt: Date.now() }
		const lines = renderWorkRow(segmentOf(run), 80, theme, HINT, "default")
		expect(lines[1]).toMatch(/^ ▍ [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working for/)
	})

	it("says Done, never 0s, when timing is missing (resumed session)", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" })]
		const line = renderWorkRow(segmentOf(run), 80, theme, HINT, "default")[1] ?? ""
		expect(line).toContain("✓ Done · read 2 files")
		expect(line).not.toContain("0s")
	})

	it("uses the normal tool frame in outlines mode", () => {
		const lines = renderWorkRow(segmentOf(done()), 40, theme, HINT, "outlines").map((l) =>
			l.replace(new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g"), ""),
		)
		expect(lines[1]).toBe("─".repeat(40))
		expect(lines[2]).toContain("Worked for")
		expect(lines[3]).toBe("─".repeat(40))
	})

	it("drops the hint before it cuts the row's counts on a narrow terminal", () => {
		const line = renderWorkRow(segmentOf(done()), 40, theme, HINT, "default")[1] ?? ""
		expect(line).toContain("✓ Worked for 5s · read 2 files")
		expect(line).not.toContain("ctrl+o")
	})

	it("keeps the hint when everything fits", () => {
		const line = renderWorkRow(segmentOf(done()), 80, theme, HINT, "default")[1] ?? ""
		expect(line).toContain(HINT)
	})

	it("marks an interrupted call as finished with a warning count", () => {
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" }, { isPartial: true })]
		const line = renderWorkRow(segmentOf(run, true), 80, theme, HINT, "default")[1] ?? ""
		expect(line).toContain("✓ Done · read 2 files · 1 interrupted call")
		expect(line).not.toContain("Working")
	})

	it("colours the interrupted count with the warning colour", () => {
		const coloured = { fg: (key: string, value: string) => `<${key}>${value}</${key}>` }
		const run = [mockToolFull("read", { path: "a.ts" }), mockToolFull("read", { path: "b.ts" }, { isPartial: true })]
		const line = renderWorkRow(segmentOf(run, true), 200, coloured, HINT, "default")[1] ?? ""
		expect(line).toContain("<warning>1 interrupted call</warning>")
	})

	it("says calls for more than one interrupted call, after the failed count", () => {
		const run = [
			mockTool("a", { isError: true }),
			mockToolFull("read", { path: "b.ts" }, { isPartial: true }),
			mockToolFull("read", { path: "c.ts" }, { isPartial: true }),
		]
		const line = renderWorkRow(segmentOf(run, true), 120, theme, HINT, "default")[1] ?? ""
		expect(line).toContain("1 failed call · 2 interrupted calls")
	})

	const colours = { fg: (key: string, value: string) => `<${key}>${value}</${key}>` }
	const ok = (id: string) => mockTool(id)
	const bad = (id: string) => mockTool(id, { isError: true })
	const pending = (id: string) => mockTool(id, { isPartial: true })
	const rowText = (run: object[], idle = true) =>
		renderWorkRow(segmentOf(run, idle), 200, colours, HINT, "default")[1] ?? ""

	it.each([
		["all calls failed", [bad("a"), bad("b")], "<error>✗</error>"],
		["a single failed call", [bad("a")], "<error>✗</error>"],
		["failed plus interrupted", [bad("a"), pending("b")], "<error>✗</error>"],
		["failed then good", [bad("a"), ok("b")], "<success>✓</success>"],
		["good then failed", [ok("a"), bad("b")], "<success>✓</success>"],
		["only interrupted", [pending("a")], "<success>✓</success>"],
	])("icon: %s", (_name, run, icon) => {
		expect(rowText(run)).toContain(icon)
	})

	it("keeps the failed count red on a row that succeeded", () => {
		expect(rowText([bad("a"), ok("b")])).toContain("<error>1 failed call</error>")
	})

	it("shows the spinner, not ✗, while a tool runs after a failed one", () => {
		const text = rowText([bad("a"), pending("b")], false)
		expect(text).toMatch(/<accent>[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]<\/accent> Working/)
		expect(text).not.toContain("✗")
	})

	it("moves the spinner with the clock", () => {
		vi.useFakeTimers()
		vi.setSystemTime(0)
		const first = rowText([pending("a")], false)
		vi.setSystemTime(120)
		expect(first).toContain("⠋")
		expect(rowText([pending("a")], false)).toContain("⠙")
	})

	it.each([
		[400, "<1s"],
		[35_500, "35s"],
		[59_900, "59s"],
		[390_900, "6m 31s"],
		[3_723_000, "1h 2m 3s"],
	])("formats a finished row of %i ms as %s", (ms, shown) => {
		const run = [mockToolFull("read", { path: "a.ts" })]
		;(run[0] as any).rendererState = { _executionStartedAt: 1_000, _executionEndedAt: 1_000 + ms }
		expect(rowText(run)).toContain(`Worked for ${shown} ·`)
	})

	describe("line cache", () => {
		afterEach(() => vi.restoreAllMocks())

		it("reuses the lines of an unchanged row and draws a changed one again", () => {
			const segment = segmentOf(done())
			const build = vi.spyOn(ToolBlockView.prototype, "setHeader")
			const first = renderWorkRow(segment, 80, theme, HINT, "default")
			const second = renderWorkRow(segment, 80, theme, HINT, "default")
			expect(second).toEqual(first)
			expect(build).toHaveBeenCalledTimes(1)

			renderWorkRow(segment, 60, theme, HINT, "default")
			renderWorkRow(segment, 60, theme, "(ctrl+o to collapse)", "default")
			expect(build).toHaveBeenCalledTimes(3)
		})

		it("reuses the lines of an interrupted-only row as time passes", () => {
			vi.useFakeTimers()
			vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"))
			const interrupted = mockToolFull("read", { path: "a.ts" }, { isPartial: true })
			;(interrupted as any).rendererState = { _executionStartedAt: Date.now() - 2000 }
			const segment = segmentOf([interrupted], true)
			const build = vi.spyOn(ToolBlockView.prototype, "setHeader")
			renderWorkRow(segment, 80, theme, HINT, "default")
			vi.advanceTimersByTime(5000)
			renderWorkRow(segment, 80, theme, HINT, "default")
			expect(build).toHaveBeenCalledTimes(1)
		})

		it("draws the row again when a theme switch changes only the hint colour", () => {
			const segment = segmentOf(done())
			const palette = { dim: "grey" }
			// One theme object across switches, like the session theme.
			const live = {
				fg: (key: string, value: string) => (key === "dim" ? `<${palette.dim}>${value}` : value),
			}
			const before = renderWorkRow(segment, 120, live, HINT, "default")
			palette.dim = "blue"
			const after = renderWorkRow(segment, 120, live, HINT, "default")
			expect(before[1]).toContain(`<grey>${HINT}`)
			expect(after[1]).toContain(`<blue>${HINT}`)
		})

		it("draws the row again when its header changes", () => {
			const run = done()
			const before = renderWorkRow(segmentOf(run), 80, theme, HINT, "default")
			;(run[1] as any).result = { content: [], isError: true }
			const after = renderWorkRow(segmentOf(run), 80, theme, HINT, "default")
			expect(before[1]).not.toContain("failed")
			expect(after[1]).toContain("1 failed call")
		})

		it("keeps the cache safe from changes to the returned lines", () => {
			const segment = segmentOf(done())
			const first = renderWorkRow(segment, 80, theme, HINT, "default")
			first[1] = "changed"
			expect(renderWorkRow(segment, 80, theme, HINT, "default")[1]).toContain("Worked for")
		})

		it("frames cached lines with the current background mode", () => {
			const segment = segmentOf(done())
			renderWorkRow(segment, 40, theme, HINT, "default")
			const framed = renderWorkRow(segment, 40, theme, HINT, "outlines")
			expect(framed).toHaveLength(4)
			expect(framed[2]).toContain("Worked for")
		})
	})

	it.each([1, 2, 5, 10])("fits a terminal %i columns wide", (width) => {
		for (const mode of ["default", "outlines"] as const) {
			const lines = renderWorkRow(segmentOf(done()), width, theme, HINT, mode)
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		}
	})
})

// ---------------------------------------------------------------------------
// Render-level fake component (inherits the real ToolExecutionComponent
// prototype so the module's prototype patches are exercised end to end).
// ---------------------------------------------------------------------------

interface FakeToolHarness {
	fake: any
	callRegion: any
	resultRegion: any
	originalBg: (text: string) => string
}

const renderTheme = { fg: (_key: string, value: string) => value }

function makeFakeToolHarness(index: number): FakeToolHarness {
	const callRegion: any = { render: () => [`call-${index}`], invalidate: () => {} }
	const resultRegion: any = { render: () => [`result-${index}`], invalidate: () => {} }
	const originalBg = (text: string) => text
	const contentBox: any = new Box(1, 1, originalBg)
	contentBox.children = [callRegion, resultRegion]

	const fake: any = Object.create(ToolExecutionComponent.prototype)
	Object.assign(fake, {
		children: [contentBox],
		contentBox,
		toolName: "read",
		toolCallId: `tc-${index}`,
		args: { path: `file-${index}.ts` },
		isPartial: false,
		expanded: false,
		result: { content: [], isError: false },
		rendererState: {},
		ui: { theme: renderTheme },
	})
	fake.updateDisplay = vi.fn(() => {
		contentBox.children = [callRegion, resultRegion]
	})
	return { fake, callRegion, resultRegion, originalBg }
}

describe("interstitial assistant commentary across model cycles", () => {
	function fakeAssistantMessage(
		text: string,
		stopReason: AssistantMessage["stopReason"] = "toolUse",
	): AssistantMessageComponent {
		const message = {
			role: "assistant" as const,
			timestamp: 1,
			content: [{ type: "text" as const, text }],
			stopReason,
			provider: "test",
			api: "test",
			model: "test",
			usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0 },
		}
		return new AssistantMessageComponent(message as AssistantMessage, false, undefined, undefined, 0, [])
	}

	it("hides interim commentary when turn_start-like cycles happen between it and the final response", () => {
		settings.mode = "all"
		// A real AssistantMessageComponent render surface is wrapped by the extension,
		// which also installs grouping, expansion and text-fold patches.
		registerToolGrouping({ on: () => {} } as unknown as ExtensionAPI)

		const first = makeFakeToolHarness(200)
		const interim = fakeAssistantMessage("INTERIM_COLLAPSE_MARKER")
		const second = makeFakeToolHarness(201)
		const finalMessage = fakeAssistantMessage("FINAL_COLLAPSE_MARKER", "stop")
		const parent = new Container()
		parent.addChild(first.fake)
		parent.addChild(interim)
		parent.addChild(second.fake)
		parent.addChild(finalMessage)

		// Both tools complete. The next model cycle still sits before the final
		// response (turn_start fires per cycle, not just on a new user prompt).
		expect(interim.render(80).join("\n")).not.toContain("INTERIM_COLLAPSE_MARKER")
		expect(finalMessage.render(80).join("\n")).toContain("FINAL_COLLAPSE_MARKER")
	})
})

describe("settings write failures", () => {
	it("restores the effective value through real SettingsList activation", () => {
		settings.mode = "tools"
		const listTheme: SettingsListTheme = {
			label: (text: string) => text,
			value: (text: string) => text,
			description: (text: string) => text,
			hint: (text: string) => text,
			cursor: "➤",
		}
		const list = new SettingsList(
			[],
			5,
			listTheme,
			() => {},
			() => {},
		)
		maybeInjectCollapseWorkSetting(list)

		settings.writeFails = true
		list.selectItem("collapse-work")
		;(list as any).activateItem()

		const item = (list as any).items.find((entry: { id: string }) => entry.id === "collapse-work")
		expect(item?.currentValue).toBe("tools")
		expect(settings.mode).toBe("tools")
	})
})

describe("maybeInjectCollapseWorkSetting", () => {
	function makeList() {
		const items: Array<{ id: string; label: string; description: string; currentValue: string; values: string[] }> = []
		const calls: Array<{ id: string; value: string }> = []
		const list = {
			items,
			onChange: (id: string, value: string) => {
				calls.push({ id, value })
			},
		}
		return { list, items, calls }
	}

	it("injects the Collapse work row with the three modes", () => {
		const { list, items } = makeList()
		expect(maybeInjectCollapseWorkSetting(list)).toBe(true)
		expect(items).toHaveLength(1)
		expect(items[0]).toMatchObject({
			id: "collapse-work",
			label: "Collapse work",
			currentValue: "tools",
			values: ["all", "tools", "off"],
		})
		expect(items[0]?.description.length ?? 0).toBeGreaterThan(0)
	})

	it("does not inject twice", () => {
		const { list, items } = makeList()
		maybeInjectCollapseWorkSetting(list)
		expect(maybeInjectCollapseWorkSetting(list)).toBe(false)
		expect(items).toHaveLength(1)
	})

	it("persists changes through the wrapped onChange and delegates other ids", () => {
		const { list, calls } = makeList()
		maybeInjectCollapseWorkSetting(list)

		list.onChange("collapse-work", "off")
		expect(settings.mode).toBe("off")
		expect(calls).toEqual([])

		list.onChange("hide-thinking", "true")
		expect(calls).toEqual([{ id: "hide-thinking", value: "true" }])
	})

	it("folds every row again when the mode changes", () => {
		const { list } = makeList()
		maybeInjectCollapseWorkSetting(list)
		applyExpandStep({ level: "open" })
		toggleRowOpen("k")
		list.onChange("collapse-work", "all")
		expect(getWorkViewLevel()).toBe("folded")
		expect(isRowOpen("k")).toBe(false)
	})

	it("keeps the row view when the mode does not change", () => {
		const { list } = makeList()
		maybeInjectCollapseWorkSetting(list)
		applyExpandStep({ level: "open" })
		toggleRowOpen("k")
		list.onChange("collapse-work", "tools")
		expect(getWorkViewLevel()).toBe("open")
		expect(isRowOpen("k")).toBe(false)
		expect(isRowOpen("other")).toBe(true)
	})

	it("keeps the row view when the write fails", () => {
		const { list } = makeList()
		maybeInjectCollapseWorkSetting(list)
		applyExpandStep({ level: "open" })
		settings.writeFails = true
		list.onChange("collapse-work", "all")
		expect(getWorkViewLevel()).toBe("open")
	})

	it("ignores an unknown value without touching the row view", () => {
		const { list } = makeList()
		maybeInjectCollapseWorkSetting(list)
		applyExpandStep({ level: "open" })
		list.onChange("collapse-work", "sideways")
		expect(getWorkViewLevel()).toBe("open")
		expect(settings.mode).toBe("tools")
	})

	it("ignores objects that are not settings lists", () => {
		expect(maybeInjectCollapseWorkSetting(undefined)).toBe(false)
		expect(maybeInjectCollapseWorkSetting({})).toBe(false)
		expect(maybeInjectCollapseWorkSetting({ items: [] })).toBe(false)
	})
})

// ---------------------------------------------------------------------------
// Render patches driven by the fold plan
// ---------------------------------------------------------------------------

describe("fold render patches", () => {
	let releaseThinkingPatch: () => Promise<void>
	let groupingApi: ReturnType<typeof createExtensionApi>
	/** Starts a session whose UI reports `fullOutput` as the global tools-expanded flag. */
	async function startSession(fullOutput: () => boolean, isIdle: () => boolean = () => false): Promise<void> {
		await groupingApi.emit("session_start", {}, createContext({ ui: { getToolsExpanded: fullOutput }, isIdle }))
	}
	/** These tests check finished rows, so no run may be active. */
	async function startIdleSession(): Promise<void> {
		await startSession(
			() => false,
			() => true,
		)
	}
	async function endSession(): Promise<void> {
		await groupingApi.emit("session_start", {}, createContext({ hasUI: false }))
	}
	// tool-rendering keeps a frame-local outline mode; strip ANSI for text checks.
	const SGR = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g")
	const plain = (lines: readonly string[]) => lines.map((l) => l.replace(SGR, ""))

	beforeAll(async () => {
		releaseThinkingPatch = await retainThinkingStepsPatch(testTheme)
		groupingApi = createExtensionApi()
		registerToolGrouping(groupingApi.api)
	})
	afterAll(async () => {
		await releaseThinkingPatch()
	})
	afterEach(() => {
		resetThinkingStepsViewState()
		resetFoldPlanCache()
	})

	type Block =
		| { type: "thinking"; thinking: string }
		| { type: "text"; text: string }
		| { type: "toolCall"; id: string }
	const th = (thinking: string): Block => ({ type: "thinking", thinking })
	const x = (text: string): Block => ({ type: "text", text })
	const call = (id: string): Block => ({ type: "toolCall", id })

	function assistantMessage(blocks: Block[], extra: Record<string, unknown> = {}): AssistantMessage {
		const content = blocks.map((b) => (b.type === "toolCall" ? { ...b, name: "read", arguments: {} } : b))
		const hasCalls = blocks.some((b) => b.type === "toolCall")
		const msg = {
			role: "assistant",
			timestamp: 1,
			content,
			stopReason: hasCalls ? "toolUse" : "stop",
			provider: "test",
			api: "test",
			model: "test",
			usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0 },
			...extra,
		}
		return msg as unknown as AssistantMessage
	}

	function message(blocks: Block[], extra: Record<string, unknown> = {}): AssistantMessageComponent {
		return messageOf(assistantMessage(blocks, extra))
	}

	function messageOf(msg: AssistantMessage): AssistantMessageComponent {
		return new AssistantMessageComponent(msg, true, undefined, "THINKING_LABEL", 1, [])
	}

	function tool(id: string, opts: { running?: boolean; failed?: boolean } = {}): any {
		const fake = makeFakeToolHarness(0).fake
		fake.toolCallId = id
		fake.contentBox.children = [
			{ render: () => [`call-${id}`], invalidate: () => {} },
			{ render: () => [`result-${id}`], invalidate: () => {} },
		]
		fake.updateDisplay = () => {}
		if (opts.running) {
			fake.isPartial = true
			fake.result = undefined
		}
		if (opts.failed) fake.result = { content: [], isError: true }
		return fake
	}

	function chat(...children: object[]): Container {
		const parent = new Container()
		for (const child of children) parent.addChild(child as any)
		return parent
	}

	const text = (lines: readonly string[]) => plain(lines).join("\n")

	function typicalTurn() {
		const m1 = message([th("first thought"), x("FIRST_NOTE"), call("A"), call("B"), call("C")])
		const tools1 = [tool("A"), tool("B"), tool("C")]
		const m2 = message([th("second thought"), x("SECOND_NOTE"), call("D"), call("E")])
		const tools2 = [tool("D"), tool("E")]
		const m3 = message([th("third thought"), x("FINAL_ANSWER")])
		const parent = chat(m1, ...tools1, m2, ...tools2, m3)
		return { parent, m1, m2, m3, tools: [...tools1, ...tools2] }
	}

	it("off mode renders every component exactly as classic", () => {
		settings.mode = "off"
		const { m1, m3, tools } = typicalTurn()
		for (const component of [m1, m3]) {
			expect(component.render(80)).toEqual(classicAssistantRender.call(component, 80))
		}
		for (const component of tools) {
			expect(component.render(80)).toEqual(classicToolRender.call(component, 80))
		}
	})

	it("tools mode gives two rows, keeps the notes in normal colour and hides later thinking", async () => {
		await startIdleSession()
		settings.mode = "tools"
		const { parent, m1, m2 } = typicalTurn()
		const out = text(parent.render(80))
		expect(out.match(/Done · read \d files/g)).toHaveLength(2)
		expect(out).toContain("read 3 files")
		expect(out).toContain("read 2 files")
		expect(out).toContain("FIRST_NOTE")
		expect(out).toContain("SECOND_NOTE")
		expect(out).toContain("FINAL_ANSWER")
		expect(out.match(/THINKING_LABEL/g)).toHaveLength(1)
		for (const id of ["A", "B", "C", "D", "E"]) expect(out).not.toContain(`call-${id}`)
		// Text lines are byte-identical to classic: no greying.
		const classicLines = [...classicAssistantRender.call(m1, 80), ...classicAssistantRender.call(m2, 80)]
		const noteLines = parent.render(80).filter((l: string) => l.includes("FIRST_NOTE") || l.includes("SECOND_NOTE"))
		for (const line of noteLines) expect(classicLines).toContain(line)
	})

	it("quiet work folds the turn's thinking into its rows and shows thought in the row", async () => {
		settings.mode = "tools"
		setQuietWorkOverrideForTest(true)
		await startSession(
			() => false,
			() => true,
		)
		const { parent } = typicalTurn()
		const out = text(parent.render(80))
		expect(out).not.toContain("THINKING_LABEL")
		expect(out.match(/Done · thought, read \d files/g)).toHaveLength(2)
		expect(out).toContain("FIRST_NOTE")
		expect(out).toContain("SECOND_NOTE")
		expect(out).toContain("FINAL_ANSWER")
		await endSession()
	})

	it("quiet work makes a single tool a row", async () => {
		settings.mode = "tools"
		setQuietWorkOverrideForTest(true)
		await startSession(
			() => false,
			() => true,
		)
		const parent = chat(message([x("NOTE"), call("A")]), tool("A"), message([x("ANSWER")]))
		const out = text(parent.render(80))
		expect(out).toContain("Done · read 1 file")
		expect(out).not.toContain("call-A")
		await endSession()
	})

	it("quiet work keeps stop with tool calls in one folded row", async () => {
		settings.mode = "all"
		setQuietWorkOverrideForTest(true)
		await startIdleSession()
		const parent = chat(
			message([x("FIRST_NOTE"), call("A")]),
			tool("A"),
			message([x("STOP_TOOL_NOTE"), call("B")], { stopReason: "stop" }),
			tool("B"),
			message([x("FINAL_ANSWER")]),
		)
		const out = text(parent.render(80))
		expect(out.match(/Done · /g)).toHaveLength(1)
		expect(out).toContain("read 2 files")
		expect(out).not.toContain("FIRST_NOTE")
		expect(out).not.toContain("STOP_TOOL_NOTE")
		expect(out).not.toContain("call-A")
		expect(out).not.toContain("call-B")
		expect(out).toContain("FINAL_ANSWER")
		await endSession()
	})

	it("quiet work marks a single failed web_fetch row as failed", async () => {
		settings.mode = "tools"
		setQuietWorkOverrideForTest(true)
		await startSession(
			() => false,
			() => true,
		)
		const fetch = tool("A")
		fetch.toolName = "web_fetch"
		fetch.args = { url: "https://x.invalid" }
		fetch.result = { content: [{ type: "text", text: "Error: getaddrinfo ENOTFOUND x.invalid" }] }
		const parent = chat(message([x("NOTE"), call("A")]), fetch, message([x("ANSWER")]))
		const out = text(parent.render(80))
		expect(out).toContain("✗")
		expect(out).toContain("1 failed call")
		await endSession()
	})

	it("all mode folds the interstitial note and keeps the final answer", async () => {
		await startIdleSession()
		settings.mode = "all"
		const { parent } = typicalTurn()
		const out = text(parent.render(80))
		expect(out.match(/Done · /g)).toHaveLength(1)
		expect(out).toContain("read 5 files")
		expect(out).toContain("FIRST_NOTE")
		expect(out).not.toContain("SECOND_NOTE")
		expect(out).toContain("FINAL_ANSWER")
	})

	it("a final answer keeps its markers and worked line when its thinking folds", () => {
		settings.mode = "tools"
		const { m3, parent } = typicalTurn()
		;(m3 as any).lastMessage._piClaudeStyleWorkedDurationMs = 65_000
		parent.render(80)
		const classic = classicAssistantRender.call(m3, 80)
		const folded = m3.render(80)
		const thinkingAt = classic.findIndex((l: string) => l.includes("THINKING_LABEL"))
		expect(thinkingAt).toBeGreaterThan(0)
		// Classic minus the thinking line and the gap after it.
		const expected = classic.filter((_l: string, i: number) => i !== thinkingAt && i !== thinkingAt + 1)
		expect(folded).toEqual(expected)
		expect(text(folded)).toContain("✻ Worked for 1m 5s")
		expect(folded[0]).toContain("\x1b]133;A\x07")
		expect(folded[folded.length - 1]).toContain("\x1b]133;B\x07")
	})

	it("a final message with only thinking keeps its worked line when the thinking folds", () => {
		settings.mode = "tools"
		const last = message([th("wrap up")])
		;(last as any).lastMessage._piClaudeStyleWorkedDurationMs = 12_000
		chat(message([x("intro")]), tool("A"), tool("B"), last)
		const lines = last.render(80)
		expect(text(lines)).not.toContain("THINKING_LABEL")
		expect(text(lines)).toContain("✻ Worked for 12s")
		expect(lines[0]).toContain("\x1b]133;A\x07")
	})

	describe("pending tools and the agent state", () => {
		afterEach(endSession)

		it("shows a pending tool as running while the agent works", async () => {
			settings.mode = "tools"
			await startSession(
				() => false,
				() => false,
			)
			const a = tool("A")
			chat(message([x("intro")]), a, tool("B", { running: true }))
			const out = text(a.render(80))
			expect(out).toContain("Working")
			expect(out).not.toContain("interrupted")
		})

		it("shows a pending tool as interrupted once the agent is idle", async () => {
			settings.mode = "tools"
			await startSession(
				() => false,
				() => true,
			)
			const a = tool("A")
			const b = tool("B", { running: true })
			chat(message([x("intro")]), a, b)
			const out = text(a.render(80))
			expect(out).toContain("Done · read 2 files · 1 interrupted call")
			expect(out).not.toContain("Working")
			expect(b.render(80)).toEqual([])
		})

		it("keeps a pending tool running when the idle check throws", async () => {
			settings.mode = "tools"
			await startSession(
				() => false,
				() => {
					throw new Error("stale context")
				},
			)
			const a = tool("A")
			chat(message([x("intro")]), a, tool("B", { running: true }))
			expect(text(a.render(80))).toContain("Working")
		})
	})

	it("a hidden message with only thinking and no worked line renders nothing", () => {
		settings.mode = "tools"
		const middle = message([th("between")])
		chat(message([x("intro")]), tool("A"), middle, tool("B"))
		expect(middle.render(80)).toEqual([])
	})

	it("a message without text owns the row and ends with it", async () => {
		await startIdleSession()
		settings.mode = "tools"
		const m = message([th("plan"), call("A"), call("B")])
		const a = tool("A")
		const b = tool("B")
		chat(message([x("intro")]), m, a, b)
		const lines = plain(m.render(80))
		expect(lines.join("\n")).not.toContain("THINKING_LABEL")
		expect(lines.filter((l) => l.trim() !== "").at(-1)).toMatch(/─|Done · read 2 files/)
		expect(lines.join("\n")).toContain("Done · read 2 files")
		expect(a.render(80)).toEqual([])
		expect(b.render(80)).toEqual([])
	})

	it("an interstitial message hidden in all mode renders nothing", () => {
		settings.mode = "all"
		const note = message([x("BETWEEN")], { stopReason: "toolUse" })
		chat(tool("A"), tool("B"), note, tool("C"), tool("D"))
		expect(note.render(80)).toEqual([])
	})

	it("ctrl+o open shows member headers without full output", async () => {
		await startIdleSession()
		settings.mode = "tools"
		const { parent } = typicalTurn()
		applyExpandStep({ level: "open" })
		const out = text(parent.render(80))
		expect(out).toContain("call-B")
		expect(out).toContain("call-E")
		expect(out.match(/Done · /g)).toHaveLength(2)
		expect(out).toContain("for full output")
		expect(out.match(/THINKING_LABEL/g)?.length).toBe(3)
		applyExpandStep({ level: "folded" })
	})

	it("a click on a folded row header opens only that row", () => {
		settings.mode = "tools"
		const { parent, tools } = typicalTurn()
		parent.render(80)
		const [a, , , d] = tools
		const header = plain(a.render(80)).findIndex((l: string) => l.includes("Done ·"))
		const result = a.handleMouse({ type: "click", button: "left", x: 2, y: header, width: 80, height: 10 })
		expect(result).toEqual({ handled: true })
		const out = text(parent.render(80))
		expect(out).toContain("call-B")
		expect(out).not.toContain("call-E")
		expect(d.render(80).length).toBeGreaterThan(0)
		// The click toggled a row, not a tool's full output.
		expect(a.expanded).toBe(false)
	})

	function withRows<T>(rows: number, run: () => T): T {
		const previous = process.stdout.rows
		process.stdout.rows = rows
		try {
			return run()
		} finally {
			process.stdout.rows = previous
		}
	}

	/** Only the footer reads the terminal height, so a throwing getter fails just that step. */
	function withFailingFooter<T>(run: () => T): T {
		const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows")
		Object.defineProperty(process.stdout, "rows", {
			configurable: true,
			get: () => {
				throw new Error("footer boom")
			},
		})
		try {
			return run()
		} finally {
			if (rows) Object.defineProperty(process.stdout, "rows", rows)
		}
	}

	function mouseAt(y: number, extra: Record<string, unknown> = {}): any {
		return { type: "click", button: "left", x: 2, y, width: 80, height: 100, ...extra }
	}

	function footerY(component: any, width = 80): number {
		const y = plain(component.render(width)).findIndex((line: string) => line.includes("▲ collapse"))
		expect(y).toBeGreaterThanOrEqual(0)
		return y
	}

	describe("tool-member footers", () => {
		function directToolRows() {
			const tools = [tool("A"), tool("B"), tool("C"), tool("D"), tool("E"), tool("F")]
			const parent = chat(...tools.slice(0, 3), message([x("BETWEEN_ROWS")]), ...tools.slice(3))
			return { parent, tools }
		}

		it("draws one footer after the final member of a long open tool row", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const parent = chat(tool("A"), tool("B"), tool("C"))
				const lines = plain(parent.render(80))
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				const footer = lines.findIndex((line) => line.includes("▲ collapse"))
				expect(footer).toBeGreaterThan(lines.findIndex((line) => line.includes("call-C")))
				expect(footer).toBeGreaterThan(lines.findIndex((line) => line.includes("result-C")))
			})
		})

		it("keeps short open and folded rows without a footer", () => {
			withRows(2, () => {
				settings.mode = "tools"
				const parent = chat(tool("A"), tool("B"), tool("C"))
				process.stdout.rows = 10_000
				applyExpandStep({ level: "open" })
				expect(text(parent.render(80))).not.toContain("▲ collapse")

				process.stdout.rows = 2
				applyExpandStep({ level: "folded" })
				resetFoldPlanCache()
				expect(text(parent.render(80))).not.toContain("▲ collapse")
			})
		})

		it("suppresses the footer in full output", async () => {
			const rows = process.stdout.rows
			process.stdout.rows = 2
			try {
				settings.mode = "tools"
				await startSession(() => true)
				applyExpandStep({ level: "open" })
				const parent = chat(tool("A"), tool("B"), tool("C"))
				expect(getWorkViewLevel()).toBe("open")
				expect(text(parent.render(80))).not.toContain("▲ collapse")
			} finally {
				process.stdout.rows = rows
				await endSession()
			}
		})

		it("places a footer for a row opened by an individual click", () => {
			withRows(2, () => {
				settings.mode = "tools"
				const { parent, tools } = directToolRows()
				parent.render(80)
				const first = tools[0]
				const header = plain(first.render(80)).findIndex((line: string) => line.includes("Done ·"))
				expect(first.handleMouse({ type: "click", button: "left", x: 2, y: header, width: 80, height: 10 })).toEqual({
					handled: true,
				})

				const lines = plain(parent.render(80))
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				const footer = lines.findIndex((line) => line.includes("▲ collapse"))
				expect(footer).toBeGreaterThan(lines.findIndex((line) => line.includes("result-C")))
				expect(text(lines)).not.toContain("call-F")
			})
		})

		it("matches the terminal-height boundary through the render patch", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const parent = chat(tool("A"), tool("B"), tool("C"))
				process.stdout.rows = 10_000
				const contentHeight = parent.render(80).length
				expect(contentHeight).toBeGreaterThan(0)

				process.stdout.rows = contentHeight
				resetFoldPlanCache()
				expect(text(parent.render(80))).not.toContain("▲ collapse")

				process.stdout.rows = contentHeight - 1
				resetFoldPlanCache()
				expect(text(parent.render(80))).toContain("▲ collapse")
			})
		})

		it.each([
			[1, false],
			[9, false],
			[10, true],
			[80, true],
		] as const)("draws the footer at width %i as a blank line and an unframed rule: %s", (width, shown) => {
			const lines = renderWorkRowFooter(width, renderTheme)
			expect(lines).toEqual(shown ? ["", formatRowFooterLine(width)] : [])
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
		})

		it("paints the footer rule dim, not in the row's stroke colour", () => {
			const calls: string[] = []
			const theme = {
				fg: (key: string, value: string) => {
					calls.push(key)
					return value
				},
			}
			renderWorkRowFooter(80, theme)
			expect(calls).toEqual(["dim"])
		})

		it("renders every direct tool exactly once while measuring a long open row", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const tools = [tool("A"), tool("B"), tool("C")]
				const renders = tools.map((child) => vi.spyOn(child, "render"))
				const parent = chat(...tools)
				expect(text(parent.render(80))).toContain("▲ collapse")
				for (const render of renders) expect(render).toHaveBeenCalledTimes(1)
			})
		})

		it("preserves one original render when footer processing fails for a normal member", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const c = tool("C")
				chat(tool("A"), tool("B"), c)
				const originalPartRenders = c.contentBox.children.map((part: Component) => vi.spyOn(part, "render"))
				const lines = withFailingFooter(() => c.render(80))
				for (const render of originalPartRenders) expect(render).toHaveBeenCalledTimes(1)
				expect(lines).toEqual(classicToolRender.call(c, 80))
				expect(text(lines)).not.toContain("▲ collapse")
			})
		})

		it("folds a footer row on left click without calling the member mouse handler", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const [a, b, c] = [tool("A"), tool("B"), tool("C")]
				const memberMouse = vi.fn()
				c.contentBox.handleMouse = memberMouse
				chat(a, b, c).render(80)
				expect(c.handleMouse(mouseAt(footerY(c)))).toEqual({ handled: true })
				expect(isRowOpen("A")).toBe(false)
				expect(memberMouse).not.toHaveBeenCalled()
			})
		})

		it("draws a blank line above the footer rule that does not fold the row", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const c = tool("C")
				chat(tool("A"), tool("B"), c).render(80)
				const y = footerY(c)
				expect(plain(c.render(80))[y - 1]).toBe("")
				c.handleMouse(mouseAt(y - 1))
				expect(isRowOpen("A")).toBe(true)
			})
		})

		it("folds the row from its footer rule, not the blank line, under a timestamp line", () => {
			installTranscriptTimestampAdapters()
			configureTranscriptTimestamps({ enabled: true, timezone: "UTC" })
			try {
				withRows(2, () => {
					settings.mode = "tools"
					applyExpandStep({ level: "open" })
					const c = tool("C")
					c.lastMessage = { timestamp: Date.parse("2026-11-23T13:04:05.000Z") }
					chat(tool("A"), tool("B"), c).render(80)
					const lines = plain(c.render(80))
					expect(lines[0]).toContain("tool completed")
					const y = footerY(c)
					c.handleMouse(mouseAt(y - 1, { height: lines.length }))
					expect(isRowOpen("A")).toBe(true)
					c.handleMouse(mouseAt(y, { height: lines.length }))
					expect(isRowOpen("A")).toBe(false)
				})
			} finally {
				configureTranscriptTimestamps({ enabled: false, timezone: "local" })
			}
		})

		it("folds only the first of two open rows when its footer is clicked", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const { parent, tools } = directToolRows()
				parent.render(80)
				expect(tools[2].handleMouse(mouseAt(footerY(tools[2])))).toEqual({ handled: true })
				const output = text(parent.render(80))
				expect(isRowOpen("A")).toBe(false)
				expect(isRowOpen("D")).toBe(true)
				expect(output).not.toContain("call-C")
				expect(output).toContain("call-F")
				expect(output.match(/▲ collapse/g)).toHaveLength(1)
			})
		})

		it("does not toggle a footer for press, non-left click, or pointer movement", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const c = tool("C")
				chat(tool("A"), tool("B"), c).render(80)
				const y = footerY(c)
				expect(c.handleMouse(mouseAt(y, { type: "press" }))).toBeUndefined()
				expect(c.handleMouse(mouseAt(y, { button: "right" }))).toBeUndefined()
				expect(c.handleMouse(mouseAt(y, { type: "move", button: "none" }))).toBeUndefined()
				expect(isRowOpen("A")).toBe(true)
			})
		})

		it("preserves forwarding and coordinate shifts for clicks outside a footer", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const [a, b, c] = [tool("A"), tool("B"), tool("C")]
				const ownerMouse = vi.fn()
				const memberMouse = vi.fn()
				a.contentBox.handleMouse = ownerMouse
				c.contentBox.handleMouse = memberMouse
				chat(a, b, c).render(80)

				c.handleMouse(mouseAt(0))
				expect(memberMouse).toHaveBeenLastCalledWith(expect.objectContaining({ y: 0 }))
				const memberLines = plain(c.render(80))
				c.handleMouse(mouseAt(1))
				expect(memberMouse).toHaveBeenLastCalledWith(expect.objectContaining({ y: 1 }))
				c.handleMouse(mouseAt(memberLines.length))
				// The existing tool handler clamps a click below its own content to
				// its result region; the grouping patch must not alter that behaviour.
				expect(memberMouse).toHaveBeenLastCalledWith(expect.objectContaining({ y: 1 }))

				const ownerCallY = plain(a.render(80)).findIndex((line: string) => line.includes("call-A"))
				const ownerHeaderHeight = ownerCallY
				a.handleMouse(mouseAt(ownerCallY))
				expect(ownerCallY - ownerHeaderHeight).toBe(0)
				expect(ownerMouse).toHaveBeenLastCalledWith(expect.objectContaining({ y: 1 }))
				expect(isRowOpen("A")).toBe(true)
			})
		})

		it("clears an old footer hit region after folding and rerendering", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const c = tool("C")
				const parent = chat(tool("A"), tool("B"), c)
				parent.render(80)
				const oldY = footerY(c)
				c.handleMouse(mouseAt(oldY))
				parent.render(80)
				expect(c.render(80)).toEqual([])
				c.handleMouse(mouseAt(oldY))
				expect(isRowOpen("A")).toBe(false)
			})
		})

		it("removes an invisible footer and its hit region after narrowing below 10", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const c = tool("C")
				chat(tool("A"), tool("B"), c).render(80)
				const oldY = footerY(c)
				const narrow = plain(c.render(9))
				expect(text(narrow)).not.toContain("▲ collapse")
				for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(9)
				c.handleMouse(mouseAt(oldY, { width: 9 }))
				expect(isRowOpen("A")).toBe(true)
			})
		})

		it("clears a stale footer after a render failure and returns the classic fallback", () => {
			withRows(2, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const a = tool("A")
				const b = tool("B")
				const c = tool("C")
				chat(a, b, c).render(80)
				const oldY = footerY(c)
				const fallback = withFailingFooter(() => c.render(80))
				expect(fallback).toEqual(classicToolRender.call(c, 80))
				c.handleMouse(mouseAt(oldY))
				expect(isRowOpen("A")).toBe(true)
			})
		})

		it("consumes a stale footer in full output and leaves no hit target afterward", async () => {
			const previous = process.stdout.rows
			process.stdout.rows = 2
			let full = false
			try {
				settings.mode = "tools"
				await startSession(() => full)
				applyExpandStep({ level: "open" })
				const c = tool("C")
				const parent = chat(tool("A"), tool("B"), c)
				parent.render(80)
				const oldY = footerY(c)
				full = true
				expect(c.handleMouse(mouseAt(oldY))).toEqual({ handled: true })
				expect(isRowOpen("A")).toBe(true)
				full = false
				c.handleMouse(mouseAt(oldY))
				expect(isRowOpen("A")).toBe(true)
				resetFoldPlanCache()
				expect(text(parent.render(80))).toContain("call-C")
			} finally {
				process.stdout.rows = previous
				await endSession()
			}
		})
	})

	describe("assistant-member footers", () => {
		function assistantOwnedRow() {
			const m = message([th("plan"), call("A"), call("B"), th("tail")])
			const a = tool("A")
			const b = tool("B")
			// Fold units enumerate a message's visible parts at its parent position.
			// Put the direct tools first so the trailing thought is the row's final member.
			const parent = chat(a, b, m)
			const owner = (m as any).contentContainer.children.findLast(
				(part: object) => messagePartKind(part) === "thinking",
			)
			const ownerMouse = vi.fn(() => ({ handled: true as const }))
			owner.handleMouse = ownerMouse
			return { m, parent, a, b, ownerMouse }
		}

		function messageBeforeToolsRow() {
			const m = message([th("plan"), call("A"), call("B"), th("tail")])
			const a = tool("A")
			const b = tool("B")
			const parent = chat(m, a, b)
			return { m, parent, a, b }
		}

		function fullyVisibleAssistantRow() {
			const a = tool("A")
			const b = tool("B")
			const m = message([th("tail")])
			const parent = chat(a, b, m)
			return { m, parent, a, b }
		}

		function openToolsMode(): void {
			settings.mode = "tools"
			applyExpandStep({ level: "open" })
		}

		it("lets trailing assistant thinking own the footer and folds through the assistant mouse path", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent, a, b, ownerMouse } = assistantOwnedRow()
				const parts = (m as any).contentContainer.children as Component[]
				const renders = parts.map((part) => vi.spyOn(part, "render"))

				const output = plain(parent.render(80))
				expect(output.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				const footer = output.findIndex((line) => line.includes("▲ collapse"))
				const assistantRow = output.findIndex((line) => line.includes("read 2 files"))
				const trailingThinking = output.findLastIndex((line) => line.includes("THINKING_LABEL"))
				expect(assistantRow).toBeGreaterThanOrEqual(0)
				expect(footer).toBeGreaterThan(assistantRow)
				expect(footer).toBeGreaterThan(trailingThinking)
				expect(text(a.render(80))).not.toContain("▲ collapse")
				expect(text(b.render(80))).not.toContain("▲ collapse")
				for (const render of renders) expect(render).toHaveBeenCalledTimes(1)

				const y = footerY(m)
				expect(m.handleMouse(mouseAt(y))).toEqual({ handled: true })
				expect(ownerMouse).not.toHaveBeenCalled()
				expect(isRowOpen("A")).toBe(false)
				expect(text(parent.render(80))).not.toContain("call-B")
			})
		})

		it("uses actual message-then-tools order for placement, complete height, and the B click path", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent, b } = messageBeforeToolsRow()
				const memberMouse = vi.fn()
				b.contentBox.handleMouse = memberMouse

				process.stdout.rows = 2
				const longOutput = plain(parent.render(80))
				expect(longOutput.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				expect(longOutput.findIndex((line) => line.includes("result-B"))).toBeGreaterThanOrEqual(0)
				expect(longOutput.findIndex((line) => line.includes("▲ collapse"))).toBeGreaterThan(
					longOutput.findIndex((line) => line.includes("result-B")),
				)

				process.stdout.rows = 10_000
				resetFoldPlanCache()
				const unfootered = plain(parent.render(80))
				const contentHeight = unfootered.length
				expect(text(unfootered)).not.toContain("▲ collapse")
				const assistantLines = plain(m.render(80))
				expect(assistantLines).toEqual(unfootered.slice(0, assistantLines.length))

				process.stdout.rows = contentHeight
				resetFoldPlanCache()
				expect(text(parent.render(80))).not.toContain("▲ collapse")

				process.stdout.rows = contentHeight - 1
				resetFoldPlanCache()
				const output = plain(parent.render(80))
				expect(output.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				expect(output.findIndex((line) => line.includes("▲ collapse"))).toBeGreaterThan(
					output.findIndex((line) => line.includes("result-B")),
				)
				expect(text(m.render(80))).not.toContain("▲ collapse")

				process.stdout.rows = 2
				resetFoldPlanCache()
				parent.render(80)
				const y = footerY(b)
				expect(b.handleMouse(mouseAt(y))).toEqual({ handled: true })
				expect(memberMouse).not.toHaveBeenCalled()
				expect(isRowOpen("A")).toBe(false)
				expect(text(parent.render(80))).not.toContain("call-B")
			})
		})

		it("records a fully visible assistant message instead of taking the unrelated all-visible early return", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent, a, b } = fullyVisibleAssistantRow()
				const output = plain(parent.render(80))
				expect(output.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				const footer = output.findIndex((line) => line.includes("▲ collapse"))
				const trailingThinking = output.findIndex((line) => line.includes("THINKING_LABEL"))
				expect(trailingThinking).toBeGreaterThanOrEqual(0)
				expect(footer).toBeGreaterThan(trailingThinking)
				expect(text(a.render(80))).not.toContain("▲ collapse")
				expect(text(b.render(80))).not.toContain("▲ collapse")
				expect(text(m.render(80))).toContain("▲ collapse")
			})
		})

		it("places the footer above answer text that follows the row in the same message", () => {
			withRows(2, () => {
				openToolsMode()
				const m = message([th("tail"), x("FINAL_ANSWER")])
				const answer = (m as any).contentContainer.children.find((part: object) => messagePartKind(part) === "text")
				const answerMouse = vi.fn(() => ({ handled: true as const }))
				answer.handleMouse = answerMouse
				const parent = chat(tool("A"), tool("B"), m)
				parent.render(80)

				const lines = plain(m.render(80))
				const lineOf = (label: string) => lines.findIndex((line) => line.includes(label))
				const footer = lineOf("▲ collapse")
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				expect(lineOf("THINKING_LABEL")).toBeGreaterThanOrEqual(0)
				expect(footer).toBeGreaterThan(lineOf("THINKING_LABEL"))
				expect(lineOf("FINAL_ANSWER")).toBeGreaterThan(footer)

				// The answer moved down by the footer, and its clicks must follow it.
				m.handleMouse(mouseAt(lineOf("FINAL_ANSWER"), { height: lines.length }))
				expect(answerMouse).toHaveBeenCalledWith(expect.objectContaining({ y: 0 }))
				expect(isRowOpen("A")).toBe(true)

				expect(m.handleMouse(mouseAt(footer, { height: lines.length }))).toEqual({ handled: true })
				expect(isRowOpen("A")).toBe(false)
				expect(text(parent.render(80))).toContain("FINAL_ANSWER")
			})
		})

		it("places the footer above the next row when one message ends a row and starts another", () => {
			withRows(2, () => {
				openToolsMode()
				// Pi's own renderer, the fallback of thinking-steps, draws one part per
				// thinking block. Thinking-steps merges them, so join two messages' parts.
				const m = message([x("NOTE"), th("plan"), call("C"), call("D")])
				const container = (m as any).contentContainer
				container.children = [...(message([th("tail")]) as any).contentContainer.children, ...container.children]
				const owner = container.children.findLast((part: object) => messagePartKind(part) === "thinking")
				const ownerMouse = vi.fn(() => ({ handled: true as const }))
				owner.handleMouse = ownerMouse
				chat(tool("A"), tool("B"), m, tool("C"), tool("D")).render(80)

				const lines = plain(m.render(80))
				const footer = lines.findIndex((line) => line.includes("▲ collapse"))
				const note = lines.findIndex((line) => line.includes("NOTE"))
				const nextRow = lines.findIndex((line) => line.includes("read 2 files"))
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				const tail = lines.findIndex((line) => line.includes("THINKING_LABEL"))
				expect(tail).toBeGreaterThanOrEqual(0)
				expect(footer).toBeGreaterThan(tail)
				expect(note).toBeGreaterThan(footer)
				expect(nextRow).toBeGreaterThan(note)

				const ownerLine = lines.findLastIndex((line) => line.includes("THINKING_LABEL"))
				m.handleMouse(mouseAt(ownerLine, { height: lines.length }))
				expect(ownerMouse).toHaveBeenCalledTimes(1)

				expect(m.handleMouse(mouseAt(footer, { height: lines.length }))).toEqual({ handled: true })
				expect(isRowOpen("A")).toBe(false)
				expect(isRowOpen("C")).toBe(true)
				const refolded = plain(m.render(80))
				const header = refolded.findIndex((line) => line.includes("read 2 files"))
				expect(m.handleMouse(mouseAt(header, { height: refolded.length }))).toEqual({ handled: true })
				expect(isRowOpen("C")).toBe(false)
			})
		})

		it("does not estimate heights when layout metadata is unavailable and still renders each part once", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent } = fullyVisibleAssistantRow()
				expect(text(parent.render(80))).toContain("▲ collapse")

				const container = (m as any).contentContainer
				const parts = container.children as Component[]
				const renders = parts.map((part) => vi.spyOn(part, "render"))
				// Warm the real width-60 render and its cache before hiding the layout.
				// Upstream Container.render itself returns this.childLines.lines, so a
				// no-op setter can only model unreadable metadata on a cached render.
				expect(text(m.render(60))).toContain("▲ collapse")
				Object.defineProperty(container, "childLines", {
					configurable: true,
					get: () => undefined,
					set: () => {},
				})
				let output: string[] = []
				expect(() => {
					output = plain(m.render(60))
				}).not.toThrow()
				expect(output.join("\n")).toContain("THINKING_LABEL")
				expect(output.join("\n")).not.toContain("▲ collapse")
				for (const render of renders) expect(render).toHaveBeenCalledTimes(1)
			})
		})

		it.each(["child identity", "width"] as const)("ignores stale layout metadata on %s mismatch", (mismatch) => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent } = fullyVisibleAssistantRow()
				expect(text(parent.render(80))).toContain("▲ collapse")

				const container = (m as any).contentContainer
				const layout = container.childLines
				expect(Array.isArray(layout?.parts)).toBe(true)
				container.childLines =
					mismatch === "width"
						? { ...layout, width: layout.width + 1 }
						: { ...layout, children: [...layout.children].reverse() }
				const output = text(m.render(80))
				expect(output).toContain("THINKING_LABEL")
				expect(output).not.toContain("▲ collapse")
			})
		})

		it("clears an assistant footer hit region after folding and rerendering", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent, ownerMouse } = assistantOwnedRow()
				parent.render(80)
				const oldY = footerY(m)
				expect(m.handleMouse(mouseAt(oldY))).toEqual({ handled: true })
				parent.render(80)
				expect(isRowOpen("A")).toBe(false)
				m.handleMouse(mouseAt(oldY))
				expect(isRowOpen("A")).toBe(false)
				expect(ownerMouse).not.toHaveBeenCalled()
			})
		})

		it("clears an assistant footer hit region after full output rerenders without it", async () => {
			const previous = process.stdout.rows
			process.stdout.rows = 2
			let full = false
			try {
				await startSession(() => full)
				openToolsMode()
				const { m, parent } = fullyVisibleAssistantRow()
				parent.render(80)
				const oldY = footerY(m)
				full = true
				resetFoldPlanCache()
				expect(text(m.render(80))).not.toContain("▲ collapse")
				m.handleMouse(mouseAt(oldY))
				expect(isRowOpen("A")).toBe(true)
				full = false
				resetFoldPlanCache()
				expect(text(parent.render(80))).toContain("call-B")
			} finally {
				process.stdout.rows = previous
				await endSession()
			}
		})

		it("clears an assistant footer hit region after narrowing below 10", () => {
			withRows(2, () => {
				openToolsMode()
				const { m, parent } = fullyVisibleAssistantRow()
				parent.render(80)
				const oldY = footerY(m)
				const narrow = plain(m.render(9))
				expect(narrow.join("\n")).not.toContain("▲ collapse")
				for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(9)
				m.handleMouse(mouseAt(oldY, { width: 9 }))
				expect(isRowOpen("A")).toBe(true)
			})
		})
	})

	describe("footers next to content that folding never hides", () => {
		const longLines = (label: string) => Array.from({ length: 40 }, (_, index) => `${label}_${index}`)

		/** Make the message's first part of this kind 40 lines high. */
		function grow(m: any, kind: "text" | "thinking", label: string): void {
			const part = m.contentContainer.children.find((child: object) => messagePartKind(child) === kind)
			part.render = () => longLines(label)
		}

		it("keeps a short open row without a footer while a long answer streams below it", () => {
			withRows(30, () => {
				settings.mode = "all"
				setQuietWorkOverrideForTest(true)
				applyExpandStep({ level: "open" })
				const answer = message([x("ANSWER")])
				grow(answer, "text", "ANSWER")
				const output = text(chat(message([call("A")]), tool("A"), answer).render(80))
				expect(output).toContain("result-A")
				expect(output).toContain("ANSWER_39")
				expect(output).not.toContain("▲ collapse")
			})
		})

		it("keeps a short open row without a footer below long shown thinking", () => {
			withRows(30, () => {
				settings.mode = "all"
				setQuietWorkOverrideForTest(true)
				applyExpandStep({ level: "open" })
				const thinking = message([th("plan"), call("A")])
				// The fixture builds hidden thinking; ctrl+t shows it.
				for (const part of (thinking as any).contentContainer.children)
					if (messagePartKind(part) === "thinking") tagThinkingPart(part, { collapsed: false, label: false })
				grow(thinking, "thinking", "THOUGHT")
				const output = text(chat(thinking, tool("A")).render(80))
				expect(output).toContain("THOUGHT_39")
				expect(output).toContain("result-A")
				expect(output).not.toContain("▲ collapse")
			})
		})

		function tallTool(id: string, opts: { running?: boolean } = {}): any {
			const tall = tool(id, opts)
			tall.contentBox.children[1].render = () => longLines(`OUT_${id}`)
			return tall
		}

		it("keeps a short open row without a footer while a running tool shows long output", () => {
			withRows(30, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const output = text(chat(tool("A"), tallTool("B", { running: true })).render(80))
				expect(output).toContain("result-A")
				expect(output).toContain("OUT_B_39")
				expect(output).not.toContain("▲ collapse")
			})
		})

		it("draws the footer of a long row above a tool that still runs", () => {
			withRows(30, () => {
				settings.mode = "tools"
				applyExpandStep({ level: "open" })
				const a = tallTool("A")
				const parent = chat(a, tool("B", { running: true }))
				const lines = plain(parent.render(80))
				const lineOf = (label: string) => lines.findIndex((line) => line.includes(label))
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				expect(lineOf("▲ collapse")).toBeGreaterThan(lineOf("OUT_A_39"))
				expect(lineOf("call-B")).toBeGreaterThan(lineOf("▲ collapse"))
				expect(a.handleMouse(mouseAt(footerY(a)))).toEqual({ handled: true })
				const folded = text(parent.render(80))
				expect(folded).not.toContain("OUT_A_39")
				expect(folded).toContain("call-B")
			})
		})

		it("draws the footer of a long quiet-work row above the live note", () => {
			withRows(2, () => {
				settings.mode = "all"
				setQuietWorkOverrideForTest(true)
				applyExpandStep({ level: "open" })
				const a = tool("A")
				const parent = chat(message([call("A")]), a, message([x("LIVE_NOTE")]))
				const lines = plain(parent.render(80))
				const lineOf = (label: string) => lines.findIndex((line) => line.includes(label))
				expect(lines.filter((line) => line.includes("▲ collapse"))).toHaveLength(1)
				expect(lineOf("▲ collapse")).toBeGreaterThan(lineOf("result-A"))
				expect(lineOf("LIVE_NOTE")).toBeGreaterThan(lineOf("▲ collapse"))
				expect(a.handleMouse(mouseAt(footerY(a)))).toEqual({ handled: true })
				expect(isRowOpen("A")).toBe(false)
				expect(text(parent.render(80))).toContain("LIVE_NOTE")
			})
		})
	})

	it.each([
		["regular", false],
		["fullscreen", true],
	] as const)("in the %s TUI a long open row shows a footer: %s", (uiMode, shown) => {
		withRows(2, () => {
			settings.mode = "tools"
			applyExpandStep({ level: "open" })
			const tools = [tool("A"), tool("B")]
			for (const child of tools) child.ui = { ...child.ui, mode: uiMode }
			const output = text(chat(...tools).render(80))
			expect(output).toContain("result-B")
			expect(output.includes("▲ collapse")).toBe(shown)
		})
	})

	it("a member expanded by a click does not make the row hint say collapse", async () => {
		settings.mode = "tools"
		await startSession(() => false)
		try {
			const { parent, tools } = typicalTurn()
			applyExpandStep({ level: "open" })
			tools[0].setExpanded(true)
			const out = text(parent.render(80))
			expect(out).toContain("for full output")
			expect(out).not.toContain("to collapse")
		} finally {
			applyExpandStep({ level: "folded" })
			await endSession()
		}
	})

	it("the row hint says collapse when full output is on for the session", async () => {
		settings.mode = "tools"
		await startSession(() => true)
		try {
			const { parent } = typicalTurn()
			applyExpandStep({ level: "full" })
			expect(text(parent.render(80))).toContain("to collapse")
		} finally {
			applyExpandStep({ level: "folded" })
			await endSession()
		}
	})

	it("a click below the header of an open row goes to the tool itself", () => {
		settings.mode = "tools"
		const { parent, tools } = typicalTurn()
		applyExpandStep({ level: "open" })
		parent.render(80)
		const a = tools[0]
		const rowHeight = plain(a.render(80)).findIndex((l: string) => l.includes("call-A"))
		a.handleMouse({ type: "click", button: "left", x: 2, y: rowHeight, width: 80, height: 20 })
		// Still open: the click did not toggle the row.
		expect(text(parent.render(80))).toContain("call-B")
		applyExpandStep({ level: "folded" })
	})

	it("press and move events on the header are not swallowed as clicks", () => {
		settings.mode = "tools"
		const { parent, tools } = typicalTurn()
		parent.render(80)
		const a = tools[0]
		const header = plain(a.render(80)).findIndex((l: string) => l.includes("Done ·"))
		expect(a.handleMouse({ type: "press", button: "left", x: 2, y: header, width: 80, height: 10 })).toBeUndefined()
		expect(text(parent.render(80))).not.toContain("call-B")
	})

	it("a failed tool shows as a count on the folded row", () => {
		settings.mode = "tools"
		const parent = chat(tool("A"), tool("B", { failed: true }), tool("C"))
		const out = text(parent.render(80))
		expect(out).toContain("1 failed call")
		expect(out).not.toContain("call-B")
	})

	it("a running tool at the tail keeps its live output under the row", () => {
		settings.mode = "tools"
		const parent = chat(tool("A"), tool("B"), tool("C", { running: true }))
		const out = text(parent.render(80))
		expect(out).toContain("Working")
		expect(out).toContain("call-C")
		expect(out).not.toContain("call-B")
	})

	it("decision tools never fold", async () => {
		await startIdleSession()
		settings.mode = "all"
		const plan = tool("P")
		plan.toolName = "submit_plan"
		const parent = chat(tool("A"), tool("B"), plan, tool("C"), tool("D"))
		const out = text(parent.render(80))
		expect(out).toContain("call-P")
		expect(out.match(/Done · /g)).toHaveLength(2)
	})

	it("falls back to the classic render when the fold path throws", () => {
		settings.mode = "tools"
		const a = tool("A")
		const b = tool("B")
		// Row text reads the tool args; a throwing getter breaks only the row.
		Object.defineProperty(b, "args", {
			get() {
				throw new Error("boom")
			},
		})
		chat(a, b)
		expect(a.render(80)).toEqual(classicToolRender.call(a, 80))
	})

	it("shows the thinking of a streaming message after finished tools, and folds it once streaming ends", async () => {
		let idle = false
		await startSession(
			() => false,
			() => idle,
		)
		settings.mode = "tools"
		const msg = assistantMessage([th("live thought")])
		const live = messageOf(msg)
		live.updateContent(msg, true)
		const parent = chat(message([x("intro")]), tool("A"), tool("B"), live)
		const streaming = text(parent.render(80))
		expect(streaming).toContain("Working… · read 2 files")
		expect(text(live.render(80))).toContain("THINKING_LABEL")

		live.updateContent(msg, false)
		idle = true
		resetFoldPlanCache()
		expect(text(parent.render(80))).toContain("Done · read 2 files")
		expect(live.render(80)).toEqual([])
	})

	describe("full output from the session flag", () => {
		afterEach(async () => {
			applyExpandStep({ level: "folded" })
			await endSession()
		})

		it("opens rows and says collapse when the session starts with full output on", async () => {
			settings.mode = "tools"
			await startSession(() => true)
			expect(getWorkViewLevel()).toBe("folded")
			const { parent } = typicalTurn()
			const out = text(parent.render(80))
			expect(out).toContain("call-B")
			expect(out).toContain("call-E")
			expect(out).toContain("to collapse")
			expect(out).not.toContain("to expand")
		})

		it("follows a dialog that flips full output with no event", async () => {
			settings.mode = "tools"
			let full = false
			await startSession(() => full)
			const { parent } = typicalTurn()
			let out = text(parent.render(80))
			expect(out).not.toContain("call-B")
			expect(out).toContain("to expand")

			full = true
			resetFoldPlanCache()
			out = text(parent.render(80))
			expect(out).toContain("call-B")
			expect(out).toContain("to collapse")

			full = false
			resetFoldPlanCache()
			out = text(parent.render(80))
			expect(out).not.toContain("call-B")
			expect(out).toContain("to expand")
		})

		it("keeps rows open on a header click and stores no override", async () => {
			settings.mode = "tools"
			let full = true
			await startSession(() => full)
			const { parent, tools } = typicalTurn()
			parent.render(80)
			const a = tools[0]
			const header = plain(a.render(80)).findIndex((l: string) => l.includes("Done ·"))
			expect(header).toBeGreaterThanOrEqual(0)
			const result = a.handleMouse({ type: "click", button: "left", x: 2, y: header, width: 80, height: 10 })
			// Consumed, so the tool below does not get a click aimed at the header.
			expect(result).toEqual({ handled: true })
			expect(text(parent.render(80))).toContain("call-B")
			expect(isRowOpen("A")).toBe(false)

			// With full output off again the row is folded: the click left nothing behind.
			full = false
			resetFoldPlanCache()
			expect(text(parent.render(80))).not.toContain("call-B")
		})
	})

	describe("clicks under an open row owned by a message", () => {
		function ownedRow() {
			const m = message([x("NOTE"), th("plan"), call("A"), call("B")])
			const parent = chat(message([x("intro")]), m, tool("A"), tool("B"))
			const owner = (m as any).contentContainer.children.find((part: object) => messagePartKind(part) === "thinking")
			const spy = vi.fn(() => ({ handled: true as const }))
			owner.handleMouse = spy
			return { m, parent, owner, spy }
		}

		afterEach(() => applyExpandStep({ level: "folded" }))

		it("sends a click on the owner's lines to the owner with a shifted y", () => {
			settings.mode = "tools"
			applyExpandStep({ level: "open" })
			const { m, parent, owner, spy } = ownedRow()
			parent.render(80)
			const lines = m.render(80)
			const selfLines = owner.render(80)
			expect(selfLines.length).toBeGreaterThan(0)
			const selfStart = lines.length - selfLines.length
			const click = { type: "click", button: "left", x: 2, y: selfStart, width: 80, height: lines.length } as const
			expect(m.handleMouse(click as any)).toEqual({ handled: true })
			expect(spy).toHaveBeenCalledTimes(1)
			expect(spy).toHaveBeenCalledWith(expect.objectContaining({ y: 0, height: selfLines.length }))
			// The row stays open: the click went to the part, not the header.
			expect(text(m.render(80))).toContain("THINKING_LABEL")
		})

		it("still toggles the row on a header click", async () => {
			await startIdleSession()
			settings.mode = "tools"
			applyExpandStep({ level: "open" })
			const { m, parent, spy } = ownedRow()
			parent.render(80)
			const header = plain(m.render(80)).findIndex((l) => l.includes("Done ·"))
			expect(header).toBeGreaterThan(0)
			const click = { type: "click", button: "left", x: 2, y: header, width: 80, height: 20 } as const
			expect(m.handleMouse(click as any)).toEqual({ handled: true })
			expect(spy).not.toHaveBeenCalled()
			expect(text(m.render(80))).not.toContain("THINKING_LABEL")
		})

		it("does not send clicks above the row or below the owner to the owner", () => {
			settings.mode = "tools"
			applyExpandStep({ level: "open" })
			const { m, parent, spy } = ownedRow()
			parent.render(80)
			const lines = m.render(80)
			const above = { type: "click", button: "left", x: 2, y: 0, width: 80, height: lines.length } as const
			expect(m.handleMouse(above as any)).toBeUndefined()
			const below = { ...above, y: lines.length }
			expect(m.handleMouse(below as any)).toBeUndefined()
			expect(spy).not.toHaveBeenCalled()
		})

		it("sends nothing to the owner while the row is folded", () => {
			settings.mode = "tools"
			const { m, parent, spy } = ownedRow()
			parent.render(80)
			const lines = m.render(80)
			for (let y = 0; y < lines.length + 2; y++) {
				m.handleMouse({ type: "press", button: "left", x: 2, y, width: 80, height: lines.length } as any)
			}
			expect(spy).not.toHaveBeenCalled()
		})
	})

	describe("tools that draw their own shell", () => {
		function selfShell(id: string): any {
			const fake = tool(id)
			fake.toolDefinition = { name: "read", renderShell: "self" }
			fake.selfRenderContainer = { render: () => [`self-${id}`], invalidate: () => {} }
			fake.imageComponents = []
			fake.imageSpacers = []
			return fake
		}

		it("draws only the folded row when it owns the row", async () => {
			await startIdleSession()
			settings.mode = "tools"
			const a = selfShell("A")
			expect(a.getRenderShell()).toBe("self")
			chat(a, tool("B"))
			const out = text(a.render(80))
			expect(out).toContain("Done · read 2 files")
			expect(out).not.toContain("self-A")
		})

		it("renders nothing as a hidden member", () => {
			settings.mode = "tools"
			const b = selfShell("B")
			chat(tool("A"), b)
			expect(b.render(80)).toEqual([])
		})
	})

	it("keeps the filtered children array stable so the message render cache hits", () => {
		settings.mode = "tools"
		const { m3, parent } = typicalTurn()
		parent.render(80)
		const first = m3.render(80)
		resetFoldPlanCache()
		expect(m3.render(80)).toBe(first)
	})

	/** A finished read with one image, in the fullscreen preview environment:
	 * side-chat host, kitty protocol and the real read renderer. */
	function readImageEnvironment(): {
		component: ToolExecutionComponent
		write: ReturnType<typeof vi.fn>
		restore: () => Promise<void>
	} {
		const capabilities: TerminalCapabilities = { ...getCapabilities() }
		const { host } = createSideChatHost()
		const write = vi.fn()
		Object.assign(host.ui.terminal, { write })
		getSideChatHostMock.mockReturnValue(host)
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false })
		const rendering = createExtensionApi()
		toolRenderingExtension(rendering.api)
		const component = createReadImageComponent(rendering, { path: "shot.png" })
		return {
			component,
			write,
			restore: async () => {
				getSideChatHostMock.mockReset()
				setCapabilities(capabilities)
				vi.restoreAllMocks()
				await endSession()
			},
		}
	}

	function imageWidth(output: string): number {
		return Number(/\bc=(\d+)/.exec(output)?.[1])
	}

	function mouseEvent(type: "move" | "click", x: number, y: number, height: number): TuiMouseEvent {
		return {
			type,
			button: type === "click" ? "left" : "none",
			x,
			y,
			screenX: x,
			screenY: y,
			width: 100,
			height,
			shift: false,
			alt: false,
			ctrl: false,
		}
	}

	it("keeps hover and clicks working on the read gallery after fold and reopen", async () => {
		const { component, write, restore } = readImageEnvironment()
		try {
			settings.mode = "tools"
			setQuietWorkOverrideForTest(true)
			await startIdleSession()
			chat(component)

			// Open row: the classic render fills the tool cache, gallery and all.
			applyExpandStep({ level: "open" })
			const open = component.render(100).join("\n")
			expect(open).toContain("Image loaded")
			const smallWidth = imageWidth(open)
			expect(smallWidth).toBeGreaterThan(0)

			// Folded row: the gallery moves under the row, in row coordinates.
			applyExpandStep({ level: "folded" })
			resetFoldPlanCache()
			const folded = component.render(100).join("\n")
			expect(folded).toContain("read 1 file")
			expect(folded).toContain("╭")
			expect(folded).not.toContain("Image loaded")

			// Reopen: the classic render comes back from the cache, so its own
			// gallery regions — not the folded ones — must take hover and clicks.
			applyExpandStep({ level: "open" })
			resetFoldPlanCache()
			const theme = liveTheme()
			if (!theme) throw new Error("preview theme missing")
			vi.spyOn(theme, "fg").mockImplementation((role, value) => `<${role}>${value}</${role}>`)
			const lines = component.render(100)
			const bottom = lines.findIndex((line) => line.includes("╰"))
			expect(bottom).toBeGreaterThanOrEqual(0)
			component.handleMouse(mouseEvent("move", 1, bottom, lines.length))
			expect(write).toHaveBeenCalledWith("\x1b]22;pointer\x07\x1b]22;hand2\x07")
			expect(component.render(100).join("\n")).toContain("<accent>╰")
			expect(component.handleMouse(mouseEvent("click", 1, bottom, lines.length))).toEqual({ handled: true })
			expect(imageWidth(component.render(100).join("\n"))).toBeGreaterThan(smallWidth)
			expect(Reflect.get(component, "expanded")).toBe(false)

			// Fold again: the enlarged image follows into the folded row, where
			// another click shrinks it.
			applyExpandStep({ level: "folded" })
			resetFoldPlanCache()
			let refolded = component.render(100)
			const frame = refolded.findIndex((line) => line.includes("╭"))
			expect(frame).toBeGreaterThanOrEqual(0)
			expect(component.handleMouse(mouseEvent("click", 1, frame, refolded.length))).toEqual({ handled: true })
			refolded = component.render(100)
			expect(imageWidth(refolded.join("\n"))).toBe(smallWidth)

			// The blank space right of the small frame keeps neither the opened
			// view's hand pointer nor its clicks.
			clearUserImagePreviewHover(false)
			write.mockClear()
			for (let row = frame + 1; row < frame + 4; row++) {
				component.handleMouse(mouseEvent("move", 60, row, refolded.length))
			}
			expect(write).not.toHaveBeenCalled()
			component.handleMouse(mouseEvent("click", 60, frame + 3, refolded.length))
			expect(imageWidth(component.render(100).join("\n"))).toBe(smallWidth)
		} finally {
			applyExpandStep({ level: "folded" })
			await restore()
		}
	})

	it("clicks the folded gallery of a row with a live owner without opening it", async () => {
		const { component, restore } = readImageEnvironment()
		try {
			settings.mode = "tools"
			setQuietWorkOverrideForTest(false)
			await startSession(
				() => false,
				() => false,
			)
			const owner = tool("owner", { running: true })
			// A tall clickable region in the owner's classic output: a click on the
			// row's padding must not fall through to it at shifted-wrong coordinates.
			const clickable = {
				render: () => Array.from({ length: 24 }, (_, row) => `padding-${row}`),
				invalidate: () => {},
				handleMouse: () => ({ handled: true }),
			}
			owner.contentBox.children = [...owner.contentBox.children, clickable]
			chat(owner, component)

			// Folded row with a live owner: the row box, its gallery, then the
			// owner's own running output below them.
			const lines: string[] = owner.render(100)
			const out = lines.join("\n")
			expect(out).toContain("reading 1 file")
			expect(out).toContain("result-owner")
			const frame = lines.findIndex((line) => line.includes("╭"))
			const smallWidth = imageWidth(out)
			expect(frame).toBeGreaterThanOrEqual(0)
			expect(smallWidth).toBeGreaterThan(0)

			expect(owner.handleMouse(mouseEvent("click", 1, frame, lines.length))).toEqual({ handled: true })
			const after = owner.render(100).join("\n")
			expect(imageWidth(after)).toBeGreaterThan(smallWidth)
			// The row stays folded: the read's classic result never shows.
			expect(after).not.toContain("Image loaded")
			expect(after).toContain("reading 1 file")

			expect(owner.handleMouse(mouseEvent("click", 60, frame - 1, lines.length))).toBeUndefined()
		} finally {
			await restore()
		}
	})

	it("draws and clicks the folded gallery of an assistant-owned row", async () => {
		const { component, restore } = readImageEnvironment()
		try {
			settings.mode = "tools"
			setQuietWorkOverrideForTest(true)
			await startIdleSession()
			const owner = message([th("plan"), call("read-image")])
			chat(message([x("intro")]), owner, component)

			// The assistant's render draws the row and, under it, the read gallery.
			const lines = owner.render(100)
			const out = lines.join("\n")
			expect(out).toContain("read 1 file")
			expect(out).not.toContain("Image loaded")
			const frame = lines.findIndex((line) => line.includes("╭"))
			const smallWidth = imageWidth(out)
			expect(frame).toBeGreaterThanOrEqual(0)
			expect(smallWidth).toBeGreaterThan(0)

			// A click on the frame enlarges the image; the row stays folded.
			expect(owner.handleMouse(mouseEvent("click", 1, frame, lines.length))).toEqual({ handled: true })
			const enlarged = owner.render(100).join("\n")
			expect(imageWidth(enlarged)).toBeGreaterThan(smallWidth)
			expect(enlarged).not.toContain("Image loaded")
			expect(enlarged).toContain("read 1 file")

			// A second click shrinks it again.
			const enlargedLines = owner.render(100)
			const enlargedFrame = enlargedLines.findIndex((line) => line.includes("╭"))
			expect(owner.handleMouse(mouseEvent("click", 1, enlargedFrame, enlargedLines.length))).toEqual({ handled: true })
			expect(imageWidth(owner.render(100).join("\n"))).toBe(smallWidth)
		} finally {
			await restore()
		}
	})
})
