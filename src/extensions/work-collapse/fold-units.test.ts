import type { AssistantMessage } from "@earendil-works/pi-ai"
import {
	AssistantMessageComponent,
	initTheme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent"
import { ProcessTerminal, Spacer, Text, TuiAltScreen, TuiMainScreen } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createAssistantEntry } from "../__mocks__/session-entries.js"
import promptEnrichmentExtension from "../prompt-construction/prompt-enrichment.js"
import {
	collectFoldUnits,
	getFoldPlan,
	invalidateFoldPlans,
	lastFrameHadCurrentTurnRow,
	markSeparateRun,
	resetFoldPlanCache,
} from "./fold-units.js"
import { tagMessagePart, tagThinkingPart } from "./message-parts.js"

const tool = (id: string, extra: Record<string, unknown> = {}) => ({
	toolName: "read",
	toolCallId: id,
	args: {},
	isPartial: false,
	...extra,
})

function assistant(children: object[], isStreaming?: boolean, stopReason?: unknown, content: object[] = []) {
	return { lastMessage: { role: "assistant", stopReason, content }, contentContainer: { children }, isStreaming }
}

const closed = () => false

afterEach(() => resetFoldPlanCache())

describe("collectFoldUnits", () => {
	it("marks a web_fetch as failed only when its text starts with the fetch error prefix", () => {
		const text = (value: string) => ({ content: [{ type: "text", text: value }] })
		const fetchFailed = tool("a", { toolName: "web_fetch", result: text("Error: getaddrinfo ENOTFOUND x.invalid") })
		const fetchOk = tool("b", { toolName: "web_fetch", result: text("# Page\nError: quoted in the body") })
		const fetchEmpty = tool("c", { toolName: "web_fetch", result: { content: [] } })
		const otherTool = tool("d", { result: text("Error: only web_fetch reports failures as text") })
		const failedFlags = collectFoldUnits([fetchFailed, fetchOk, fetchEmpty, otherTool], false).map(
			(unit) => unit.kind === "tool" && unit.failed,
		)
		expect(failedFlags).toEqual([true, false, false, false])
	})

	it("skips spacers", () => {
		expect(collectFoldUnits([new Spacer(1)], false)).toEqual([])
	})

	it("maps a tool with its key, running and failed state", () => {
		const done = tool("a")
		const running = tool("b", { isPartial: true })
		const failed = tool("c", { result: { isError: true } })
		expect(collectFoldUnits([done, running, failed], false)).toEqual([
			{ kind: "tool", ref: done, key: "a", running: false, failed: false, interrupted: false },
			{ kind: "tool", ref: running, key: "b", running: true, failed: false, interrupted: false },
			{ kind: "tool", ref: failed, key: "c", running: false, failed: true, interrupted: false },
		])
	})

	it("marks a pending tool as interrupted, not running, when the agent is idle", () => {
		const done = tool("a")
		const pending = tool("b", { isPartial: true })
		expect(collectFoldUnits([done, pending], true)).toEqual([
			{ kind: "tool", ref: done, key: "a", running: false, failed: false, interrupted: false },
			{ kind: "tool", ref: pending, key: "b", running: false, failed: false, interrupted: true },
		])
	})

	it("maps a user prompt to a breaker that starts a turn", () => {
		const prompt = new UserMessageComponent("hi")
		expect(collectFoldUnits([prompt], false)).toEqual([{ kind: "breaker", ref: prompt, turnStart: true }])
	})

	it("skips tools that render no block, so todos never count", () => {
		expect(collectFoldUnits([tool("a", { toolName: "write_todos" })], false)).toEqual([])
		expect(collectFoldUnits([tool("a", { toolName: "Write_Todos" })], false)).toEqual([])
	})

	it("maps a user-decision tool to a breaker", () => {
		const plan = tool("p", { toolName: "submit_plan" })
		expect(collectFoldUnits([plan], false)).toEqual([{ kind: "breaker", ref: plan, decision: true }])
	})

	it("splits an assistant message into its tagged parts", () => {
		const lead = tagMessagePart(new Spacer(1), "spacer")
		const thinking = tagMessagePart(new Text("t", 0, 0), "thinking")
		const text = tagMessagePart(new Text("x", 0, 0), "text")
		const status = tagMessagePart(new Text("aborted", 0, 0), "status")
		expect(collectFoldUnits([assistant([lead, thinking, text, status])], false)).toEqual([
			{ kind: "thinking", ref: thinking, live: false },
			{ kind: "text", ref: text, live: false },
			{ kind: "breaker", ref: status },
		])
	})

	it("maps a status part to a breaker so it splits the work around it", () => {
		const status = tagMessagePart(new Text("aborted", 0, 0), "status")
		const units = collectFoldUnits([tool("a"), tool("b"), assistant([status]), tool("c"), tool("d")], false)
		expect(units.map((u) => u.kind)).toEqual(["tool", "tool", "breaker", "tool", "tool"])
		expect(units[2]?.ref).toBe(status)
	})

	it("marks every part of a streaming message as live", () => {
		const thinking = tagMessagePart(new Text("t", 0, 0), "thinking")
		const text = tagMessagePart(new Text("x", 0, 0), "text")
		expect(collectFoldUnits([assistant([thinking, text], true)], false)).toEqual([
			{ kind: "thinking", ref: thinking, live: true },
			{ kind: "text", ref: text, live: true },
		])
	})

	it("copies thinking info into the unit", () => {
		const label = tagThinkingPart(new Text("Thought for 3s", 0, 0), {
			collapsed: true,
			label: true,
			startedAt: 1_000,
			endedAt: 4_000,
		})
		const gap = tagThinkingPart(new Spacer(1), { collapsed: true, label: false })
		expect(collectFoldUnits([assistant([label, gap])], false)).toEqual([
			{ kind: "thinking", ref: label, live: false, collapsed: true, label: true, startedAt: 1_000, endedAt: 4_000 },
			{ kind: "thinking", ref: gap, live: false, collapsed: true, label: false },
		])
	})

	it("parts without thinking info give a plain thinking unit", () => {
		const thinking = tagMessagePart(new Text("t", 0, 0), "thinking")
		const [unit] = collectFoldUnits([assistant([thinking])], false)
		expect(unit).toStrictEqual({ kind: "thinking", ref: thinking, live: false })
	})

	it("treats only a strict true streaming flag as live", () => {
		const thinking = tagMessagePart(new Text("t", 0, 0), "thinking")
		expect(collectFoldUnits([assistant([thinking], false)], false)).toEqual([
			{ kind: "thinking", ref: thinking, live: false },
		])
		expect(collectFoldUnits([assistant([thinking])], false)).toEqual([{ kind: "thinking", ref: thinking, live: false }])
	})

	it("maps anything else to a breaker", () => {
		const notice = new Text("cache miss", 0, 0)
		expect(collectFoldUnits([notice], false)).toEqual([{ kind: "breaker", ref: notice }])
	})
})

describe("collectFoldUnits run-end boundaries", () => {
	const text = () => tagMessagePart(new Text("answer", 0, 0), "text")

	it("adds a message breaker after finished text from a stopped run", () => {
		const part = text()
		const message = assistant([part], false, "stop")
		expect(collectFoldUnits([message], false)).toEqual([
			{ kind: "text", ref: part, live: false },
			{ kind: "breaker", ref: message },
		])
	})

	it("adds no run-end breaker for stop with tool calls", () => {
		const part = text()
		const message = assistant([part], false, "stop", [{ type: "toolCall" }])
		expect(collectFoldUnits([message], false)).toEqual([{ kind: "text", ref: part, live: false }])
	})

	it.each(["toolUse", "error", "length", "aborted"])("adds no run-end breaker after a %s message", (stopReason) => {
		const part = text()
		expect(collectFoldUnits([assistant([part], false, stopReason)], false)).toEqual([
			{ kind: "text", ref: part, live: false },
		])
	})

	it.each([
		["streaming", true, "stop"],
		["without a stop reason", false, undefined],
	])("adds no run-end breaker to a %s message", (_name, streaming, stopReason) => {
		const part = text()
		expect(collectFoldUnits([assistant([part], streaming, stopReason)], false)).toEqual([
			{ kind: "text", ref: part, live: streaming },
		])
	})

	it("adds no run-end breaker after a thinking-only message", () => {
		const thinking = tagMessagePart(new Text("thought", 0, 0), "thinking")
		expect(collectFoldUnits([assistant([thinking], false, "stop")], false)).toEqual([
			{ kind: "thinking", ref: thinking, live: false },
		])
	})

	it("adds no breaker after real <done></done> suppression leaves no text part", async () => {
		initTheme("default")
		const shared = createExtensionApi()
		promptEnrichmentExtension(() => [])(shared.api)
		const message = createAssistantEntry([{ type: "text", text: "<done></done>" }], { stopReason: "stop" }).message
		const ctx = createContext()
		await shared.emit("tool_execution_start", {}, ctx)
		await shared.emit("input", { source: "user" }, ctx)
		await shared.emit(
			"turn_end",
			{ message: { ...message, content: [{ type: "text", text: "I will delegate this." }] } },
			ctx,
		)
		await shared.emit(
			"message_update",
			{
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "<done></done>", partial: message },
			},
			ctx,
		)
		const [result] = await shared.emit("message_end", { message }, ctx)
		const suppressed = (result as { message: AssistantMessage }).message
		expect(suppressed.content).toEqual([])
		const component = new AssistantMessageComponent(suppressed, false)
		expect(collectFoldUnits([component], false)).toEqual([])
	})
})

describe("getFoldPlan", () => {
	it("returns the same plan within one tick and a fresh one after", async () => {
		const children = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false, false)
		expect(getFoldPlan({ children }, "tools", closed, false, false)).toBe(first)
		await Promise.resolve()
		expect(getFoldPlan({ children }, "tools", closed, false, false)).not.toBe(first)
	})

	// Every component asks on every frame, so a scan here makes a frame O(n²).
	it("does not read the transcript again when the plan is cached", () => {
		let reads = 0
		const children = new Proxy<object[]>([assistant([]), assistant([])], {
			get(target, key, receiver) {
				if (key !== "length") reads++
				return Reflect.get(target, key, receiver)
			},
		})
		getFoldPlan({ children }, "all", closed, true, true)
		expect(reads).toBeGreaterThan(0)
		reads = 0
		getFoldPlan({ children }, "all", closed, true, true)
		expect(reads).toBe(0)
	})

	it("recomputes when the mode or the child count changes", () => {
		const children: object[] = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false, false)
		expect(getFoldPlan({ children }, "all", closed, false, false)).not.toBe(first)
		const before = getFoldPlan({ children }, "tools", closed, false, false)
		children.push(tool("c"))
		const after = getFoldPlan({ children }, "tools", closed, false, false)
		expect(after).not.toBe(before)
		expect(after.segments[0]?.tools).toHaveLength(3)
	})

	it("reports whether the last frame had a row", async () => {
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
		getFoldPlan({ children: [tool("a"), tool("b")] }, "tools", closed, false, false)
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
		await Promise.resolve()
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
		resetFoldPlanCache()
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("recomputes when the agent goes idle", () => {
		const children = [tool("a"), tool("b", { isPartial: true })]
		const busy = getFoldPlan({ children }, "tools", closed, false, false)
		const idle = getFoldPlan({ children }, "tools", closed, true, false)
		expect(idle).not.toBe(busy)
		expect(busy.segments[0]?.inProgress).toBe(true)
		expect(idle.segments[0]?.inProgress).toBe(false)
		expect(idle.segments[0]?.interruptedCount).toBe(1)
	})

	it("keeps a pending tool running in a separate-run container while the main agent is idle", () => {
		const container = { children: [tool("a"), tool("b", { isPartial: true })] }
		markSeparateRun(container)
		const plan = getFoldPlan(container, "tools", closed, true, false)
		expect(plan.segments[0]?.inProgress).toBe(true)
		expect(plan.segments[0]?.interruptedCount).toBe(0)
	})

	it("does not count rows of a separate-run container for ctrl+o", () => {
		const container = { children: [tool("a"), tool("b")] }
		markSeparateRun(container)
		expect(getFoldPlan(container, "tools", closed, false, false).segments).toHaveLength(1)
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("reports no rows when the rows belong to an earlier turn", () => {
		getFoldPlan(
			{ children: [tool("a"), tool("b"), new UserMessageComponent("next"), tool("c")] },
			"tools",
			closed,
			false,
			false,
		)
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("makes a one-tool segment a row with quiet work", () => {
		expect(getFoldPlan({ children: [tool("a")] }, "tools", closed, false, true).segments).toHaveLength(1)
		resetFoldPlanCache()
		expect(getFoldPlan({ children: [tool("a")] }, "tools", closed, false, false).segments).toHaveLength(0)
	})

	it("keeps quiet work off for a separate-run container", () => {
		const container = { children: [tool("a")] }
		markSeparateRun(container)
		expect(getFoldPlan(container, "tools", closed, false, true).segments).toHaveLength(0)
	})

	it("does not serve a plan built with another quiet value", () => {
		const children = [tool("a")]
		const loud = getFoldPlan({ children }, "tools", closed, false, false)
		const quiet = getFoldPlan({ children }, "tools", closed, false, true)
		expect(quiet).not.toBe(loud)
		expect(quiet.segments).toHaveLength(1)
	})

	it("treats a busy main agent as an active turn for quiet work", () => {
		const label = tagThinkingPart(new Text("Thought", 0, 0), {
			collapsed: true,
			label: true,
			startedAt: 0,
			endedAt: 1_000,
		})
		const children = [new UserMessageComponent("go"), assistant([label])]
		expect(getFoldPlan({ children }, "tools", closed, false, true).roleOf(label)).toEqual({ kind: "hidden" })
		expect(getFoldPlan({ children }, "tools", closed, true, true).roleOf(label)).toEqual({ kind: "normal" })
	})

	it("finishes rows of a separate-run container even while the main agent runs", () => {
		const container = { children: [tool("a"), tool("b")] }
		markSeparateRun(container)
		expect(getFoldPlan(container, "tools", closed, false, false).segments[0]?.inProgress).toBe(false)
	})

	it("does not restart a finished row when a run starts without new tools", () => {
		const children = [tool("a"), tool("b")]
		const working = () => getFoldPlan({ children }, "tools", closed, false, false).segments[0]?.inProgress
		expect(working()).toBe(true)
		expect(getFoldPlan({ children }, "tools", closed, true, false).segments[0]?.inProgress).toBe(false)
		invalidateFoldPlans()
		expect(working()).toBe(false)
		children.push(tool("c"))
		expect(working()).toBe(true)
	})

	it.each([
		["regular", false],
		["fullscreen", true],
		[undefined, true],
	])("with the %s TUI and text below the row, working is %s", (mode, working) => {
		const text = tagMessagePart(new Text("answer", 0, 0), "text")
		const ui = mode && { mode }
		const children = [tool("a", { ui }), tool("b", { ui }), assistant([text], true)]
		expect(getFoldPlan({ children }, "tools", closed, false, false).segments[0]?.inProgress).toBe(working)
	})

	// Real upstream classes: the TUI mode is read from a private field, and a
	// rename there would turn the regular-mode rule off without a type error.
	it.each([
		["regular", TuiMainScreen, false],
		["fullscreen", TuiAltScreen, true],
	])("reads the %s mode from a real upstream tool component", (_name, Screen, working) => {
		initTheme("default")
		const ui = new Screen(new ProcessTerminal())
		const realTool = (id: string) => {
			const component = new ToolExecutionComponent("read", id, {}, {}, undefined, ui, process.cwd())
			component.updateResult({ content: [], isError: false })
			return component
		}
		const text = tagMessagePart(new Text("answer", 0, 0), "text")
		const children = [realTool("a"), realTool("b"), assistant([text], true)]
		expect(getFoldPlan({ children }, "tools", closed, false, false).segments[0]?.inProgress).toBe(working)
	})

	it("forgets finished rows on a session reset", () => {
		const children = [tool("a"), tool("b")]
		getFoldPlan({ children }, "tools", closed, true, false)
		resetFoldPlanCache()
		expect(getFoldPlan({ children }, "tools", closed, false, false).segments[0]?.inProgress).toBe(true)
	})

	it("a separate-run container does not mark the main row finished", () => {
		const side = { children: [tool("a"), tool("b")] }
		markSeparateRun(side)
		getFoldPlan(side, "tools", closed, true, false)
		expect(
			getFoldPlan({ children: [tool("a"), tool("b")] }, "tools", closed, false, false).segments[0]?.inProgress,
		).toBe(true)
	})

	it("reports no rows after a frame without rows", async () => {
		getFoldPlan({ children: [tool("a"), tool("b")] }, "tools", closed, false, false)
		await Promise.resolve()
		getFoldPlan({ children: [tool("c")] }, "tools", closed, false, false)
		await Promise.resolve()
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})
})

describe("invalidateFoldPlans", () => {
	it("drops the cached plan so a row toggle shows in the same tick, and keeps the row flag", () => {
		const children = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false, false)
		invalidateFoldPlans()
		const second = getFoldPlan({ children }, "tools", () => true, false, false)
		expect(second).not.toBe(first)
		expect(second.segments[0]?.open).toBe(true)
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
	})
})
