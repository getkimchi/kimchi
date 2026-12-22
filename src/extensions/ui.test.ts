import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { Key, matchesKey } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isToolExpanded, registerToolCall, resetState } from "../expand-state.js"
import {
	createCommandContext,
	createContext,
	createReplacedSessionContext,
	sendTerminalInput,
} from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"
import { isBareExitAlias } from "./exit-utils.js"
import { COOKING_PHRASES } from "./spinner.js"
import uiExtension, {
	__setWorkingAnimatorForTest,
	ctrlCCascadeDecision,
	findNextCompatibleModel,
	handleExpandKey,
	holdWorkedForMessage,
	withWorkingHidden,
} from "./ui.js"
import { getFoldPlan, resetFoldPlanCache } from "./work-collapse/fold-units.js"
import { setQuietWorkOverrideForTest } from "./work-collapse/quiet-work.js"
import { getWorkViewLevel, resetWorkViewState } from "./work-collapse/view-state.js"

// Helper to create a minimal Model mock
function makeModel(id: string, contextWindow: number, input: string[] = ["text", "image"]) {
	return { id, provider: "test", name: id, contextWindow, input } as import("@earendil-works/pi-ai").Model<
		import("@earendil-works/pi-ai").Api
	>
}

describe("isBareExitAlias", () => {
	it("returns true for exact 'exit' input", () => {
		expect(isBareExitAlias("exit")).toBe(true)
	})

	it("returns true for 'exit' with leading/trailing whitespace", () => {
		expect(isBareExitAlias("  exit  ")).toBe(true)
		expect(isBareExitAlias("\texit\n")).toBe(true)
		expect(isBareExitAlias("  exit")).toBe(true)
		expect(isBareExitAlias("exit  ")).toBe(true)
	})

	it("returns false for '/exit' command", () => {
		expect(isBareExitAlias("/exit")).toBe(false)
	})

	it("returns false for 'EXIT' (case sensitive)", () => {
		expect(isBareExitAlias("EXIT")).toBe(false)
		expect(isBareExitAlias("Exit")).toBe(false)
	})

	it("returns false for empty input", () => {
		expect(isBareExitAlias("")).toBe(false)
		expect(isBareExitAlias("   ")).toBe(false)
	})

	it("returns false for other text", () => {
		expect(isBareExitAlias("hello")).toBe(false)
		expect(isBareExitAlias("exit now")).toBe(false)
		expect(isBareExitAlias("please exit")).toBe(false)
		expect(isBareExitAlias("quit")).toBe(false)
	})
})

describe("bare exit input handler", () => {
	it("shuts down and marks the input handled for 'exit'", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const shutdown = vi.fn()
		const ctx = { shutdown } as unknown as ExtensionContext
		const result = await harness.getHandler("input")({ type: "input", text: "exit" } as never, ctx)
		expect(shutdown).toHaveBeenCalledTimes(1)
		expect(result).toEqual({ action: "handled" })
	})

	it("leaves ordinary prompts untouched", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const shutdown = vi.fn()
		const ctx = { shutdown } as unknown as ExtensionContext
		const result = await harness.getHandler("input")({ type: "input", text: "hello" } as never, ctx)
		expect(shutdown).not.toHaveBeenCalled()
		expect(result).toBeUndefined()
	})
})

describe("handleExpandKey", () => {
	const doneTool = (id: string) => ({ toolName: "read", toolCallId: id, args: {}, isPartial: false })

	function setup(toolsExpanded = false) {
		const state = { toolsExpanded }
		const ui = {
			getToolsExpanded: () => state.toolsExpanded,
			setToolsExpanded: vi.fn((expanded: boolean) => {
				state.toolsExpanded = expanded
			}),
		}
		const requestRender = vi.fn()
		resetState()
		registerToolCall("subagent-1")
		return {
			state,
			ui,
			requestRender,
			press: (collapseOff: boolean) => handleExpandKey(ui, requestRender, collapseOff),
		}
	}

	/** Renders one frame with a row in the current turn. */
	function frameWithRow() {
		getFoldPlan({ children: [doneTool("a"), doneTool("b")] }, "tools", () => false, false, false)
	}

	afterEach(() => {
		resetFoldPlanCache()
		resetWorkViewState()
		resetState()
	})

	it("with collapse off, toggles full output and the subagent state like before", () => {
		const { state, press, requestRender } = setup()
		press(true)
		expect(state.toolsExpanded).toBe(true)
		expect(isToolExpanded("subagent-1")).toBe(true)
		press(true)
		expect(state.toolsExpanded).toBe(false)
		expect(isToolExpanded("subagent-1")).toBe(false)
		expect(requestRender).toHaveBeenCalledTimes(2)
	})

	it("with rows in the current turn, steps open, full, folded", () => {
		const { state, press, ui, requestRender } = setup()
		frameWithRow()
		press(false)
		expect(getWorkViewLevel()).toBe("open")
		expect(ui.setToolsExpanded).not.toHaveBeenCalled()
		expect(isToolExpanded("subagent-1")).toBe(false)
		expect(requestRender).toHaveBeenCalledTimes(1)

		press(false)
		expect(state.toolsExpanded).toBe(true)
		expect(isToolExpanded("subagent-1")).toBe(true)

		press(false)
		expect(getWorkViewLevel()).toBe("folded")
		expect(state.toolsExpanded).toBe(false)
		expect(isToolExpanded("subagent-1")).toBe(false)
	})

	it("goes straight to full output when the current turn has no row", () => {
		const { state, press } = setup()
		press(false)
		expect(state.toolsExpanded).toBe(true)
		expect(isToolExpanded("subagent-1")).toBe(true)
	})

	it("drops cached fold plans so the next frame sees the new level", () => {
		const { press } = setup()
		const children = [doneTool("a"), doneTool("b")]
		const before = getFoldPlan({ children }, "tools", () => false, false, false)
		press(false)
		expect(getFoldPlan({ children }, "tools", () => false, false, false)).not.toBe(before)
	})
})

describe("clear command", () => {
	it("announces completion through the replacement session context", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const replacementCtx = createReplacedSessionContext()
		const ctx = createCommandContext()
		ctx.newSession = vi.fn<ExtensionCommandContext["newSession"]>(async (options) => {
			await options?.withSession?.(replacementCtx)
			return { cancelled: false }
		})

		await harness.getRegisteredCommand("clear").handler("", ctx)

		expect(replacementCtx.ui.notify).toHaveBeenCalledWith("New session started", "info")
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})

describe("ctrlCCascadeDecision", () => {
	it("returns 'clear' when editor has text (regardless of streaming)", () => {
		expect(ctrlCCascadeDecision(true, true)).toBe("clear")
		expect(ctrlCCascadeDecision(true, false)).toBe("clear")
	})

	it("returns 'abort' when no text and agent is streaming", () => {
		expect(ctrlCCascadeDecision(false, true)).toBe("abort")
	})

	it("returns 'exit' when no text and agent is idle", () => {
		expect(ctrlCCascadeDecision(false, false)).toBe("exit")
	})

	it("cascade ordering: clear takes priority over abort", () => {
		// Text + streaming → clear first, not abort
		expect(ctrlCCascadeDecision(true, true)).toBe("clear")
	})

	it("cascade ordering: abort takes priority over exit", () => {
		// No text + streaming → abort, not exit
		expect(ctrlCCascadeDecision(false, true)).toBe("abort")
	})
})

describe("Ctrl+C abort key matching", () => {
	it("matchesKey recognizes Ctrl+C raw byte (\\x03)", () => {
		expect(matchesKey("\x03", Key.ctrl("c"))).toBe(true)
	})

	it("does not match other keys as Ctrl+C", () => {
		expect(matchesKey("\x1b", Key.ctrl("c"))).toBe(false) // Escape
		expect(matchesKey("\r", Key.ctrl("c"))).toBe(false) // Enter
		expect(matchesKey("c", Key.ctrl("c"))).toBe(false) // plain c
	})

	it("matchesKey recognizes Escape separately from Ctrl+C", () => {
		expect(matchesKey("\x1b", Key.escape)).toBe(true)
		expect(matchesKey("\x03", Key.escape)).toBe(false)
	})
})

describe("worked-for message hold", () => {
	afterEach(() => {
		__setWorkingAnimatorForTest(undefined)
		vi.useRealTimers()
	})

	it("suppresses the transient per-turn duration until released", async () => {
		vi.useFakeTimers()
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const setWorkingMessage = vi.fn()
		const ctx = {
			hasUI: true,
			ui: {
				theme: { fg: (_name: string, value: string) => value, getFgAnsi: () => "" },
				setStatus: vi.fn(),
				setWorkingIndicator: vi.fn(),
				setWorkingMessage,
				setWorkingVisible: vi.fn(),
			},
		} as unknown as ExtensionContext

		await harness.getHandler("turn_start")({ type: "turn_start" } as never, ctx)
		setWorkingMessage.mockClear()
		const release = holdWorkedForMessage()
		await harness.getHandler("turn_end")({ type: "turn_end" } as never, ctx)
		expect(setWorkingMessage).not.toHaveBeenCalled()

		release()
		await harness.getHandler("turn_end")({ type: "turn_end" } as never, ctx)
		expect(setWorkingMessage.mock.lastCall?.[0]).toContain("Worked for")
	})
})

describe("working status line", () => {
	afterEach(() => {
		__setWorkingAnimatorForTest(undefined)
		setQuietWorkOverrideForTest(undefined)
		vi.useRealTimers()
	})

	async function startTurn() {
		vi.useFakeTimers()
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const ctx = createContext()
		await harness.getHandler("turn_start")({ type: "turn_start" } as never, ctx)
		const setWorkingMessage = vi.mocked(ctx.ui.setWorkingMessage)
		return { harness, ctx, setWorkingMessage, last: () => String(setWorkingMessage.mock.lastCall?.[0] ?? "") }
	}

	const toolStart = (id: string, toolName: string) =>
		({ type: "tool_execution_start", toolCallId: id, toolName, args: {} }) as never
	const COOKING_PHRASE = new RegExp(COOKING_PHRASES.join("|"))

	it.each([true, false])("shows only cooking phrases through a turn (quiet work: %s)", async (quiet) => {
		setQuietWorkOverrideForTest(quiet)
		const { harness, ctx, last } = await startTurn()
		const expectPhrase = () => {
			vi.advanceTimersByTime(2_000)
			expect(last()).toMatch(COOKING_PHRASE)
			expect(last()).not.toMatch(/Reading file|Running command|Thinking|Writing|Working|\ds\b/)
		}
		expectPhrase()
		await harness.getHandler("message_start")({ type: "message_start", message: { role: "assistant" } } as never, ctx)
		for (const type of ["thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta"]) {
			await harness.getHandler("message_update")(
				{ type: "message_update", assistantMessageEvent: { type } } as never,
				ctx,
			)
			expectPhrase()
		}
		await harness.getHandler("tool_execution_start")(toolStart("c1", "read"), ctx)
		expectPhrase()
		await harness.getHandler("tool_execution_start")(toolStart("c2", "bash"), ctx)
		expectPhrase()
		await harness.getHandler("tool_execution_end")({ type: "tool_execution_end", toolCallId: "c2" } as never, ctx)
		expectPhrase()
	})

	it("agent_end stops the line", async () => {
		const { harness, ctx, setWorkingMessage } = await startTurn()
		vi.advanceTimersByTime(300)
		await harness.getHandler("agent_end")({ type: "agent_end", messages: [] } as never, ctx)
		setWorkingMessage.mockClear()
		vi.advanceTimersByTime(5_000)
		expect(setWorkingMessage).not.toHaveBeenCalled()
	})

	it("keeps the Worked for message at turn end", async () => {
		const { harness, ctx, last } = await startTurn()
		await harness.getHandler("turn_end")({ type: "turn_end" } as never, ctx)
		expect(last()).toContain("✻ Worked for")
	})
})

describe("model-cycle skip notices", () => {
	it("shows a distinct notice once per session and again after session_start", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const models = [makeModel("current", 100_000), makeModel("small", 10_000), makeModel("big", 100_000)]
		const ctx = createContext({
			model: models[0],
			modelRegistry: { getAvailable: () => models },
			getContextUsage: () => ({ tokens: 50_000 }),
			ui: { setHeader: vi.fn(), setFooter: vi.fn(), setEditorComponent: vi.fn() },
		})
		const notices = () => vi.mocked(ctx.ui.notify).mock.calls.filter(([text]) => String(text).startsWith("Skipped "))

		await harness.emit("session_start", { type: "session_start", reason: "new" }, ctx)
		sendTerminalInput(ctx, "\x10")
		sendTerminalInput(ctx, "\x10")
		expect(notices()).toHaveLength(1)

		await harness.emit("session_start", { type: "session_start", reason: "new" }, ctx)
		sendTerminalInput(ctx, "\x10")
		expect(notices()).toHaveLength(2)
	})

	it("dedupes the same skipped models when the context token count changes", async () => {
		const harness = createExtensionApi()
		uiExtension(harness.api)
		const models = [makeModel("current", 100_000), makeModel("small", 10_000), makeModel("big", 100_000)]
		let tokens = 50_000
		const ctx = createContext({
			model: models[0],
			modelRegistry: { getAvailable: () => models },
			getContextUsage: () => ({ tokens }),
			ui: { setHeader: vi.fn(), setFooter: vi.fn(), setEditorComponent: vi.fn() },
		})
		await harness.emit("session_start", { type: "session_start", reason: "new" }, ctx)

		sendTerminalInput(ctx, "\x10")
		tokens = 60_000
		sendTerminalInput(ctx, "\x10")

		const notices = vi.mocked(ctx.ui.notify).mock.calls.filter(([text]) => String(text).startsWith("Skipped "))
		expect(notices).toHaveLength(1)
	})
})

describe("findNextCompatibleModel", () => {
	it("returns the next model when current is compatible", () => {
		const models = [makeModel("a", 100_000), makeModel("b", 100_000), makeModel("c", 100_000)]
		const result = findNextCompatibleModel(models, 0, 50_000, false)
		expect(result.model).toBe(models[1])
		expect(result.skipped).toHaveLength(0)
	})

	it("wraps around to the start of the list", () => {
		const models = [makeModel("a", 100_000), makeModel("b", 100_000)]
		const result = findNextCompatibleModel(models, 1, 50_000, false)
		expect(result.model).toBe(models[0])
	})

	it("skips models with insufficient context window and records reason", () => {
		const models = [makeModel("current", 100_000), makeModel("small", 10_000), makeModel("big", 100_000)]
		// currentIndex = 0, currentTokens = 50_000 — "small" at offset 1 doesn't fit, "big" at offset 2 does
		const result = findNextCompatibleModel(models, 0, 50_000, false)
		expect(result.model).toBe(models[2])
		expect(result.skipped).toHaveLength(1)
		expect(result.skipped[0].model).toBe(models[1])
		expect(result.skipped[0].reason).toContain("10K context")
		expect(result.skipped[0].reason).toContain("50K tokens")
	})

	it("skips non-vision models when hasImages is true and records reason", () => {
		const models = [
			makeModel("current-vision", 100_000, ["text", "image"]),
			makeModel("text-only", 100_000, ["text"]),
			makeModel("other-vision", 100_000, ["text", "image"]),
		]
		const result = findNextCompatibleModel(models, 0, 50_000, true, models[0])
		expect(result.model).toBe(models[2])
		expect(result.skipped).toHaveLength(1)
		expect(result.skipped[0].model).toBe(models[1])
		expect(result.skipped[0].reason).toContain("no vision support")
	})

	it("returns the first non-vision model when hasImages is false", () => {
		const models = [makeModel("vision", 100_000, ["text", "image"]), makeModel("text-only", 100_000, ["text"])]
		const result = findNextCompatibleModel(models, 0, 50_000, false)
		expect(result.model).toBe(models[1])
		expect(result.skipped).toHaveLength(0)
	})

	it("skips both context-window-incompatible AND non-vision models", () => {
		const models = [
			makeModel("current", 100_000, ["text", "image"]),
			makeModel("small-text", 10_000, ["text"]),
			makeModel("no-vision", 100_000, ["text"]),
			makeModel("big-vision", 100_000, ["text", "image"]),
		]
		// currentTokens=50_000 → "small-text" fails context check, "no-vision" fails vision check
		const result = findNextCompatibleModel(models, 0, 50_000, true, models[0])
		expect(result.model).toBe(models[3])
		expect(result.skipped).toHaveLength(2)
	})

	it("returns undefined model when no compatible candidate exists (all skipped)", () => {
		const models = [
			makeModel("current", 100_000, ["text", "image"]),
			makeModel("small", 10_000),
			makeModel("text-only", 100_000, ["text"]),
		]
		// 50k tokens exceeds "small"; hasImages=true blocks "text-only"
		const result = findNextCompatibleModel(models, 0, 50_000, true, models[0])
		expect(result.model).toBeUndefined()
		expect(result.skipped).toHaveLength(2)
		expect(result.skipped[0].reason).toContain("context")
		expect(result.skipped[1].reason).toContain("vision")
	})

	it("allows switching to non-vision models when current model also lacks vision", () => {
		const noVision = makeModel("current-no-vision", 100_000, ["text"])
		const models = [noVision, makeModel("text-only-a", 100_000, ["text"]), makeModel("text-only-b", 100_000, ["text"])]
		const result = findNextCompatibleModel(models, 0, 50_000, true, noVision)
		expect(result.model).toBe(models[1])
		expect(result.skipped).toHaveLength(0)
	})

	it("blocks non-vision models when current model has vision and images are present", () => {
		const visionModel = makeModel("current-vision", 100_000, ["text", "image"])
		const models = [
			visionModel,
			makeModel("text-only", 100_000, ["text"]),
			makeModel("other-vision", 100_000, ["text", "image"]),
		]
		const result = findNextCompatibleModel(models, 0, 50_000, true, visionModel)
		expect(result.model).toBe(models[2])
		expect(result.skipped).toHaveLength(1)
		expect(result.skipped[0].model).toBe(models[1])
		expect(result.skipped[0].reason).toContain("no vision support")
	})

	it("returns empty skipped array for an empty list", () => {
		const result = findNextCompatibleModel([], 0, null, false)
		expect(result.model).toBeUndefined()
		expect(result.skipped).toHaveLength(0)
	})

	it("works when currentIndex is at the last model (wraps to first)", () => {
		const models = [makeModel("a", 100_000), makeModel("b", 100_000)]
		const result = findNextCompatibleModel(models, 1, null, false)
		expect(result.model).toBe(models[0])
	})

	it("never returns the model at currentIndex (always skips self)", () => {
		const models = [makeModel("only", 100_000)]
		const result = findNextCompatibleModel(models, 0, null, false)
		expect(result.model).toBeUndefined()
	})

	it("skips currentIndex even when it is the only compatible model", () => {
		// Two models: one at currentIndex (compatible) and one incompatible.
		// findNextCompatibleModel should return undefined because the only
		// compatible candidate is at currentIndex itself.
		const models = [makeModel("current", 100_000), makeModel("small", 10_000)]
		const result = findNextCompatibleModel(models, 0, 50_000, false)
		expect(result.model).toBeUndefined()
		expect(result.skipped).toHaveLength(1)
	})
})

describe("withWorkingHidden — cooking animator pause/resume", () => {
	afterEach(() => {
		// Reset module-level controller so tests don't leak state into each other.
		__setWorkingAnimatorForTest(undefined)
	})

	function fakeCtx() {
		return {
			ui: {
				setWorkingVisible: vi.fn(),
			},
		}
	}

	it("pauses the working animator before the prompt and resumes after", async () => {
		const order: string[] = []
		const ctx = fakeCtx()
		ctx.ui.setWorkingVisible = vi.fn((v: boolean) => order.push(`setWorkingVisible:${v}`))
		const controller = {
			pause: vi.fn(() => order.push("pause")),
			resume: vi.fn(() => order.push("resume")),
			stop: vi.fn(() => order.push("stop")),
		}
		__setWorkingAnimatorForTest(controller)

		const result = await withWorkingHidden(ctx, async () => {
			order.push("prompt")
			return "ok"
		})

		expect(result).toBe("ok")
		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
		expect(controller.stop).not.toHaveBeenCalled()
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
		// Order: pause → setWorkingVisible(false) → prompt → setWorkingVisible(true) → resume
		expect(order).toEqual(["pause", "setWorkingVisible:false", "prompt", "setWorkingVisible:true", "resume"])
	})

	it("resumes the animator even when the prompt throws", async () => {
		const order: string[] = []
		const ctx = fakeCtx()
		ctx.ui.setWorkingVisible = vi.fn((v: boolean) => order.push(`setWorkingVisible:${v}`))
		const controller = {
			pause: vi.fn(() => order.push("pause")),
			resume: vi.fn(() => order.push("resume")),
			stop: vi.fn(),
		}
		__setWorkingAnimatorForTest(controller)

		await expect(
			withWorkingHidden(ctx, async () => {
				order.push("prompt")
				throw new Error("prompt failed")
			}),
		).rejects.toThrow("prompt failed")

		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
		// setWorkingVisible(false) is still called before the prompt,
		// setWorkingVisible(true) is restored in finally.
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
		expect(order).toEqual(["pause", "setWorkingVisible:false", "prompt", "setWorkingVisible:true", "resume"])
	})

	it("releases the animator but leaves the indicator hidden for a prompt that gave way", async () => {
		const ctx = fakeCtx()
		ctx.ui.setWorkingVisible = vi.fn()
		const controller = { pause: vi.fn(), resume: vi.fn(), stop: vi.fn() }
		__setWorkingAnimatorForTest(controller)

		await withWorkingHidden(ctx, async () => undefined, { keepHidden: () => true })

		expect(ctx.ui.setWorkingVisible).toHaveBeenCalledTimes(1)
		expect(ctx.ui.setWorkingVisible).toHaveBeenCalledWith(false)
		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
	})

	it("resumes the animator even when the prompt resolves to undefined", async () => {
		const ctx = fakeCtx()
		const controller = {
			pause: vi.fn(),
			resume: vi.fn(),
			stop: vi.fn(),
		}
		__setWorkingAnimatorForTest(controller)

		const result = await withWorkingHidden(ctx, async () => undefined)
		expect(result).toBeUndefined()
		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
	})

	it("does not throw when no controller is registered", async () => {
		__setWorkingAnimatorForTest(undefined)
		const ctx = fakeCtx()
		// No animator registered — pause/resume are no-ops, should not throw.
		await expect(withWorkingHidden(ctx, async () => "ok")).resolves.toBe("ok")
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(1, false)
		expect(ctx.ui.setWorkingVisible).toHaveBeenNthCalledWith(2, true)
	})

	it("works when ctx.ui.setWorkingVisible is absent", async () => {
		const controller = {
			pause: vi.fn(),
			resume: vi.fn(),
			stop: vi.fn(),
		}
		__setWorkingAnimatorForTest(controller)
		// biome-ignore lint/suspicious/noExplicitAny: minimal stub for test
		const ctx = { ui: undefined as any }
		await expect(withWorkingHidden(ctx, async () => 42)).resolves.toBe(42)
		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
	})

	it("only resumes the animator after the outermost nested prompt finishes", async () => {
		const order: string[] = []
		const ctx = fakeCtx()
		ctx.ui.setWorkingVisible = vi.fn((v: boolean) => order.push(`setWorkingVisible:${v}`))
		const controller = {
			pause: vi.fn(() => order.push("pause")),
			resume: vi.fn(() => order.push("resume")),
			stop: vi.fn(),
		}
		__setWorkingAnimatorForTest(controller)

		const result = await withWorkingHidden(ctx, async () => {
			order.push("outer-prompt")
			return await withWorkingHidden(ctx, async () => {
				order.push("inner-prompt")
				return "nested"
			})
		})

		expect(result).toBe("nested")
		// Only the outermost pause/resume should touch the animator; the inner
		// pair is a depth-based no-op so the animator stays paused until the
		// outer prompt finishes.
		expect(controller.pause).toHaveBeenCalledTimes(1)
		expect(controller.resume).toHaveBeenCalledTimes(1)
		expect(order).toEqual([
			"pause",
			"setWorkingVisible:false",
			"outer-prompt",
			"setWorkingVisible:false",
			"inner-prompt",
			"setWorkingVisible:true",
			"setWorkingVisible:true",
			"resume",
		])
	})
})
