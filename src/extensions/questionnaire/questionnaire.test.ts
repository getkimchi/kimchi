import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent"
import { getKeybindings, TuiMainScreen } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { makeMockTerminal } from "../../../tests/unit/pi-tui-fake-terminal.js"
import { createContext } from "../__mocks__/context.js"
import { setExperimentalFeaturesEnabled } from "../experimental.js"
import { sessionPromptQueue } from "../permissions/prompt-queue.js"
import { registerRequesterHooks } from "../permissions/requester-registry.js"
import questionnaireExtension, { formatAnswerText, normalizeQuestionType } from "./questionnaire.js"

afterEach(() => {
	// Module-level singleton — restore the default-off state so other
	// suites aren't polluted by tests that flipped it.
	setExperimentalFeaturesEnabled(false)
})

function registeredQuestionnaireTool() {
	let tool:
		| {
				execute: (
					toolCallId: string,
					params: unknown,
					signal: AbortSignal | undefined,
					onUpdate: unknown,
					ctx: unknown,
				) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		  }
		| undefined
	const pi = {
		registerTool: vi.fn((registered) => {
			tool = registered as typeof tool
		}),
		on: vi.fn(),
		getActiveTools: vi.fn(() => []),
		setActiveTools: vi.fn(),
		events: { emit: vi.fn() },
	} as unknown as ExtensionAPI
	questionnaireExtension(pi)
	if (!tool) throw new Error("questionnaire tool was not registered")
	return tool
}

describe("normalizeQuestionType", () => {
	it("keeps canonical question types unchanged", () => {
		expect(normalizeQuestionType(undefined)).toBe("single")
		expect(normalizeQuestionType("single")).toBe("single")
		expect(normalizeQuestionType("multi")).toBe("multi")
		expect(normalizeQuestionType("text")).toBe("text")
		expect(normalizeQuestionType("confirm")).toBe("confirm")
	})

	it("throws on unknown strings instead of defaulting to single (no aliases)", () => {
		expect(() => normalizeQuestionType("radio")).toThrow(/Unknown question type/)
		expect(() => normalizeQuestionType("checkbox")).toThrow(/Unknown question type/)
		expect(() => normalizeQuestionType("")).toThrow(/Unknown question type/)
	})
})

describe("questionnaire confirm validation", () => {
	it("rejects confirm options", async () => {
		const tool = registeredQuestionnaireTool()
		const result = await tool.execute(
			"call-1",
			{
				questions: [
					{
						id: "ship",
						type: "confirm",
						prompt: "Ship it?",
						options: [{ id: "sure", label: "Sure" }],
					},
				],
			},
			undefined,
			undefined,
			{ hasUI: true, ui: { custom: vi.fn() } },
		)
		expect(result.details.cancelled).toBe(true)
		expect(result.content[0]?.text).toContain('type "confirm"')
		expect(result.content[0]?.text).toContain("must not have options")
	})

	it("rejects allowOther on confirm", async () => {
		const tool = registeredQuestionnaireTool()
		const result = await tool.execute(
			"call-1",
			{
				questions: [{ id: "ship", type: "confirm", prompt: "Ship it?", allowOther: true }],
			},
			undefined,
			undefined,
			{ hasUI: true, ui: { custom: vi.fn() } },
		)
		expect(result.details.cancelled).toBe(true)
		expect(result.content[0]?.text).toContain('type "confirm"')
		expect(result.content[0]?.text).toContain("must not set allowOther")
	})
})

describe("questionnaire held for another session", () => {
	it("returns the instruction for the model and the session for a one-line card, opening no form", async () => {
		const tool = registeredQuestionnaireTool()
		const release = registerRequesterHooks("held-session", {
			routeQuestionnaire: () => ({ forAnotherSession: true }),
			takeQuestionnaireRoute: () => ({
				forAnotherSession: true,
				held: { reason: "Held, not failed: send these to shop.", to: "shop [9968f9]" },
			}),
			routeApproval: () => undefined,
		})
		const custom = vi.fn()
		try {
			const result = await tool.execute(
				"call-1",
				{ questions: [{ id: "ship", prompt: "Ship it?" }] },
				undefined,
				undefined,
				{
					hasUI: true,
					ui: { custom },
					sessionManager: { getSessionId: () => "held-session" },
					mode: "tui",
				},
			)
			expect(result).toEqual({
				content: [{ type: "text", text: "Held, not failed: send these to shop." }],
				details: { heldFor: "shop [9968f9]" },
			})
			expect(custom).not.toHaveBeenCalled()
		} finally {
			release()
		}
	})
})

describe("formatAnswerText", () => {
	it("formats a single-select answer with index", () => {
		const questions = [
			{
				id: "scope",
				label: "Scope",
				prompt: "What scope?",
				type: "single" as const,
				options: [{ id: "auth", label: "Auth module" }],
				allowOther: false,
				required: true,
			},
		]
		const answers = [{ id: "scope", value: "auth", label: "Auth module", wasCustom: false, index: 1 }]
		expect(formatAnswerText(questions, answers)).toBe("Scope: user selected: 1. Auth module")
	})

	it("formats a custom (free-text) answer", () => {
		const questions = [
			{
				id: "scope",
				label: "Scope",
				prompt: "What scope?",
				type: "single" as const,
				options: [],
				allowOther: true,
				required: true,
			},
		]
		const answers = [{ id: "scope", value: "just the tests", label: "just the tests", wasCustom: true }]
		expect(formatAnswerText(questions, answers)).toBe("Scope: user wrote: just the tests")
	})

	it("formats a multi-select answer", () => {
		const questions = [
			{
				id: "features",
				label: "Features",
				prompt: "Which features?",
				type: "multi" as const,
				options: [
					{ id: "a", label: "Pagination" },
					{ id: "b", label: "Sorting" },
				],
				allowOther: false,
				required: true,
			},
		]
		const answers = [
			{
				id: "features",
				value: "Pagination, Sorting",
				label: "Pagination, Sorting",
				wasCustom: false,
				values: ["a", "b"],
				labels: ["Pagination", "Sorting"],
				indices: [1, 2],
			},
		]
		expect(formatAnswerText(questions, answers)).toBe("Features: user selected: 1. Pagination, 2. Sorting")
	})

	it("formats multiple answers across questions", () => {
		const questions = [
			{
				id: "scope",
				label: "Scope",
				prompt: "?",
				type: "single" as const,
				options: [{ id: "a", label: "A" }],
				allowOther: false,
				required: true,
			},
			{
				id: "priority",
				label: "Priority",
				prompt: "?",
				type: "single" as const,
				options: [{ id: "h", label: "High" }],
				allowOther: false,
				required: true,
			},
		]
		const answers = [
			{ id: "scope", value: "a", label: "A", wasCustom: false, index: 1 },
			{ id: "priority", value: "h", label: "High", wasCustom: false, index: 1 },
		]
		expect(formatAnswerText(questions, answers)).toBe("Scope: user selected: 1. A\nPriority: user selected: 1. High")
	})

	it("formats a confirm answer", () => {
		const questions = [
			{
				id: "proceed",
				label: "Confirm",
				prompt: "Proceed?",
				type: "confirm" as const,
				options: [
					{ id: "yes", label: "Yes" },
					{ id: "no", label: "No" },
				],
				allowOther: false,
				required: true,
			},
		]
		const answers = [{ id: "proceed", value: "yes", label: "Yes", wasCustom: false, index: 1 }]
		expect(formatAnswerText(questions, answers)).toBe("Confirm: user selected: 1. Yes")
	})

	it("handles an answer without index (e.g. confirm)", () => {
		const questions = [
			{
				id: "q1",
				label: "Q1",
				prompt: "?",
				type: "single" as const,
				options: [{ id: "v", label: "Val" }],
				allowOther: false,
				required: true,
			},
		]
		const answers = [{ id: "q1", value: "v", label: "Val", wasCustom: false }]
		expect(formatAnswerText(questions, answers)).toBe("Q1: user selected: Val")
	})

	it("uses answer id as fallback when question label not found", () => {
		const questions = [
			{
				id: "unknown",
				label: "X",
				prompt: "?",
				type: "single" as const,
				options: [],
				allowOther: true,
				required: true,
			},
		]
		const answers = [{ id: "missing_q", value: "v", label: "Val", wasCustom: false, index: 1 }]
		expect(formatAnswerText(questions, answers)).toBe("missing_q: user selected: 1. Val")
	})

	it("handles empty answers list", () => {
		const questions = [
			{ id: "q1", label: "Q1", prompt: "?", type: "single" as const, options: [], allowOther: true, required: true },
		]
		expect(formatAnswerText(questions, [])).toBe("")
	})

	it("formats multi-select with labels but no indices", () => {
		const questions = [
			{ id: "q1", label: "Q1", prompt: "?", type: "multi" as const, options: [], allowOther: false, required: true },
		]
		const answers = [
			{
				id: "q1",
				value: "a, b",
				label: "A, B",
				wasCustom: false,
				values: ["a", "b"],
				labels: ["A", "B"],
			},
		]
		expect(formatAnswerText(questions, answers)).toBe("Q1: user selected: A, B")
	})
})

describe("questionnaire environment behavior", () => {
	interface FakePi {
		registerTool: ReturnType<typeof vi.fn>
		on: ReturnType<typeof vi.fn>
		getActiveTools: ReturnType<typeof vi.fn>
		setActiveTools: ReturnType<typeof vi.fn>
		events: { emit: ReturnType<typeof vi.fn> }
		getFlag: ReturnType<typeof vi.fn>
		// Captures the registered session_start handler so tests can fire it.
		_sessionStart: ((event: unknown, ctx: { hasUI: boolean }) => void) | null
		// Captures the registered before_agent_start handler so tests can fire it.
		_beforeAgentStart: ((event: { systemPrompt: string }, ctx: { hasUI: boolean }) => unknown) | null
	}

	function makePi(activeTools: string[] = ["questionnaire"]): FakePi {
		const pi: FakePi = {
			registerTool: vi.fn(),
			on: vi.fn(),
			getActiveTools: vi.fn(() => activeTools),
			setActiveTools: vi.fn(),
			events: { emit: vi.fn() },
			getFlag: vi.fn(() => undefined),
			_sessionStart: null,
			_beforeAgentStart: null,
		}
		pi.on.mockImplementation((event: string, handler: (e: unknown, ctx: { hasUI: boolean }) => void) => {
			if (event === "session_start") pi._sessionStart = handler as FakePi["_sessionStart"]
			if (event === "before_agent_start") pi._beforeAgentStart = handler as FakePi["_beforeAgentStart"]
		})
		return pi
	}

	function makeCtx(mode: "tui" | "rpc" | "json" | "print" | undefined) {
		const ui = {
			input: vi.fn(async () => "user typed"),
			confirm: vi.fn(async () => true),
			select: vi.fn(async () => undefined),
			custom: vi.fn(async () => ({
				questions: [],
				answers: [
					{
						id: "name",
						value: "from custom",
						label: "from custom",
						wasCustom: true,
					},
				],
				cancelled: false,
			})),
			setWorkingVisible: vi.fn(),
		}
		const ctx = { hasUI: true, ui, sessionManager: createContext().sessionManager }
		if (mode !== undefined) (ctx as { mode?: string }).mode = mode
		return { ctx, ui }
	}

	it("disables the tool from the active set when session_start fires with no UI", () => {
		const pi = makePi(["questionnaire", "read", "bash"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		expect(pi._sessionStart).toBeTypeOf("function")

		pi._sessionStart?.({}, { hasUI: false })

		expect(pi.setActiveTools).toHaveBeenCalledWith(["read", "bash"])
	})

	it("leaves the tool enabled when session_start fires with a UI attached", () => {
		const pi = makePi(["questionnaire", "read", "bash"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		pi._sessionStart?.({}, { hasUI: true })
		// disable/flip hasUI=false path calls setActiveTools; enable path doesn't,
		// because the tool is already in the active set.
		const writes = pi.setActiveTools.mock.calls
		expect(writes).toEqual([])
	})

	// ─── before_agent_start: autonomous-mode prompt injection ────────────────

	it("injects autonomous-mode instruction when headless and not ferment-oneshot", () => {
		const pi = makePi(["questionnaire"])
		pi.getFlag = vi.fn(() => undefined) // not ferment-oneshot
		questionnaireExtension(pi as unknown as ExtensionAPI)

		const result = pi._beforeAgentStart?.({ systemPrompt: "BASE" }, { hasUI: false }) as
			| { systemPrompt: string }
			| undefined

		if (!result) throw new Error("expected autonomous-mode prompt injection")
		expect(result.systemPrompt).toContain("BASE")
		expect(result.systemPrompt).toContain("Autonomous mode")
		expect(result.systemPrompt).toContain("no human or judge")
		expect(result.systemPrompt).toContain("Do NOT end your turn with questions")
	})

	it("does not inject when UI is attached (interactive session)", () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)

		const result = pi._beforeAgentStart?.({ systemPrompt: "BASE" }, { hasUI: true })

		expect(result).toBeUndefined()
	})

	it("does not inject when ferment-oneshot is true (judge handles questions)", () => {
		const pi = makePi(["questionnaire"])
		pi.getFlag = vi.fn((name: string) => (name === "ferment-oneshot" ? true : undefined))
		questionnaireExtension(pi as unknown as ExtensionAPI)

		const result = pi._beforeAgentStart?.({ systemPrompt: "BASE" }, { hasUI: false })

		expect(result).toBeUndefined()
	})

	it("execute returns a 'do not retry' steer when no UI is attached (defense-in-depth)", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		const result = await tool.execute(
			"call-1",
			{ questions: [{ id: "ship", prompt: "Ship it?" }] },
			undefined,
			undefined,
			{ hasUI: false, ui: { custom: vi.fn() } },
		)

		expect(result.details.cancelled).toBe(true)
		const text = result.content[0]?.text ?? ""
		expect(text).toContain("questionnaire is unavailable")
		expect(text).toContain("Do NOT call questionnaire again")
	})

	// ─── Notification on prompt ─────────────────────────────────────────────────

	it("emits an agent_needs_input notification before prompting the user", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		await tool.execute("call-1", { questions: [{ id: "ship", prompt: "Ship it?" }] }, undefined, undefined, {
			hasUI: true,
			ui: { custom: vi.fn(async () => ({ questions: [], answers: [], cancelled: false })) },
			sessionManager: { getSessionId: () => "test-session" },
			mode: "tui",
		})

		expect(pi.events.emit).toHaveBeenCalledWith("notification", {
			notification_type: "agent_needs_input",
		})
	})

	it("does not emit a notification when no UI is attached (early return)", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		await tool.execute("call-1", { questions: [{ id: "ship", prompt: "Ship it?" }] }, undefined, undefined, {
			hasUI: false,
			ui: { custom: vi.fn() },
		})

		expect(pi.events.emit).not.toHaveBeenCalled()
	})

	// ─── herdr:blocked signaling ───────────────────────────────────────────────

	it("keeps a questionnaire in front of a queued approval until the user answers", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		let resolveForm!: (result: { questions: unknown[]; answers: unknown[]; cancelled: boolean }) => void
		const custom = vi.fn(
			() =>
				new Promise<{ questions: unknown[]; answers: unknown[]; cancelled: boolean }>((resolve) => {
					resolveForm = resolve
				}),
		)

		const { ctx } = makeCtx("tui")
		const pending = tool.execute(
			"call-1",
			{ header: "Ship release", questions: [{ id: "ship", prompt: "Ship it?" }] },
			undefined,
			undefined,
			{ ...ctx, ui: { custom } },
		)

		const blockedCalls = () => pi.events.emit.mock.calls.filter(([channel]) => channel === "herdr:blocked")
		expect(blockedCalls()).toEqual([["herdr:blocked", { active: true, label: "Questionnaire" }]])

		const approve = vi.fn(async () => true)
		const approval = sessionPromptQueue(ctx.sessionManager).enqueue(approve)
		expect(approve).not.toHaveBeenCalled()
		resolveForm({ questions: [], answers: [], cancelled: false })
		await pending
		expect(await approval).toBe(true)
		expect(approve).toHaveBeenCalledOnce()

		expect(blockedCalls()).toEqual([
			["herdr:blocked", { active: true, label: "Questionnaire" }],
			["herdr:blocked", { active: false }],
		])
	})

	it("closes an active form and releases the queue when its turn is aborted", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		const ctx = createContext()
		const abort = new AbortController()
		const tui = new TuiMainScreen(makeMockTerminal().terminal)
		const custom = (factory: Parameters<ExtensionUIContext["custom"]>[0]) =>
			new Promise((resolve, reject) => {
				void Promise.resolve(
					factory(tui, ctx.ui.theme, getKeybindings() as Parameters<typeof factory>[2], resolve),
				).catch(reject)
			})
		const pending = tool.execute(
			"call-1",
			{ questions: [{ id: "ship", prompt: "Ship it?" }] },
			abort.signal,
			undefined,
			{ ...ctx, ui: { ...ctx.ui, custom } },
		)
		const next = sessionPromptQueue(ctx.sessionManager).enqueue(async () => "next approval")
		abort.abort()
		expect((await pending).details.cancelled).toBe(true)
		expect(await next).toBe("next approval")
		expect(pi.events.emit.mock.calls.filter(([channel]) => channel === "herdr:blocked")).toEqual([
			["herdr:blocked", { active: true, label: "Questionnaire" }],
			["herdr:blocked", { active: false }],
		])
	})

	it("clears blocked when the form promise rejects", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		const custom = vi.fn(async () => {
			throw new Error("form crashed")
		})
		await expect(
			tool.execute("call-1", { questions: [{ id: "ship", prompt: "Ship it?" }] }, undefined, undefined, {
				hasUI: true,
				ui: { custom },
				sessionManager: { getSessionId: () => "test-session" },
				mode: "tui",
			}),
		).rejects.toThrow("form crashed")

		expect(pi.events.emit.mock.calls.filter(([channel]) => channel === "herdr:blocked")).toEqual([
			["herdr:blocked", { active: true, label: "Questionnaire" }],
			["herdr:blocked", { active: false }],
		])
	})

	it("balances blocked events through the non-tui fallback path", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}
		const { ctx } = makeCtx("rpc")

		const result = await tool.execute(
			"call-1",
			{ questions: [{ id: "name", type: "text", label: "Name", prompt: "What is your name?" }] },
			undefined,
			undefined,
			ctx,
		)

		expect(result.details.cancelled).toBe(false)
		expect(pi.events.emit.mock.calls.filter(([channel]) => channel === "herdr:blocked")).toEqual([
			["herdr:blocked", { active: true, label: "Questionnaire" }],
			["herdr:blocked", { active: false }],
		])
	})

	it("emits no blocked events when there are no questions (immediate validation return)", async () => {
		const pi = makePi(["questionnaire"])
		questionnaireExtension(pi as unknown as ExtensionAPI)
		const tool = pi.registerTool.mock.calls[0]?.[0] as {
			execute: (
				toolCallId: string,
				params: unknown,
				signal: AbortSignal | undefined,
				onUpdate: unknown,
				ctx: unknown,
			) => Promise<{ content: { text: string }[]; details: { cancelled: boolean } }>
		}

		const result = await tool.execute("call-1", { questions: [] }, undefined, undefined, {
			hasUI: true,
			ui: { custom: vi.fn() },
			sessionManager: {},
			mode: "tui",
		})

		expect(result.content[0]?.text).toContain("No questions provided")
		expect(pi.events.emit).not.toHaveBeenCalled()
	})

	// ─── Execute-path routing (ctx.mode) ───────────────────────────────────────
	//
	// The `questionnaire` tool splits into two code paths depending on `ctx.mode`:
	//   - tui    → ctx.ui.custom(...) with the full question form (tested via the TUI suite)
	//   - other  → promptQuestionnaireFallback(ctx.ui, questions) (RPC, json, print modes)
	//
	// These tests confirm the dispatch in `questionnaire.ts` actually invokes the
	// fallback path in non-tui modes, and the custom-form path in tui mode.
	// The fallback behaviour itself (text, confirm, multi, single) is
	// covered exhaustively in `questionnaire-fallback.test.ts`.

	it("routes non-tui modes through promptQuestionnaireFallback (ui.input, not ui.custom)", async () => {
		const tool = registeredQuestionnaireTool()
		const { ctx, ui } = makeCtx("rpc")
		const result = await tool.execute(
			"call-1",
			{
				questions: [
					{
						id: "name",
						type: "text",
						label: "Name",
						prompt: "What is your name?",
					},
				],
			},
			undefined,
			undefined,
			ctx,
		)
		// Fallback path: a single text question resolves via ui.input, never ui.custom.
		expect(ui.input).toHaveBeenCalledWith("What is your name?")
		expect(ui.custom).not.toHaveBeenCalled()
		expect(result.details.cancelled).toBe(false)
		expect(result.content[0]?.text).toContain("Name")
		expect(result.content[0]?.text).toContain("user wrote")
	})

	it("routes non-tui mode 'json' through the fallback as well", async () => {
		const tool = registeredQuestionnaireTool()
		const { ctx, ui } = makeCtx("json")
		await tool.execute(
			"call-1",
			{
				questions: [
					{
						id: "ship",
						type: "confirm",
						label: "Ship",
						prompt: "Ship it?",
					},
				],
			},
			undefined,
			undefined,
			ctx,
		)
		expect(ui.confirm).toHaveBeenCalled()
		expect(ui.custom).not.toHaveBeenCalled()
	})

	it("drops a cancelled questionnaire waiting behind a permission prompt", async () => {
		const tool = registeredQuestionnaireTool()
		const { ctx, ui } = makeCtx("tui")
		let dismiss!: () => void
		const approval = sessionPromptQueue(ctx.sessionManager).enqueue(
			() =>
				new Promise<void>((resolve) => {
					dismiss = resolve
				}),
		)
		const abort = new AbortController()
		const pending = tool.execute(
			"q",
			{ questions: [{ id: "ship", type: "confirm", prompt: "Ship it?" }] },
			abort.signal,
			undefined,
			ctx,
		)
		expect(ui.custom).not.toHaveBeenCalled()
		abort.abort(new Error("Turn stopped"))
		await expect(pending).rejects.toThrow("Turn stopped")
		dismiss()
		await approval
		expect(ui.custom).not.toHaveBeenCalled()
	})

	it("routes mode 'tui' through ctx.ui.custom (not the fallback)", async () => {
		const tool = registeredQuestionnaireTool()
		const { ctx, ui } = makeCtx("tui")
		const result = await tool.execute(
			"call-1",
			{
				questions: [{ id: "name", type: "text", prompt: "What is your name?" }],
			},
			undefined,
			undefined,
			ctx,
		)
		expect(ui.custom).toHaveBeenCalled()
		// TUI form handles its own input via editor — the fallback's ui.input must NOT be called.
		expect(ui.input).not.toHaveBeenCalled()
		expect(result.details.cancelled).toBe(false)
		// The cooking animation is hidden while the form has focus, then restored.
		expect(ui.setWorkingVisible).toHaveBeenCalledWith(false)
		expect(ui.setWorkingVisible).toHaveBeenLastCalledWith(true)
	})
})
