import { UserMessageComponent } from "@earendil-works/pi-coding-agent"
import { Spacer, Text } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it } from "vitest"
import {
	collectFoldUnits,
	getFoldPlan,
	invalidateFoldPlans,
	lastFrameHadCurrentTurnRow,
	markSeparateRun,
	resetFoldPlanCache,
} from "./fold-units.js"
import { tagMessagePart } from "./message-parts.js"

const tool = (id: string, extra: Record<string, unknown> = {}) => ({
	toolName: "read",
	toolCallId: id,
	args: {},
	isPartial: false,
	...extra,
})

function assistant(children: object[], isStreaming?: boolean) {
	return { lastMessage: { role: "assistant" }, contentContainer: { children }, isStreaming }
}

const closed = () => false

afterEach(() => resetFoldPlanCache())

describe("collectFoldUnits", () => {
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
		expect(collectFoldUnits([plan], false)).toEqual([{ kind: "breaker", ref: plan }])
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

describe("getFoldPlan", () => {
	it("returns the same plan within one tick and a fresh one after", async () => {
		const children = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false)
		expect(getFoldPlan({ children }, "tools", closed, false)).toBe(first)
		await Promise.resolve()
		expect(getFoldPlan({ children }, "tools", closed, false)).not.toBe(first)
	})

	it("recomputes when the mode or the child count changes", () => {
		const children: object[] = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false)
		expect(getFoldPlan({ children }, "all", closed, false)).not.toBe(first)
		const before = getFoldPlan({ children }, "tools", closed, false)
		children.push(tool("c"))
		const after = getFoldPlan({ children }, "tools", closed, false)
		expect(after).not.toBe(before)
		expect(after.segments[0]?.tools).toHaveLength(3)
	})

	it("reports whether the last frame had a row", async () => {
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
		getFoldPlan({ children: [tool("a"), tool("b")] }, "tools", closed, false)
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
		await Promise.resolve()
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
		resetFoldPlanCache()
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("recomputes when the agent goes idle", () => {
		const children = [tool("a"), tool("b", { isPartial: true })]
		const busy = getFoldPlan({ children }, "tools", closed, false)
		const idle = getFoldPlan({ children }, "tools", closed, true)
		expect(idle).not.toBe(busy)
		expect(busy.segments[0]?.inProgress).toBe(true)
		expect(idle.segments[0]?.inProgress).toBe(false)
		expect(idle.segments[0]?.interruptedCount).toBe(1)
	})

	it("keeps a pending tool running in a separate-run container while the main agent is idle", () => {
		const container = { children: [tool("a"), tool("b", { isPartial: true })] }
		markSeparateRun(container)
		const plan = getFoldPlan(container, "tools", closed, true)
		expect(plan.segments[0]?.inProgress).toBe(true)
		expect(plan.segments[0]?.interruptedCount).toBe(0)
	})

	it("does not count rows of a separate-run container for ctrl+o", () => {
		const container = { children: [tool("a"), tool("b")] }
		markSeparateRun(container)
		expect(getFoldPlan(container, "tools", closed, false).segments).toHaveLength(1)
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("reports no rows when the rows belong to an earlier turn", () => {
		getFoldPlan(
			{ children: [tool("a"), tool("b"), new UserMessageComponent("next"), tool("c")] },
			"tools",
			closed,
			false,
		)
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})

	it("reports no rows after a frame without rows", async () => {
		getFoldPlan({ children: [tool("a"), tool("b")] }, "tools", closed, false)
		await Promise.resolve()
		getFoldPlan({ children: [tool("c")] }, "tools", closed, false)
		await Promise.resolve()
		expect(lastFrameHadCurrentTurnRow()).toBe(false)
	})
})

describe("invalidateFoldPlans", () => {
	it("drops the cached plan so a row toggle shows in the same tick, and keeps the row flag", () => {
		const children = [tool("a"), tool("b")]
		const first = getFoldPlan({ children }, "tools", closed, false)
		invalidateFoldPlans()
		const second = getFoldPlan({ children }, "tools", () => true, false)
		expect(second).not.toBe(first)
		expect(second.segments[0]?.open).toBe(true)
		expect(lastFrameHadCurrentTurnRow()).toBe(true)
	})
})
