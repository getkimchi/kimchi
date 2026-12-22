import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	SessionEntry,
	Theme,
} from "@earendil-works/pi-coding-agent"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { isAcpSessionHost } from "../../modes/acp/state.js"
import { isResourceEnabled } from "../../resources/store.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { STEER_EVENTS } from "../steer-events.js"
import { classifyToolError } from "../telemetry/handlers/tool-error-classification.js"
import { extractToolResultText } from "../telemetry/handlers/tools.js"
import {
	__resetCheckinGate,
	claimGateBlockedWork,
	consumeCodemodeBlockedWorkReminder,
	disposeCheckinGateSession,
	getPendingCheckins,
	hasEffectivePendingCheckin,
	isGateBlockedToolCall,
} from "./checkin-gate.js"
import { TODO_CUSTOM_ENTRY_TYPE } from "./constants.js"
import todosExtension from "./index.js"
import { __resetReconciliationBookkeeping, getInputRevision } from "./reconciliation.js"
import {
	__resetTodoStore,
	applyWriteTodos,
	GLOBAL_TODO_SCOPE,
	getTodosForScope,
	getWorkToolCalls,
	hasEverHadTodos,
} from "./store.js"
import { TODO_TOOL_NAMES, TODOS_TOOL_NAME } from "./tool.js"
import { TODO_TOOL_RESULT_SCHEMA_VERSION, type TodoStatus } from "./types.js"
import { __resetTodoCrowding, claimTodoCrowding, isTodoCrowdingActive } from "./widget.js"

vi.mock("../../resources/store.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../resources/store.js")>()
	return {
		...actual,
		isResourceEnabled: vi.fn(() => true),
	}
})

vi.mock("../../modes/acp/state.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../modes/acp/state.js")>()
	return {
		...actual,
		isAcpSessionHost: vi.fn(() => false),
	}
})

const isAcpSessionHostMock = vi.mocked(isAcpSessionHost)
const isResourceEnabledMock = vi.mocked(isResourceEnabled)

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme

function createTodosHarness(activeTools: string[] = [...TODO_TOOL_NAMES]) {
	const mock = createExtensionApi()
	mock.setActiveTools(activeTools)
	todosExtension(mock.api)
	let deliveredStaleness = 0

	return {
		/** Invoke every handler registered for `event`, returning the last
		 * handler's result (the todos extension is the only registrant). */
		async fire(event: string, payload: unknown, ctx: ExtensionContext) {
			const results = await mock.emit(event, payload, ctx)
			return results.at(-1)
		},
		async deliverStaleness(ctx: ExtensionContext) {
			const calls = steerCallsByReason(mock.sendMessage, "staleness")
			for (const call of calls.slice(deliveredStaleness)) {
				const [message] = call as [Parameters<ExtensionAPI["sendMessage"]>[0]]
				await mock.emit("message_start", { message: { role: "custom", timestamp: 1, ...message } }, ctx)
			}
			deliveredStaleness = calls.length
		},
		appendEntry: mock.appendEntry,
		sendMessage: mock.sendMessage,
		setActiveTools: mock.setActiveTools,
		events: mock.api.events,
		/** Registered tool definition, typed as the real ToolDefinition. */
		registeredTool: mock.getRegisteredTool,
	}
}

/** sendMessage calls that are NOT persisted todo-state blocks. Reconciliation
 *  semantics under test: state_sync blocks persist on every store change, so
 *  they must be filtered out before asserting "no follow-ups were sent". */
function nonStateSyncCalls(sendMessage: unknown): unknown[][] {
	return vi
		.mocked(sendMessage as ExtensionAPI["sendMessage"])
		.mock.calls.filter(([message]) => (message as { details?: { reason?: string } }).details?.reason !== "state_sync")
}

function steerCallsByReason(sendMessage: unknown, reason: string): unknown[][] {
	return vi
		.mocked(sendMessage as ExtensionAPI["sendMessage"])
		.mock.calls.filter(([message]) => (message as { details?: { reason?: string } }).details?.reason === reason)
}

/** Receive a genuine immediate (steered/idle) user input without delivering
 *  it: the input is recorded for attribution, but nothing arms — the revision
 *  advances and the check arms when its user message enters history
 *  (message_start). Tests asserting the window between receipt and delivery
 *  use this, then deliver explicitly. */
function receiveInput(
	harness: ReturnType<typeof createTodosHarness>,
	ctx: ExtensionContext,
	text = "Now do it differently",
): Promise<unknown> {
	return harness.fire("input", { type: "input", text, source: "interactive" }, ctx)
}

/** Deliver a user message: the revision advances and the check arms here, in
 *  step with the model seeing the direction. Shared by every describe that
 *  arms the check via user input. */
function deliverInput(
	harness: ReturnType<typeof createTodosHarness>,
	ctx: ExtensionContext,
	text = "Now do it differently",
): Promise<unknown> {
	return harness.fire(
		"message_start",
		{ type: "message_start", message: { role: "user", content: [{ type: "text", text }] } },
		ctx,
	)
}

/** Fire a genuine immediate (steered/idle) user input and its delivery — the
 *  common case: receipt and delivery bracket no other events. */
async function fireInput(
	harness: ReturnType<typeof createTodosHarness>,
	ctx: ExtensionContext,
	text = "Now do it differently",
): Promise<void> {
	await receiveInput(harness, ctx, text)
	await deliverInput(harness, ctx, text)
}

function createContext(
	sessionId: string,
	branch: SessionEntry[],
	options: { hasPendingMessages?: boolean; hasUI?: boolean; ui?: ExtensionContext["ui"] } = {},
): ExtensionContext {
	return {
		hasUI: options.hasUI ?? false,
		cwd: "/test",
		ui: options.ui,
		hasPendingMessages: () => options.hasPendingMessages ?? false,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => branch,
		},
	} as unknown as ExtensionContext
}

/** createContext plus the tool-execution surface; required when a test invokes
 *  registeredTool(...).execute(..., ctx) directly (pi passes an ExtensionToolContext). */
function createToolContext(
	sessionId: string,
	branch: SessionEntry[],
	options: { hasPendingMessages?: boolean; hasUI?: boolean; ui?: ExtensionContext["ui"] } = {},
): ExtensionToolContext {
	return {
		...(createContext(sessionId, branch, options) as unknown as object),
		tools: [],
		executeTool: () => Promise.reject(new Error("executeTool not supported by this mock")),
	} as unknown as ExtensionToolContext
}

function terminalTurn(stopReason = "end_turn"): unknown {
	return { message: { role: "assistant", content: [], stopReason }, toolResults: [] }
}

function terminalTurnWithText(text = "Done."): unknown {
	return { message: { role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn" }, toolResults: [] }
}

function toolCall(toolName: string): unknown {
	return {
		type: "tool_call",
		toolCallId: `call-${toolName}`,
		toolName,
		input: toolName === "bash" ? { command: "ls" } : {},
	}
}

function writeTodosEntry(
	id: string,
	content: string,
	status: TodoStatus = "pending",
	toolName: string = TODOS_TOOL_NAME,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: `tool-${id}`,
			toolName,
			content: [{ type: "text", text: "Updated 1 todos." }],
			details: {
				schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
				scope: { kind: "global" },
				todos: [{ id: 1, content, status }],
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		},
	} as unknown as SessionEntry
}

function customTodosEntry(id: string, content: string, status: TodoStatus = "pending"): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		customType: TODO_CUSTOM_ENTRY_TYPE,
		data: {
			schemaVersion: TODO_TOOL_RESULT_SCHEMA_VERSION,
			scope: { kind: "global" },
			todos: [{ id: 1, content, status }],
			updatedAt: "2026-01-01T00:00:00.000Z",
		},
	} as unknown as SessionEntry
}

describe("todos extension session state", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("restores todos from the active session branch instead of the previous store", async () => {
		const harness = createTodosHarness()
		applyWriteTodos({ todos: [{ content: "stale previous session", status: "pending" }] }, "previous-session")

		await harness.fire(
			"session_start",
			{ reason: "resume" },
			createContext("resumed-session", [
				writeTodosEntry("a", "superseded resumed todo"),
				writeTodosEntry("b", "current resumed todo", "in_progress"),
			]),
		)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "resumed-session").map((todo) => todo.content)).toEqual([
			"current resumed todo",
		])
	})

	it("drops crowding claims left unreleased when the session shuts down", async () => {
		// Regression: a questionnaire still open at shutdown never reached its
		// release, so the todo strip stayed collapsed for the process lifetime.
		__resetTodoCrowding()
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "startup" }, ctx)
		const releaseQuestionnaire = claimTodoCrowding("questionnaire")

		await harness.fire("session_shutdown", {}, ctx)

		expect(isTodoCrowdingActive()).toBe(false)
		releaseQuestionnaire()
		expect(isTodoCrowdingActive()).toBe(false)
	})

	it("clears stale todos when the replacement session has no todo history", async () => {
		const harness = createTodosHarness()
		applyWriteTodos({ todos: [{ content: "stale previous session", status: "pending" }] }, "previous-session")

		await harness.fire("session_start", { reason: "fork" }, createContext("forked-session", []))

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "forked-session")).toEqual([])
	})

	it("replays todos when the active session tree branch changes", async () => {
		const harness = createTodosHarness()
		await harness.fire(
			"session_start",
			{ reason: "resume" },
			createContext("session", [writeTodosEntry("a", "root todo")]),
		)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session").map((todo) => todo.content)).toEqual(["root todo"])

		await harness.fire(
			"session_tree",
			{ oldLeafId: "a", newLeafId: "b" },
			createContext("session", [writeTodosEntry("b", "branch todo", "in_progress")]),
		)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session").map((todo) => todo.content)).toEqual(["branch todo"])
	})

	it("restores slash-command todo edits from custom entries", async () => {
		const harness = createTodosHarness()

		await harness.fire(
			"session_start",
			{ reason: "resume" },
			createContext("session", [customTodosEntry("c", "command todo")]),
		)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session").map((todo) => todo.content)).toEqual(["command todo"])
	})

	it("restores todos from every todo tool result", async () => {
		for (const toolName of TODO_TOOL_NAMES) {
			__resetTodoStore()
			const harness = createTodosHarness()

			await harness.fire(
				"session_start",
				{ reason: "resume" },
				createContext("session", [writeTodosEntry("u", `${toolName} todo`, "completed", toolName)]),
			)

			expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session").map((todo) => todo.content)).toEqual([`${toolName} todo`])
			expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session")[0]?.status).toBe("completed")
		}
	})

	it("restores todos from legacy write_todos tool results", async () => {
		const harness = createTodosHarness()

		await harness.fire(
			"session_start",
			{ reason: "resume" },
			createContext("session", [writeTodosEntry("legacy", "legacy todo", "in_progress", "write_todos")]),
		)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session").map((todo) => todo.content)).toEqual(["legacy todo"])
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session")[0]?.status).toBe("in_progress")
	})

	it("does not inject hidden todo steers for non-todo tool calls", async () => {
		const harness = createTodosHarness()
		const result = await harness.fire("tool_call", toolCall("bash"), createContext("session", []))

		expect(result).toEqual({ block: false })
		expect(harness.appendEntry).not.toHaveBeenCalled()
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})
})

describe("passive staleness counter", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("persists the todo state block as a hidden steer on todo writes", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "check work", status: "in_progress" }] }, "session")

		const stateSync = steerCallsByReason(harness.sendMessage, "state_sync")
		expect(stateSync).toHaveLength(1)
		const [message, options] = stateSync[0] as [
			{ customType?: string; display?: boolean; content?: string },
			{ deliverAs?: string },
		]
		expect(message.customType).toBe("todo-state")
		expect(message.display).toBe(false)
		expect(options.deliverAs).toBe("steer")
		expect(message.content).toMatch(/^<system-reminder>\n/)
		expect(message.content).toMatch(/\n<\/system-reminder>$/)
		expect(message.content).toContain("## Current Todos")
		expect(message.content).toContain("check work")

		// Two no-op turns must not persist additional blocks.
		await harness.fire("turn_end", terminalTurn(), ctx)
		await harness.fire("turn_end", terminalTurnWithText(), ctx)
		expect(steerCallsByReason(harness.sendMessage, "state_sync")).toHaveLength(1)
	})

	it("does not inject todo state inside the context event (no tail push)", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "check work", status: "in_progress" }] }, "session")

		const result = (await harness.fire("context", { messages: [] }, ctx)) as
			| { messages: Array<{ role?: string; content?: string }> }
			| undefined
		expect(result).toBeUndefined()
	})

	it("does not send reconciliation follow-ups after terminal turns", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "still active", status: "in_progress" }] }, "session")
		await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		await harness.fire("turn_end", terminalTurnWithText(), ctx)

		// No reconciliation follow-up should be sent — the old forced-turn
		// mechanism has been removed. Only the persisted state block is sent.
		expect(nonStateSyncCalls(harness.sendMessage)).toHaveLength(0)
	})

	it("does not send reconciliation follow-ups even after multiple terminal stops", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "still active", status: "in_progress" }] }, "session")
		await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		await harness.fire("turn_end", terminalTurnWithText(), ctx)
		await harness.fire("turn_end", terminalTurnWithText(), ctx)
		await harness.fire("turn_end", terminalTurnWithText(), ctx)

		expect(nonStateSyncCalls(harness.sendMessage)).toHaveLength(0)
	})

	it("does not reconcile immediately after only writing todos", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "new plan", status: "pending" }] }, "session")
		await harness.fire("turn_end", terminalTurn(), ctx)

		expect(nonStateSyncCalls(harness.sendMessage)).toHaveLength(0)
	})

	it("resyncs the active todo widget on terminal turns after the TUI clears widgets", async () => {
		const harness = createTodosHarness()
		const setWidget = vi.fn()
		const ctx = createContext("session", [], {
			hasUI: true,
			ui: { theme, setWidget, setStatus: vi.fn() } as unknown as ExtensionContext["ui"],
		})
		await harness.fire("session_start", { reason: "new" }, ctx)

		applyWriteTodos({ todos: [{ content: "visible active todo", status: "in_progress" }] }, "session")
		const component = setWidget.mock.calls[0][1]
		const instance = component({ requestRender: vi.fn() }, theme)
		instance.dispose()

		await harness.fire("turn_end", terminalTurn(), ctx)

		expect(setWidget).toHaveBeenCalledTimes(2)
		expect(nonStateSyncCalls(harness.sendMessage)).toHaveLength(0)
	})

	it("does not reconcile on non-terminal turns", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)
		applyWriteTodos({ todos: [{ content: "still active", status: "in_progress" }] }, "session")
		await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)

		await harness.fire("turn_end", { message: { role: "assistant", stopReason: "aborted" }, toolResults: [] }, ctx)
		await harness.fire("turn_end", { message: { role: "assistant" }, toolResults: [{}] }, ctx)
		await harness.fire("turn_end", terminalTurn(), createContext("session", [], { hasPendingMessages: true }))

		expect(nonStateSyncCalls(harness.sendMessage)).toHaveLength(0)
	})

	it("isolates todos between concurrent sessions", async () => {
		const harness = createTodosHarness()
		const ctxA = createContext("session-a", [writeTodosEntry("a1", "alpha for A", "in_progress")])
		const ctxB = createContext("session-b", [])

		await harness.fire("session_start", { reason: "new" }, ctxA)
		await harness.fire("session_start", { reason: "new" }, ctxB)

		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-a").map((todo) => todo.content)).toEqual(["alpha for A"])
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-b")).toEqual([])

		// Writes targeted at session-b must not bleed into session-a.
		applyWriteTodos({ todos: [{ content: "beta for B", status: "pending" }] }, "session-b")
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-a").map((todo) => todo.content)).toEqual(["alpha for A"])
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session-b").map((todo) => todo.content)).toEqual(["beta for B"])
	})
})

describe("early todo nudge", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("fires when the model does multi-step work without ever creating a todo list", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		// Ten successful non-todo tool calls, no list ever created. The one-shot
		// nudge threshold is 5, so it should have fired.
		for (let i = 0; i < 10; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		expect(harness.sendMessage).toHaveBeenCalledTimes(1)
		expect(vi.mocked(harness.sendMessage).mock.calls[0]?.[0]).toMatchObject({
			details: { reason: "early_nudge" },
		})
	})

	it("does not fire when the session already has a todo list", async () => {
		const harness = createTodosHarness()
		// Resumed session: the branch already contains a todo list.
		const ctx = createContext("session", [writeTodosEntry("a", "restored work", "in_progress")])
		await harness.fire("session_start", { reason: "resume" }, ctx)
		expect(getTodosForScope(GLOBAL_TODO_SCOPE, "session")).toHaveLength(1)

		for (let i = 0; i < 10; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		expect(steerCallsByReason(harness.sendMessage, "early_nudge")).toHaveLength(0)
	})

	it("fires only once even if the model continues without creating a list", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		for (let i = 0; i < 20; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		expect(harness.sendMessage).toHaveBeenCalledTimes(1)
	})

	it("delivers the nudge as a steer, never a follow-up", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		for (let i = 0; i < 10; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		expect(vi.mocked(harness.sendMessage).mock.calls[0]?.[1]).toEqual({ deliverAs: "steer" })
	})

	it("does not fire when the model creates a todo list before the threshold", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		// Three tool calls, then create a todo list (below threshold of 5).
		for (let i = 0; i < 3; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}
		applyWriteTodos({ todos: [{ content: "work", status: "in_progress" }] }, "session")
		expect(hasEverHadTodos("session")).toBe(true)

		// More tool calls — nudge should not fire because the session has had todos.
		for (let i = 0; i < 10; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		expect(steerCallsByReason(harness.sendMessage, "early_nudge")).toHaveLength(0)
	})

	it("emits steer:fired with kind todo_early_nudge when the nudge fires", async () => {
		const harness = createTodosHarness()
		const ctx = createContext("session", [])
		await harness.fire("session_start", { reason: "new" }, ctx)

		for (let i = 0; i < 10; i++) {
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		const fired = vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:fired")
		expect(fired).toHaveLength(1)
		expect(fired[0]?.[1]).toMatchObject({ kind: "todo_early_nudge", reason: "early_nudge" })
	})

	it("kill switch: KIMCHI_DISABLE_NUDGE_TODO_EARLY=1 suppresses the steer and the event", async () => {
		process.env.KIMCHI_DISABLE_NUDGE_TODO_EARLY = "1"
		try {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)

			for (let i = 0; i < 10; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}

			expect(steerCallsByReason(harness.sendMessage, "early_nudge")).toHaveLength(0)
			expect(vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:fired")).toHaveLength(0)
		} finally {
			delete process.env.KIMCHI_DISABLE_NUDGE_TODO_EARLY
		}
	})

	describe("early nudge outcome events", () => {
		it("todo write within the outcome window after the nudge → steer:outcome complied", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)

			// Fire the nudge (threshold 5).
			for (let i = 0; i < 6; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}
			// Adopt within the window (3): a todo write counts as compliance.
			applyWriteTodos({ todos: [{ content: "work", status: "in_progress" }] }, "session")
			await harness.fire("tool_execution_end", { toolName: "todos", isError: false }, ctx)

			const outcomes = vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:outcome")
			expect(outcomes).toHaveLength(1)
			expect(outcomes[0]?.[1]).toMatchObject({ kind: "todo_early_nudge", outcome: "complied" })
		})

		it("a confirm result inside the nudge window is not compliance and not work", async () => {
			// The guard must run BEFORE the write branch: a confirm made no
			// store change, so it clears nothing and counts for nothing.
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)

			// Fire the nudge (threshold 5).
			for (let i = 0; i < 6; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}
			// A todos() call whose result is a confirm: no "complied" outcome.
			await harness.fire(
				"tool_execution_end",
				{
					toolName: "todos",
					isError: false,
					result: {
						details: { schemaVersion: 3, scope: { kind: "global" }, todos: [], confirm: true, inputRevision: 0 },
					},
				},
				ctx,
			)
			let outcomes = vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:outcome")
			expect(outcomes).toHaveLength(0)

			// The window expires instead, emitting repeated exactly once.
			for (let i = 0; i < 6; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}
			outcomes = vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:outcome")
			expect(outcomes).toHaveLength(1)
			expect(outcomes[0]?.[1]).toMatchObject({ kind: "todo_early_nudge", outcome: "repeated" })
		})

		it("window expiry with no todo write → steer:outcome repeated (once)", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)

			for (let i = 0; i < 12; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}

			const outcomes = vi.mocked(harness.events.emit).mock.calls.filter(([channel]) => channel === "steer:outcome")
			expect(outcomes).toHaveLength(1)
			expect(outcomes[0]?.[1]).toMatchObject({ kind: "todo_early_nudge", outcome: "repeated" })
		})
	})

	describe("staleness threshold steers", () => {
		it("fires recurring reminders every 10 successful work calls with no ceiling, resetting on todo write", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "long task", status: "in_progress" }] }, "session")

			const stalenessCalls = () => steerCallsByReason(harness.sendMessage, "staleness")
			for (let count = 1; count <= 30; count++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
				expect(stalenessCalls()).toHaveLength(Math.floor(count / 10))
			}
			for (const [index, boundary] of [10, 20, 30].entries()) {
				const message = stalenessCalls()[index]?.[0] as { content: string }
				expect(message.content).toContain(`${boundary} changes`)
				expect(message.content).toMatch(/^<system-reminder>\n/)
				expect(stalenessCalls()[index]?.[1]).toEqual({ deliverAs: "steer" })
			}
			// Wording strengthens from the third boundary (30) onward.
			expect((stalenessCalls()[2]?.[0] as { content: string }).content).toContain("remove obsolete items")

			// A todo write resets the schedule: the next reminder needs 10
			// additional successful work calls.
			applyWriteTodos(
				{ todos: [{ id: 1, content: "long task", status: "in_progress", note: "Progress recorded" }] },
				"session",
			)
			for (let count = 1; count <= 9; count++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
				expect(stalenessCalls()).toHaveLength(3)
			}
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			await harness.deliverStaleness(ctx)
			expect(stalenessCalls()).toHaveLength(4)
		})

		it("keeps reminding at every multiple of 10 beyond 85 with no final ceiling", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "long task", status: "in_progress" }] }, "session")

			for (let count = 1; count <= 83; count++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
			}
			let stalenessCalls = steerCallsByReason(harness.sendMessage, "staleness")
			expect(stalenessCalls).toHaveLength(8)

			for (let count = 84; count <= 90; count++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
			}
			stalenessCalls = steerCallsByReason(harness.sendMessage, "staleness")
			expect(stalenessCalls).toHaveLength(9)
			const last = stalenessCalls[8]?.[0] as { content: string; details?: { threshold?: number } }
			expect(last.content).toContain("90 changes")
		})

		it("reminders continue with the check-in gate disabled — blocking never masks the interval behavior", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "long task", status: "in_progress" }] }, "session")

			// The check-in kill switch releases enforcement entirely; the
			// staleness schedule is governed by its own switch and must keep
			// ticking. Every work call is admitted (nothing is blocked) and the
			// reminders recur at 10, 20, and 30 — the stronger wording — with
			// no hard blocking to mask the interval behavior.
			process.env.KIMCHI_DISABLE_NUDGE_TODO_CHECKIN = "1"
			try {
				const stalenessCalls = () => steerCallsByReason(harness.sendMessage, "staleness")
				for (let count = 1; count <= 30; count++) {
					const admitted = await harness.fire(
						"tool_call",
						{ type: "tool_call", toolCallId: `w-${count}`, toolName: "bash", input: {} },
						ctx,
					)
					expect(admitted).toEqual({ block: false })
					await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
					await harness.deliverStaleness(ctx)
					expect(stalenessCalls()).toHaveLength(Math.floor(count / 10))
				}
				const last = stalenessCalls()[2]?.[0] as { content: string }
				expect(last.content).toContain("30 changes")
				expect(last.content).toContain("remove obsolete items or complete items whose work is done")
			} finally {
				delete process.env.KIMCHI_DISABLE_NUDGE_TODO_CHECKIN
			}
		})

		it("does not fire when the current scope has no todos", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)

			// No list ever created: work calls only trigger the early nudge.
			for (let i = 0; i < 12; i++) {
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			}
			expect(steerCallsByReason(harness.sendMessage, "staleness")).toHaveLength(0)
		})
	})

	describe("todo check-in gate", () => {
		const fireWork = (harness: ReturnType<typeof createTodosHarness>, ctx: ExtensionContext, toolCallId: string) =>
			harness.fire("tool_call", { type: "tool_call", toolCallId, toolName: "bash", input: {} }, ctx)

		beforeEach(() => {
			__resetTodoStore()
			__resetCheckinGate()
			__resetReconciliationBookkeeping()
			isResourceEnabledMock.mockReturnValue(true)
		})

		it("requires reconciliation after user input before admitting work tools", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			// The list exists from an earlier assistant write (reconciled at
			// revision 0), so pre-input work flows.
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			expect(await fireWork(harness, ctx, "w0")).toEqual({ block: false })

			await fireInput(harness, ctx)
			const result = await fireWork(harness, ctx, "w1")
			expect(result).toMatchObject({ block: true })
			expect((result as { reason?: string }).reason).toContain("check-in pending (input revision 1)")
			// Byte-exact head pin: the telemetry classifier regex-matches this
			// shape, so the contract is asserted against literals, not constants.
			expect((result as { reason?: string }).reason).toMatch(/^⏸ Todo check-in pending \(input revision 1\)\. /)
			expect((result as { reason?: string }).reason).toContain("[in_progress] #1 task")
			expect((result as { reason?: string }).reason).toContain("confirm it with todos, passing {confirm: 1}")

			// No instruction steer is queued at receipt (ordering hazard); the
			// block reason above carries the instructions.
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)

			// Repeated blocked calls keep returning instructions without new steers.
			await fireWork(harness, ctx, "w2")
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)

			// Reconciliation tools pass through while the gate is open.
			expect(
				await harness.fire("tool_call", { type: "tool_call", toolCallId: "m1", toolName: "todos", input: {} }, ctx),
			).toEqual({ block: false })
			expect(
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: "c1", toolName: "todos", input: { confirm: 1 } },
					ctx,
				),
			).toEqual({ block: false })
		})

		it("admits codemode wrappers so nested reconciliation can close the gate without admitting nested work", async () => {
			const harness = createTodosHarness(["codemode", ...TODO_TOOL_NAMES])
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			const outer = { type: "tool_call", toolCallId: "codemode-1", toolName: "codemode", input: { code: "..." } }
			expect(await harness.fire("tool_call", outer, ctx)).toEqual({ block: false })

			const nestedWork = {
				type: "tool_call",
				toolCallId: "codemode-1/1",
				parentToolCallId: "codemode-1",
				toolName: "bash",
				input: { command: "printf guarded" },
			}
			expect(await harness.fire("tool_call", nestedWork, ctx)).toMatchObject({ block: true })

			const nestedConfirm = {
				type: "tool_call",
				toolCallId: "codemode-1/2",
				parentToolCallId: "codemode-1",
				toolName: "todos",
				input: { confirm: 1 },
			}
			expect(await harness.fire("tool_call", nestedConfirm, ctx)).toEqual({ block: false })
			await harness.registeredTool("todos").execute("codemode-1/2", { confirm: 1 }, undefined, undefined, ctx)
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await harness.fire("tool_call", { ...nestedWork, toolCallId: "codemode-1/3" }, ctx)).toEqual({
				block: false,
			})
		})

		it("forwards a consumed nested-work reminder to its outer codemode result exactly once", async () => {
			const harness = createTodosHarness(["codemode", ...TODO_TOOL_NAMES])
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			const closeAfterBlockedWork = async (
				outerId: string,
				revision: number,
				commands: string[],
				parentToolName = "codemode",
			) => {
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: outerId, toolName: parentToolName, input: {} },
					ctx,
				)
				for (const [index, command] of commands.entries()) {
					expect(
						await harness.fire(
							"tool_call",
							{
								type: "tool_call",
								toolCallId: `${outerId}/${index + 1}`,
								parentToolCallId: outerId,
								toolName: "bash",
								input: { command },
							},
							ctx,
						),
					).toMatchObject({ block: true })
				}
				const confirmId = `${outerId}/${commands.length + 1}`
				const closing = await harness
					.registeredTool("todos")
					.execute(confirmId, { confirm: revision }, undefined, undefined, ctx)
				await harness.fire(
					"tool_result",
					{
						type: "tool_result",
						toolCallId: confirmId,
						parentToolCallId: outerId,
						toolName: "todos",
						input: { confirm: revision },
						content: closing.content,
						details: closing.details,
						isError: false,
					},
					ctx,
				)
				return closing
			}
			const outerResult = (outerId: string, text: unknown, isError = false) =>
				harness.fire(
					"tool_result",
					{
						type: "tool_result",
						toolCallId: outerId,
						toolName: "codemode",
						input: { code: "..." },
						content: text,
						isError,
					},
					ctx,
				)

			await closeAfterBlockedWork("recovery", 1, ["printf one", "printf two"])
			expect(consumeCodemodeBlockedWorkReminder("other-session", "recovery")).toBeUndefined()
			const result = (await outerResult("recovery", [{ type: "text", text: "recovery complete" }])) as {
				content: Array<{ text: string }>
			}
			// The reminder trails the script output, preserving the header first.
			// Its wording is conditional because the script may have re-issued the
			// blocked work after confirming.
			expect(result.content[0]?.text).toBe("recovery complete")
			expect(result.content[1]?.text).toContain("2 tool calls were blocked by this check-in before it closed")
			expect(result.content[1]?.text).toContain("bash(printf one); bash(printf two)")
			expect(result.content[1]?.text).toContain(
				"If this script did not already do so, re-issue them (or their updated equivalents) now",
			)
			expect(result.content[1]?.text).not.toContain("never executed")
			expect(await outerResult("recovery", [{ type: "text", text: "recovery complete" }])).toBeUndefined()

			await fireInput(harness, ctx, "Again")
			const closing = await closeAfterBlockedWork("already-forwarded", 2, ["printf one"])
			// A script that forwards the nested closing text gets no duplicate
			// prepended to its outer result. This also covers the singular form.
			expect(await outerResult("already-forwarded", closing.content)).toBeUndefined()

			await fireInput(harness, ctx, "Script throws after confirmation")
			await closeAfterBlockedWork("errored-recovery", 3, ["printf error"])
			const errored = (await outerResult("errored-recovery", [{ type: "text", text: "Script error: boom" }], true)) as {
				content: Array<{ text: string }>
			}
			expect(errored.content[0]?.text).toBe("Script error: boom")
			expect(errored.content[1]?.text).toContain("1 tool call was blocked by this check-in before it closed")
			expect(errored.content[1]?.text).toContain("If this script did not already do so, re-issue it")

			await fireInput(harness, ctx, "Nested in an agent")
			await closeAfterBlockedWork("agent-parent", 4, ["printf agent"], "agent")
			expect(consumeCodemodeBlockedWorkReminder("session", "agent-parent")).toBeUndefined()

			await fireInput(harness, ctx, "Wrapper aborts after confirmation")
			await closeAfterBlockedWork("abandoned", 5, ["printf abandoned"])
			await harness.fire("turn_end", terminalTurn("aborted"), ctx)
			expect(consumeCodemodeBlockedWorkReminder("session", "abandoned")).toBeUndefined()
		})

		it("keeps the legacy ACP gate sentence but names the registered todos confirm tool", async () => {
			isAcpSessionHostMock.mockReturnValue(true)
			try {
				const harness = createTodosHarness()
				const ctx = createContext("session", [])
				await harness.fire("session_start", { reason: "new" }, ctx)
				applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
					origin: "tool",
					inputRevision: 0,
				})

				await fireInput(harness, ctx)
				const result = (await fireWork(harness, ctx, "w1")) as { block: boolean; reason?: string }
				const reason = result.reason ?? ""
				expect(result.block).toBe(true)
				expect(reason).toContain("Every non-todo tool is gated")
				expect(reason).toContain("confirm it with todos, passing {confirm: 1}")
				expect(reason).not.toContain("confirm_todos")
			} finally {
				isAcpSessionHostMock.mockReturnValue(false)
			}
		})

		it("registers blocked tool calls for the collapsed transcript display, disposed with the session", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
			expect(isGateBlockedToolCall("w1")).toBe(true)
			// Reconciliation calls admitted while gated are never registered.
			expect(
				await harness.fire("tool_call", { type: "tool_call", toolCallId: "m1", toolName: "todos", input: {} }, ctx),
			).toEqual({ block: false })
			expect(isGateBlockedToolCall("m1")).toBe(false)

			// Reconciliation releases the gate but the historical row stays
			// collapsed; the entry leaves only with the session.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
			expect(isGateBlockedToolCall("w1")).toBe(true)
			disposeCheckinGateSession("session")
			expect(isGateBlockedToolCall("w1")).toBe(false)
		})

		it("names swallowed work calls in the block reason and keeps a re-issue ledger for the closing surface", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			// Path-bearing and command-bearing calls are described by their target
			// / first line, so the reminder can name what to re-issue.
			const write = await harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "w1", toolName: "write", input: { path: "README.md", content: "new" } },
				ctx,
			)
			expect(write).toMatchObject({ block: true })
			expect((write as { reason?: string }).reason).toContain(
				"Blocked work calls are NOT executed and are never replayed — after reconciling or confirming, re-issue them",
			)

			const bash = await harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "w2", toolName: "bash", input: { command: "git status\nsecond line" } },
				ctx,
			)
			expect(bash).toMatchObject({ block: true })

			// The closing write releases the gate and the swallowed calls become
			// claimable exactly once for the re-issue reminder.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(claimGateBlockedWork("session")).toEqual(["write(README.md)", "bash(git status)"])
			expect(claimGateBlockedWork("session")).toEqual([])
		})

		it("keeps path descriptions one line and bounded", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			await harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "w1", toolName: "write", input: { path: `${"a".repeat(250)}.txt` } },
				ctx,
			)
			await harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "w2", toolName: "write", input: { path: "real/path.txt\nsecond line" } },
				ctx,
			)

			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			// A 254-char path caps at 200; a multiline path keeps only its first line.
			expect(claimGateBlockedWork("session")).toEqual([`write(${"a".repeat(200)})`, "write(real/path.txt)"])
		})

		it("blocks safely when a work call carries no input, degrading to the tool name", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			// A malformed event must not take the block decision down with it.
			const result = await harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "w1", toolName: "bash", input: null },
				ctx,
			)
			expect(result).toMatchObject({ block: true })

			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(claimGateBlockedWork("session")).toEqual(["bash"])
		})

		it("surfaces the re-issue reminder on the closing todo write's own result, drained once", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)

			expect(
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: "w1", toolName: "bash", input: { command: "git status -sb" } },
					ctx,
				),
			).toMatchObject({ block: true })

			// The real executor closes the gate through the production store subscriber,
			// and its own result text carries the reminder.
			const toolCtx = createToolContext("session", [])
			const todosTool = harness.registeredTool("todos")
			const result = await todosTool.execute(
				"m1",
				{ update: [{ id: 1, status: "pending" }] },
				undefined,
				undefined,
				toolCtx,
			)
			const text = result.content[0].type === "text" ? result.content[0].text : ""
			expect(text).toContain("Applied todo edits in global: updated #1.")
			expect(text).toContain("1 tool call was blocked by this check-in and never executed (bash(git status -sb))")
			expect(text).toContain("Re-issue it (or its updated equivalent) now")

			// Drained: a later write carries no reminder.
			const again = await todosTool.execute(
				"m2",
				{ update: [{ id: 1, status: "in_progress" }] },
				undefined,
				undefined,
				toolCtx,
			)
			const againText = again.content[0].type === "text" ? again.content[0].text : ""
			expect(againText).toBe("Applied todo edits in global: updated #1.")
		})

		it("arms the gate without queueing an instruction steer — the block reason carries the instructions", async () => {
			// Any instruction sent around the user's message races the steering
			// queue: upstream awaits all input handlers before enqueueing the
			// message, and later-registered handlers park on real I/O (@file
			// reads, clipboard vision gate), so even a deferred send can be
			// delivered ahead of — and mistaken for — the message it refers to.
			// The gate arms at delivery (message_start); reconciliation instructions
			// ride the first blocked work tool instead.
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			await fireInput(harness, ctx, "Change of course")
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)
			expect(getPendingCheckins("session")).toHaveLength(1)

			const result = await fireWork(harness, ctx, "w1")
			expect(result).toMatchObject({ block: true })
			expect((result as { reason?: string }).reason).toContain("check-in pending (input revision 1)")
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)
		})

		it("coalesces rapid inputs into the newest revision without queuing steers", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			await fireInput(harness, ctx, "First redirection")
			await fireInput(harness, ctx, "Second redirection")

			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)
			const pending = getPendingCheckins("session")
			expect(pending).toHaveLength(1)
			expect(pending[0]?.inputRevision).toBe(2)
			const result = await fireWork(harness, ctx, "w1")
			expect((result as { reason?: string }).reason).toContain("check-in pending (input revision 2)")
		})

		it("labels the plan-submission reminder as a harness message, not the user's", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await harness.fire("tool_execution_end", { toolName: "submit_plan", isError: false }, ctx)

			const [message] = steerCallsByReason(harness.sendMessage, "plan_submission")[0] as [
				{ customType: string; display: boolean; content: string },
			]
			expect(message.customType).toBe("todo-checkin")
			expect(message.display).toBe(false)
			expect(message.content).toContain("harness reminder, not the user's message")
		})

		it("releases work after a real write and after a successful confirmation", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// A real assistant write against the admitted revision reconciles.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })

			// Newer input re-arms the check; a matching confirmation releases it.
			await fireInput(harness, ctx, "Second thought")
			expect(await fireWork(harness, ctx, "w3")).toMatchObject({ block: true })
			await harness.registeredTool("todos").execute("c1", { confirm: 2 }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w4")).toEqual({ block: false })
		})

		it("a stale-revision confirmation keeps work blocked", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			await harness.registeredTool("todos").execute("c1", { confirm: 0 }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w2")).toMatchObject({ block: true })

			await harness.registeredTool("todos").execute("c2", { confirm: 5 }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w3")).toMatchObject({ block: true })

			await harness.registeredTool("todos").execute("c3", { confirm: 1 }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w4")).toEqual({ block: false })
		})

		it("a write admitted before newer user input cannot satisfy the newer check", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)

			// Admit a todos write under revision 1…
			await harness.fire("tool_call", { type: "tool_call", toolCallId: "m1", toolName: "todos", input: {} }, ctx)
			// …then newer input arrives before the write executes.
			await fireInput(harness, ctx, "Changed my mind")
			await harness
				.registeredTool("todos")
				.execute("m1", { update: [{ id: 1, status: "pending" }] }, undefined, undefined, ctx)

			// The write acknowledged revision 1 only; the revision-2 check stays pending.
			expect(getPendingCheckins("session")).toHaveLength(1)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
		})

		it("a reconciliation tool admitted in the same batch passes while work tools stay blocked", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)

			// Parallel batch admission: both calls are admitted before either
			// executes. The reconciliation tool passes, but the work tool admitted
			// before the reconciliation completed is still blocked — execution
			// order within a batch must not be assumed.
			expect(
				await harness.fire("tool_call", { type: "tool_call", toolCallId: "m1", toolName: "todos", input: {} }, ctx),
			).toEqual({ block: false })
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// The blocked work call never executed — no work side effects: the
			// cumulative work counter did not age.
			expect(getWorkToolCalls("session")).toBe(0)

			// Once the admitted reconciliation executes, later admissions pass.
			await harness
				.registeredTool("todos")
				.execute("m1", { update: [{ id: 1, status: "pending" }] }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})

		it("a work call admitted before newer input finishes; subsequent admissions pass the check", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// Admitted while no check is pending.
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })

			// Newer input arrives while the admitted call is executing…
			await fireInput(harness, ctx)
			// …the already-admitted call still finishes (nothing revokes it)…
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
			// …but subsequent admissions must pass the newer check first.
			expect(await fireWork(harness, ctx, "w2")).toMatchObject({ block: true })
		})

		it("a work tool admitted between input receipt and delivery executes; the first admission after delivery is blocked", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// The gate only holds work against direction the model has seen:
			// receipt records the input, and the window between receipt and the
			// message entering history admits freely.
			expect(await fireWork(harness, ctx, "before-input")).toEqual({ block: false })
			await receiveInput(harness, ctx, "Change direction")
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "in-window")).toEqual({ block: false })

			// Delivery arms the check in step with the model seeing the message:
			// the next work admission is blocked with the instructions.
			await deliverInput(harness, ctx, "Change direction")
			expect(getInputRevision("session")).toBe(1)
			const blocked = (await fireWork(harness, ctx, "after-delivery")) as { block: boolean; reason?: string }
			expect(blocked.block).toBe(true)
			expect(blocked.reason).toContain("input revision 1")
		})

		it("a swallowed input leaves no wedge — work flows, no confirmation is owed", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// A later input handler consumes the submission ({ action: "handled" },
			// e.g. a cancelled vision gate): no message ever enters history, so the
			// input never gets a revision and no check ever arms.
			await receiveInput(harness, ctx, "cancelled paste")
			expect(getInputRevision("session")).toBe(0)
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })

			// The next delivered input arms against exactly its own revision.
			await fireInput(harness, ctx, "Start over")
			expect(getInputRevision("session")).toBe(1)
			expect(await fireWork(harness, ctx, "w2")).toMatchObject({ block: true })
		})

		it("a steered input delivered after agent_end (parked input handler) still advances and arms", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// A steer received mid-run whose input handler parks past the run's
			// end: its message is enqueued into the idle agent and delivers at the
			// next run's steering poll — the expectation must survive agent_end.
			await receiveInput(harness, ctx, "Steer it")
			await harness.fire("agent_end", {}, ctx)
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "in-the-gap")).toEqual({ block: false })

			await deliverInput(harness, ctx, "Steer it")
			expect(getInputRevision("session")).toBe(1)
			expect(await fireWork(harness, ctx, "after-late-delivery")).toMatchObject({ block: true })
		})

		it("a drained follow-up expectation does not suppress arming for the next rewritten immediate input", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// A follow-up queued mid-run, then aborted before delivery (Esc pull-back
			// / ACP cancel drains upstream's queue): its expectation can never be
			// text-matched by a delivery that will never happen.
			await harness.fire("agent_start", {}, ctx)
			await harness.fire(
				"input",
				{ type: "input", text: "do X later", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire("agent_end", {}, ctx)

			// A rewritten immediate prompt in the NEXT run (skill expansion — its
			// delivered text never matches the recorded text) must still arm:
			// mid-run, only immediate inputs produce user messages, so the refusal
			// to consume positionally must not hide behind the stale queue entry.
			await harness.fire("agent_start", {}, ctx)
			await harness.fire("input", { type: "input", text: "/skill:review", source: "interactive" }, ctx)
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "Review skill: full instructions" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
		})

		it("harness custom messages and unrecorded user messages neither advance the revision nor arm the gate", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// Hidden steers and reminders carry role "custom" — always excluded.
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "custom", customType: "todo-checkin", content: [{ type: "text", text: "reconcile" }] },
				},
				ctx,
			)
			// A hidden steer payload delivered as a custom-typed user message
			// (defense in depth — custom payloads carry role "custom" today) is
			// excluded by the custom-type guard.
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", customType: "todo-checkin", content: [{ type: "text", text: "reconcile" }] },
				},
				ctx,
			)
			// An extension-sourced user message (e.g. a plan-confirmation reply)
			// has no recorded input behind it.
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Plan approved, proceed" } },
				ctx,
			)

			expect(getInputRevision("session")).toBe(0)
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })
		})

		it("an extension message while a rewritten-prompt expectation lingers arms once and self-closes", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// A rewritten skill prompt's expectation lingers unconsumed; an
			// extension-sourced user message (plan-confirmation reply) positionally
			// consumes it — the accepted D5 trade: a visible, closable arm beats
			// silent under-gating.
			await receiveInput(harness, ctx, "/skill:review")
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Plan approved, proceed" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// Closable: confirming the current revision releases work.
			await harness.registeredTool("todos").execute("c1", { confirm: 1 }, undefined, undefined, ctx)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})

		it("defers the check for queued follow-up input until the message is delivered", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// Follow-ups queued mid-run: receipt alone must not advance the
			// revision or arm the gate — the model cannot see these directions
			// until the current run ends, and a blind confirmation would consume
			// the revision before the message lands.
			await harness.fire(
				"input",
				{ type: "input", text: "Do it differently", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire(
				"input",
				{ type: "input", text: "Also add tests", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			expect(getInputRevision("session")).toBe(0)
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })

			// Delivery — the user message entering history — advances the revision
			// and arms the check, in queue order. Deferred deliveries send no
			// separate instruction: the block reason carries the instructions when
			// work resumes.
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: [{ type: "text", text: "Do it differently" }] } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)
			expect(await fireWork(harness, ctx, "w2")).toMatchObject({ block: true })
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)

			// A steered input after the follow-up: receipt records the text only —
			// its message_start is attributed to that input, not to the queued
			// follow-up, and advances the revision there.
			await harness.fire(
				"input",
				{ type: "input", text: "Steering now", source: "interactive", streamingBehavior: "steer" },
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Steering now" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(2)

			// Reconcile, then the second follow-up delivers with its text rewritten
			// after the input event (skill/template expansion, a later handler's
			// transform) — consumed positionally, since no unconsumed immediate
			// input can have produced the message.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 2,
			})
			expect(await fireWork(harness, ctx, "w3")).toEqual({ block: false })
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "Also add tests — expanded" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(3)
			expect(await fireWork(harness, ctx, "w4")).toMatchObject({ block: true })

			// A stale queue entry (dropped by upstream's clearQueue, e.g. an Esc
			// pull-back) cannot double-advance a later resubmission of the same
			// text: the resubmission's message is attributed to its own input.
			await harness.fire(
				"input",
				{ type: "input", text: "continue", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire("input", { type: "input", text: "continue", source: "interactive" }, ctx)
			expect(getInputRevision("session")).toBe(3)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "continue" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(4)
		})

		it("consumes the session's own prompts before follow-up delivery (realistic order)", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// The session's own prompt is delivered while the queue is still
			// empty — its recent entry must still be consumed, or it would block
			// every later follow-up. This prompt's text is rewritten at delivery
			// (skill expansion), so it never text-matches: the positional fallback
			// consumes it and advances there.
			await harness.fire("input", { type: "input", text: "/skill:review", source: "interactive" }, ctx)
			expect(getInputRevision("session")).toBe(0)
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "Review skill: full instructions" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)

			// A follow-up queued during that run, delivered with its text rewritten:
			// the positional fallback now runs (recent was consumed/reset).
			await harness.fire(
				"input",
				{ type: "input", text: "do it differently", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire("agent_end", {}, ctx)
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "do it differently — expanded" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(2)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// Reconcile, then a follow-up whose text repeats an earlier prompt's:
			// the earlier prompt consumed its own recent entry at its message_start,
			// so the repeated text arms the check instead of being swallowed.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 2,
			})
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
			await harness.fire("input", { type: "input", text: "Start the task", source: "interactive" }, ctx)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Start the task" } },
				ctx,
			)
			await harness.fire(
				"input",
				{ type: "input", text: "Start the task", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire("agent_end", {}, ctx)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Start the task" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(4)
		})

		it("a rewritten prompt at run start does not block the same run's rewritten follow-up", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// The run starts with a rewritten prompt (skill expansion): its recent
			// entry never text-matches — consumed positionally at delivery.
			await harness.fire("input", { type: "input", text: "/skill:review", source: "interactive" }, ctx)
			expect(getInputRevision("session")).toBe(0)
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "Review skill: full instructions" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(1)

			// A follow-up queued during that run, delivered BEFORE the agent_end
			// reset reaches it: the empty-queue drop already drained the rewritten
			// prompt's entry, so the positional fallback runs.
			await harness.fire(
				"input",
				{ type: "input", text: "do it differently", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire(
				"message_start",
				{
					type: "message_start",
					message: { role: "user", content: [{ type: "text", text: "do it differently — expanded" }] },
				},
				ctx,
			)
			expect(getInputRevision("session")).toBe(2)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
		})

		it("a swallowed input does not block a later rewritten follow-up", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// A later input handler swallows this input ({ action: "handled" }, e.g. a
			// cancelled vision gate): no message_start follows, so it never gets a
			// revision — there is no pending check to wedge.
			await harness.fire("input", { type: "input", text: "cancelled paste", source: "interactive" }, ctx)
			// The next prompt is delivered and text-matches; the older swallowed entry
			// can never be delivered, so it is dropped with the match.
			await harness.fire("input", { type: "input", text: "Start", source: "interactive" }, ctx)
			await harness.fire("message_start", { type: "message_start", message: { role: "user", content: "Start" } }, ctx)
			expect(getInputRevision("session")).toBe(1)
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})

			// A rewritten follow-up in the same run reaches the positional fallback.
			await harness.fire(
				"input",
				{ type: "input", text: "/skill:review", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Review skill: full instructions" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(2)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
		})

		it("repeated steer texts are consumed one delivery at a time", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await harness.fire("input", { type: "input", text: "Start", source: "interactive" }, ctx)
			await harness.fire("message_start", { type: "message_start", message: { role: "user", content: "Start" } }, ctx)

			// A rewritten follow-up is queued, then two identical steers arrive;
			// receipt records the texts only — nothing advances yet.
			await harness.fire(
				"input",
				{ type: "input", text: "/skill:review", source: "interactive", streamingBehavior: "followUp" },
				ctx,
			)
			for (let i = 0; i < 2; i++) {
				await harness.fire(
					"input",
					{ type: "input", text: "continue", source: "interactive", streamingBehavior: "steer" },
					ctx,
				)
			}
			expect(getInputRevision("session")).toBe(1)

			// Each delivery consumes only its own entry (the oldest match): the second
			// steer must not be mistaken for the queued follow-up.
			for (let i = 0; i < 2; i++) {
				await harness.fire(
					"message_start",
					{ type: "message_start", message: { role: "user", content: "continue" } },
					ctx,
				)
			}
			expect(getInputRevision("session")).toBe(3)

			// The follow-up still arms on its own delivery.
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "Review skill: full instructions" } },
				ctx,
			)
			expect(getInputRevision("session")).toBe(4)
		})

		it("read-only tools and questionnaire pass while gated", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// Read-only inspection and asking the user stay available — the model
			// may need them to reconcile against the latest direction.
			for (const toolName of ["read", "grep", "questionnaire"]) {
				expect(
					await harness.fire("tool_call", { type: "tool_call", toolCallId: `r-${toolName}`, toolName, input: {} }, ctx),
				).toEqual({ block: false })
			}
			// Write-class and execute-class tools stay blocked.
			expect(await fireWork(harness, ctx, "w2")).toMatchObject({ block: true })
		})

		it("check-in outcomes are attributed once, carrying the opening's steer_id", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			const outcomes: Array<{ kind: string; outcome: string; method?: string; steer_id?: string }> = []
			const unsubscribe = harness.events.on(STEER_EVENTS.OUTCOME, (payload: unknown) =>
				outcomes.push(payload as { kind: string; outcome: string; method?: string; steer_id?: string }),
			)

			// A reconciling write emits exactly one complied — no generic watcher
			// duplicate — attributed to the instruction fire via steer_id.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(outcomes).toHaveLength(1)
			expect(outcomes[0]).toMatchObject({ kind: "todo_checkin", outcome: "complied", method: "write" })
			expect(typeof outcomes[0]?.steer_id).toBe("string")

			// Newer input re-arms; a closing confirmation emits exactly one
			// complied…
			await fireInput(harness, ctx, "Second thought")
			await harness.registeredTool("todos").execute("c1", { confirm: 2 }, undefined, undefined, ctx)
			expect(outcomes).toHaveLength(2)
			expect(outcomes[1]).toMatchObject({ kind: "todo_checkin", outcome: "complied", method: "confirm" })
			// …and a confirmation with nothing pending emits nothing — no watcher
			// expiry, no spurious complied.
			await harness.registeredTool("todos").execute("c2", { confirm: 2 }, undefined, undefined, ctx)
			expect(outcomes).toHaveLength(2)

			unsubscribe()
		})

		it("review handoffs are blocked despite their read-only taxonomy class", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			// submit_plan, workflow_submit_result, and workflow_submit_questions
			// are classified read-only for permissions (they mutate nothing), but
			// they end the turn for user/orchestrator review — the handoff must
			// carry reconciled todos like any work tool.
			for (const toolName of ["submit_plan", "workflow_submit_result", "workflow_submit_questions"]) {
				expect(
					await harness.fire(
						"tool_call",
						{
							type: "tool_call",
							toolCallId: `h-${toolName}`,
							toolName,
							input: { plan: "x".repeat(1000) },
						},
						ctx,
					),
				).toMatchObject({ block: true })
			}
		})

		it("escalates after 50 ignored work calls, bounded to two openings per request", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			// Reconcile first so work can proceed, then neglect the list.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})

			const workAndExecute = async (id: string) => {
				expect(await fireWork(harness, ctx, id)).toEqual({ block: false })
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
			}

			// First epoch: the gate opens at call 50 (staleness ≥ 50 with a
			// delivered boundary-50 reminder).
			for (let i = 0; i < 50; i++) await workAndExecute(`a${i}`)
			expect(getPendingCheckins("session")[0]?.reasons.has("staleness")).toBe(true)
			expect(await fireWork(harness, ctx, "a50")).toMatchObject({ block: true })

			// Reconcile, neglect again: second opening.
			applyWriteTodos(
				{
					todos: [
						{ id: 1, content: "task", status: "completed" },
						{ id: 2, content: "next", status: "in_progress" },
					],
				},
				"session",
				{ origin: "tool", inputRevision: 1 },
			)
			expect(await fireWork(harness, ctx, "b0")).toEqual({ block: false })
			for (let i = 0; i < 50; i++) await workAndExecute(`b${i}`)
			expect(getPendingCheckins("session").some((check) => check.reasons.has("staleness"))).toBe(true)
			// Keep an unfinished item so the third epoch still ages.
			applyWriteTodos({ todos: [{ id: 2, content: "next", status: "in_progress", note: "epoch 3" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})

			// Third epoch: the two-opening budget for this request is spent — no
			// third escalation, work flows, and reminders keep recurring.
			for (let i = 0; i < 50; i++) await workAndExecute(`c${i}`)
			expect(getPendingCheckins("session")).toHaveLength(0)
			// 5 reminders per 50-call epoch: 15 total, no final ceiling.
			expect(steerCallsByReason(harness.sendMessage, "staleness")).toHaveLength(15)

			// The routine user-input check is never budget-limited: new input with
			// a still-unfinished list re-arms the gate.
			applyWriteTodos({ todos: [{ id: 3, content: "more", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			await fireInput(harness, ctx, "One more thing")
			expect(await fireWork(harness, ctx, "z1")).toMatchObject({ block: true })
		})

		it("releases enforcement when prerequisites are unavailable", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// Kill switch on → released.
			process.env.KIMCHI_DISABLE_NUDGE_TODO_CHECKIN = "1"
			try {
				expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
			} finally {
				delete process.env.KIMCHI_DISABLE_NUDGE_TODO_CHECKIN
			}

			// Resource disabled → released; re-enabled → restored.
			isResourceEnabledMock.mockReturnValue(false)
			expect(await fireWork(harness, ctx, "w3")).toEqual({ block: false })
			isResourceEnabledMock.mockReturnValue(true)
			expect(await fireWork(harness, ctx, "w4")).toMatchObject({ block: true })

			// No reconciliation tools active → released.
			harness.setActiveTools(["bash"])
			expect(await fireWork(harness, ctx, "w5")).toEqual({ block: false })
		})

		it("checks a list that becomes relevant mid-request before admitting work", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			await fireInput(harness, ctx)
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })

			applyWriteTodos({ todos: [{ content: "new global task", status: "in_progress" }] }, "session")
			const result = await fireWork(harness, ctx, "w2")
			expect(result).toMatchObject({ block: true })
			expect((result as { reason?: string }).reason).toContain("global")

			applyWriteTodos(
				{ todos: [{ id: 1, content: "new global task", status: "in_progress", note: "reviewed" }] },
				"session",
				{ origin: "tool", inputRevision: 1 },
			)
			expect(await fireWork(harness, ctx, "w3")).toEqual({ block: false })
		})

		it("completed and empty lists do not gate work; blocked lists do", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "done", status: "completed" }] }, "session")
			await fireInput(harness, ctx, "Anything left?")
			expect(await fireWork(harness, ctx, "w1")).toEqual({ block: false })

			applyWriteTodos({ todos: [] }, "session")
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })

			applyWriteTodos({ todos: [{ content: "waiting", status: "blocked" }] }, "session")
			const result = await fireWork(harness, ctx, "w3")
			expect(result).toMatchObject({ block: true })
			expect((result as { reason?: string }).reason).toContain("[blocked] #1 waiting")
		})

		it("replay requires reconciliation of restored unfinished lists", async () => {
			const harness = createTodosHarness()
			const branch = [writeTodosEntry("t1", "restored task", "in_progress")]
			const ctx = createContext("session", branch)
			await harness.fire("session_start", { reason: "new" }, ctx)
			// The restored list is unfinished and unproven: work is gated until a
			// real reconciliation (the branch content is not fresh input, so the
			// revision stays 0).
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
			applyWriteTodos({ todos: [{ id: 1, content: "restored task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})

		it("does not escalate when staleness reminders are kill-switch disabled", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			process.env.KIMCHI_DISABLE_NUDGE_STALENESS = "1"
			try {
				for (let i = 0; i < 55; i++) {
					expect(await fireWork(harness, ctx, `w${i}`)).toEqual({ block: false })
					await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				}
				// No reminder was ever delivered (the kill switch suppressed every
				// send), so no delivered boundary qualifies the escalation: the gate
				// never opens and work keeps flowing.
				expect(steerCallsByReason(harness.sendMessage, "staleness")).toHaveLength(0)
				expect(getPendingCheckins("session")).toHaveLength(0)
			} finally {
				delete process.env.KIMCHI_DISABLE_NUDGE_STALENESS
			}
		})

		it("a successful confirmation without a pending check still resets the reminder schedule", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			const reminders = () => steerCallsByReason(harness.sendMessage, "staleness")
			const workOnce = async (id: string) => {
				expect(await fireWork(harness, ctx, id)).toEqual({ block: false })
				await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
				await harness.deliverStaleness(ctx)
			}

			// 23 calls age the list: reminders at boundaries 10 and 20.
			for (let i = 0; i < 23; i++) await workOnce(`w${i}`)
			expect(reminders()).toHaveLength(2)

			// Confirm the accurate list with no check pending.
			await harness.registeredTool("todos").execute("c1", { confirm: 0 }, undefined, undefined, ctx)

			// The confirmation restarted the schedule: nine more calls stay quiet…
			for (let i = 23; i < 32; i++) await workOnce(`w${i}`)
			expect(reminders()).toHaveLength(2)
			// …the tenth call after the confirmation reminds again.
			await workOnce("w32")
			expect(reminders()).toHaveLength(3)
		})

		it("disabled enforcement releases work and stops publishing a pause, preserving the checks", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx, "New direction")
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })
			expect(hasEffectivePendingCheckin("session")).toBe(true)

			// Resource disabled: work flows and the pause is no longer published —
			// but the unreconciled check is preserved for re-enablement.
			isResourceEnabledMock.mockReturnValue(false)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
			expect(hasEffectivePendingCheckin("session")).toBe(false)
			expect(getPendingCheckins("session")).toHaveLength(1)

			// Re-enabled: the unreconciled input re-surfaces.
			isResourceEnabledMock.mockReturnValue(true)
			expect(await fireWork(harness, ctx, "w3")).toMatchObject({ block: true })
			expect(hasEffectivePendingCheckin("session")).toBe(true)
		})

		it("a background write that completes a pending list clears its check immediately", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await fireInput(harness, ctx, "New direction")
			expect(await fireWork(harness, ctx, "w1")).toMatchObject({ block: true })

			// A background (bridge-style) write completes the list: the check drops
			// at the write itself, not at the next work call's relevance cleanup.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "completed" }] }, "session")
			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})
	})

	describe("check-in gate expensive tool calls", () => {
		const inputAtSize = (size: number) => ({
			command: "x".repeat(size - JSON.stringify({ command: "" }).length),
		})

		async function pendingGate(sessionId: string) {
			const harness = createTodosHarness()
			const ctx = createToolContext(sessionId, [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, sessionId)
			await fireInput(harness, ctx)
			return { harness, ctx }
		}

		function expensiveCall(toolCallId: string) {
			return { type: "tool_call", toolCallId, toolName: "bash", input: inputAtSize(1000) }
		}

		function resultFor(call: ReturnType<typeof expensiveCall>, isError = false) {
			return {
				type: "tool_result",
				toolCallId: call.toolCallId,
				toolName: call.toolName,
				input: call.input,
				content: [{ type: "text", text: "original result" }],
				details: { exitCode: isError ? 1 : 0 },
				structuredContent: { original: true },
				isError,
			}
		}

		beforeEach(() => {
			__resetTodoStore()
			__resetCheckinGate()
			__resetReconciliationBookkeeping()
			isResourceEnabledMock.mockReturnValue(true)
		})

		it("admits calls at the expensive-argument threshold while smaller calls stay gated", async () => {
			const { harness, ctx } = await pendingGate("session")
			expect(
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: "small", toolName: "bash", input: inputAtSize(999) },
					ctx,
				),
			).toMatchObject({ block: true })
			expect(await harness.fire("tool_call", expensiveCall("large"), ctx)).toEqual({ block: false })
			expect(isGateBlockedToolCall("large")).toBe(false)
			expect(getPendingCheckins("session")).toHaveLength(1)
		})

		it("admits expensive codemode wrappers without consuming the deferral or attaching its reminder", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = {
				type: "tool_call",
				toolCallId: "codemode-large",
				toolName: "codemode",
				input: { code: "x".repeat(1000) },
			}
			expect(await harness.fire("tool_call", call, ctx)).toEqual({ block: false })
			expect(
				await harness.fire(
					"tool_result",
					{
						type: "tool_result",
						toolCallId: call.toolCallId,
						toolName: call.toolName,
						input: call.input,
						content: [{ type: "text", text: "codemode result" }],
						isError: false,
					},
					ctx,
				),
			).toBeUndefined()

			// The ordinary expensive call still gets the opening's one deferral.
			const bashCall = expensiveCall("after-codemode")
			expect(await harness.fire("tool_call", bashCall, ctx)).toEqual({ block: false })
			expect(JSON.stringify(await harness.fire("tool_result", resultFor(bashCall), ctx))).toContain(
				"This expensive tool call was admitted",
			)
		})

		it("prepends the reminder once while preserving the result and the pending check", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = expensiveCall("large")
			expect(await harness.fire("tool_call", call, ctx)).toEqual({ block: false })

			const result = await harness.fire("tool_result", resultFor(call), ctx)
			expect(result).toMatchObject({ structuredContent: { original: true } })
			const content = (result as { content: Array<{ text: string }> }).content
			expect(content[0]?.text).toContain("This expensive tool call was admitted")
			expect(content[0]?.text).toContain("input revision 1")
			expect(content[1]?.text).toBe("original result")
			expect(getPendingCheckins("session")).toHaveLength(1)

			// Duplicate delivery cannot add the same reminder again.
			expect(await harness.fire("tool_result", resultFor(call), ctx)).toBeUndefined()
			expect(
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: "small", toolName: "bash", input: { command: "printf next" } },
					ctx,
				),
			).toMatchObject({ block: true })

			await harness.registeredTool("todos").execute("confirm", { confirm: 1 }, undefined, undefined, ctx)
			expect(claimGateBlockedWork("session")).toEqual([])
			expect(
				await harness.fire(
					"tool_call",
					{ type: "tool_call", toolCallId: "small-2", toolName: "bash", input: { command: "printf next" } },
					ctx,
				),
			).toEqual({ block: false })
		})

		it("does not attach an obsolete reminder when reconciliation finished in the same tool batch", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = expensiveCall("large")
			await harness.fire("tool_call", call, ctx)
			await harness.registeredTool("todos").execute("confirm", { confirm: 1 }, undefined, undefined, ctx)

			expect(await harness.fire("tool_result", resultFor(call), ctx)).toBeUndefined()
		})

		it("preserves failure results and prepends the still-pending check", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = expensiveCall("large")
			await harness.fire("tool_call", call, ctx)

			const result = await harness.fire("tool_result", resultFor(call, true), ctx)
			expect(result).not.toHaveProperty("isError")
			expect(JSON.stringify(result)).toContain("This expensive tool call was admitted")
			expect(getPendingCheckins("session")).toHaveLength(1)
		})

		it("keeps deferred failures classifiable by telemetry", async () => {
			const { harness, ctx } = await pendingGate("session")
			const writeCall = { type: "tool_call", toolCallId: "write-1", toolName: "write", input: inputAtSize(1000) }
			expect(await harness.fire("tool_call", writeCall, ctx)).toEqual({ block: false })
			const writeResult = await harness.fire(
				"tool_result",
				{
					type: "tool_result",
					toolCallId: "write-1",
					toolName: "write",
					input: writeCall.input,
					content: [{ type: "text", text: "ENOENT: no such file or directory, open '/tmp/missing.txt'" }],
					isError: true,
				},
				ctx,
			)
			const writeText = extractToolResultText(writeResult)
			expect(writeText).toBe("ENOENT: no such file or directory, open '/tmp/missing.txt'")
			expect(classifyToolError("write", writeText).kind).not.toBe("blocked")

			const bash = await pendingGate("bash-session")
			const bashCall = expensiveCall("bash-1")
			expect(await bash.harness.fire("tool_call", bashCall, bash.ctx)).toEqual({ block: false })
			const bashResult = await bash.harness.fire(
				"tool_result",
				{ ...resultFor(bashCall, true), content: [{ type: "text", text: "Command exited with code 1" }] },
				bash.ctx,
			)
			const bashText = extractToolResultText(bashResult)
			expect(bashText).toBe("Command exited with code 1")
			expect(classifyToolError("bash", bashText)).toMatchObject({
				kind: "command_outcome",
				commandOutcome: "nonzero_exit",
				exitCode: 1,
			})
		})

		it("clears unused deferrals at turn end when no tool result arrives", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = expensiveCall("large")
			await harness.fire("tool_call", call, ctx)

			await harness.fire(
				"turn_end",
				{ message: { role: "assistant", content: [], stopReason: "aborted" }, toolResults: [] },
				ctx,
			)
			expect(await harness.fire("tool_result", resultFor(call), ctx)).toBeUndefined()
		})

		it("falls back to the normal gate when nested arguments cannot be serialized", async () => {
			const { harness, ctx } = await pendingGate("session")
			const error = vi.spyOn(console, "error").mockImplementation(() => {})
			try {
				expect(
					await harness.fire(
						"tool_call",
						{ type: "tool_call", toolCallId: "bigint", toolName: "custom", input: { value: BigInt(1) } },
						ctx,
					),
				).toMatchObject({ block: true })
				const circular: Record<string, unknown> = {}
				circular.self = circular
				expect(
					await harness.fire(
						"tool_call",
						{ type: "tool_call", toolCallId: "circular", toolName: "custom", input: circular },
						ctx,
					),
				).toMatchObject({ block: true })
				expect(error).toHaveBeenCalledTimes(2)
			} finally {
				error.mockRestore()
			}
		})

		it("allows one deferral per session and keeps sibling sessions independent", async () => {
			const a = await pendingGate("a")
			const b = await pendingGate("b")
			const calls = [expensiveCall("a-1"), expensiveCall("a-2"), expensiveCall("b-1")]
			expect(await a.harness.fire("tool_call", calls[0], a.ctx)).toEqual({ block: false })
			// One deferral per pending check: the second large call stays gated.
			expect(await a.harness.fire("tool_call", calls[1], a.ctx)).toMatchObject({ block: true })
			expect(await b.harness.fire("tool_call", calls[2], b.ctx)).toEqual({ block: false })

			expect(JSON.stringify(await b.harness.fire("tool_result", resultFor(calls[2]), b.ctx))).toContain(
				"This expensive tool call was admitted",
			)
			expect(await b.harness.fire("tool_result", resultFor(calls[2]), b.ctx)).toBeUndefined()
			expect(JSON.stringify(await a.harness.fire("tool_result", resultFor(calls[0]), a.ctx))).toContain(
				"This expensive tool call was admitted",
			)
			expect(await a.harness.fire("tool_result", resultFor(calls[1]), a.ctx)).toBeUndefined()
			expect(getPendingCheckins("a")).toHaveLength(1)
			expect(getPendingCheckins("b")).toHaveLength(1)
		})

		it("does not defer nested tool calls", async () => {
			const { harness, ctx } = await pendingGate("session")
			const call = { ...expensiveCall("nested"), parentToolCallId: "parent" }
			expect(await harness.fire("tool_call", call, ctx)).toMatchObject({ block: true })
			expect(await harness.fire("tool_result", resultFor(call), ctx)).toBeUndefined()
		})
	})

	describe("plan-submission check-in gate", () => {
		const fireWork = (harness: ReturnType<typeof createTodosHarness>, ctx: ExtensionContext, toolCallId: string) =>
			harness.fire("tool_call", { type: "tool_call", toolCallId, toolName: "bash", input: {} }, ctx)

		/** A successful work call: admitted, then completed. */
		const workAndExecute = async (
			harness: ReturnType<typeof createTodosHarness>,
			ctx: ExtensionContext,
			toolCallId: string,
		) => {
			await fireWork(harness, ctx, toolCallId)
			await harness.fire("tool_execution_end", { toolName: "bash", isError: false }, ctx)
		}

		const submitPlan = (harness: ReturnType<typeof createTodosHarness>, ctx: ExtensionContext) =>
			harness.fire("tool_execution_end", { toolName: "submit_plan", isError: false }, ctx)

		beforeEach(() => {
			__resetTodoStore()
			__resetCheckinGate()
			__resetReconciliationBookkeeping()
			isResourceEnabledMock.mockReturnValue(true)
		})

		it("blocks submit_plan while a check is pending and releases it after reconciliation", async () => {
			const harness = createTodosHarness()
			const ctx = createToolContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			const submitCall = (toolCallId: string) =>
				harness.fire("tool_call", { type: "tool_call", toolCallId, toolName: "submit_plan", input: {} }, ctx)

			// No check pending: the submission itself is admitted.
			expect(await submitCall("p0")).toEqual({ block: false })

			// Genuine user input arms the gate; submit_plan is gated like every
			// other non-reconciliation tool — the plan handoff must carry
			// reconciled todos, so a stale list cannot be frozen into the review.
			await fireInput(harness, ctx)
			const blocked = await submitCall("p1")
			expect(blocked).toMatchObject({ block: true })
			expect((blocked as { reason?: string }).reason).toContain("check-in pending (input revision 1)")
			expect((blocked as { reason?: string }).reason).toContain("submitting a plan included")

			// A reflecting write against the current revision releases the gate…
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "pending" }] }, "session", {
				origin: "tool",
				inputRevision: 1,
			})
			expect(await submitCall("p2")).toEqual({ block: false })

			// …and so does a matching confirmation after newer input re-arms it.
			await fireInput(harness, ctx, "Second thought")
			expect(await submitCall("p3")).toMatchObject({ block: true })
			await harness.registeredTool("todos").execute("c1", { confirm: 2 }, undefined, undefined, ctx)
			expect(await submitCall("p4")).toEqual({ block: false })
		})

		it("arms the gate when work completed while finalizing the plan is unreflected", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos(
				{
					todos: [
						{ content: "Finalize plan", status: "in_progress" },
						{ content: "Submit for review", status: "pending" },
					],
				},
				"session",
				{ origin: "tool", inputRevision: 0 },
			)

			// Work completed while finalizing the plan (investigation, plan edits)
			// without a reflecting todo write.
			await workAndExecute(harness, ctx, "w1")
			await workAndExecute(harness, ctx, "w2")

			await submitPlan(harness, ctx)

			// The gate is armed with the plan_submission reason and one hidden
			// instruction is queued for the review-outcome turn.
			const pending = getPendingCheckins("session")
			expect(pending).toHaveLength(1)
			expect(pending[0]?.reasons.has("plan_submission")).toBe(true)
			expect(pending[0]?.scope).toEqual({ kind: "global" })
			const steers = steerCallsByReason(harness.sendMessage, "plan_submission")
			expect(steers).toHaveLength(1)
			expect(steers[0]?.[1]).toEqual({ deliverAs: "nextTurn" })
			const text = JSON.stringify(steers[0])
			expect(text).toContain("The plan was submitted for review")
			expect(text).toContain("[in_progress] #1 Finalize plan")
			expect(text).toContain("input revision 0")

			// The review-outcome turn's first work tool is blocked until reconciled.
			const blocked = await fireWork(harness, ctx, "w3")
			expect(blocked).toMatchObject({ block: true })
			expect((blocked as { reason?: string }).reason).toContain("check-in pending (input revision 0)")

			// A reflecting write against the current revision releases the gate.
			applyWriteTodos(
				{
					todos: [
						{ id: 1, content: "Finalize plan", status: "completed" },
						{ id: 2, content: "Submit for review", status: "completed" },
					],
				},
				"session",
				{ origin: "tool", inputRevision: 0 },
			)
			expect(await fireWork(harness, ctx, "w4")).toEqual({ block: false })
		})

		it("suppresses when the final todo write is paired with the submission", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")
			await workAndExecute(harness, ctx, "w1")

			// The model marks its finished work and submits in the same round.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "completed" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await submitPlan(harness, ctx)

			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})

		it("leaves a fully completed list alone", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "completed" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await workAndExecute(harness, ctx, "w1")
			await submitPlan(harness, ctx)

			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(0)
		})

		it("skips failed submissions", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await workAndExecute(harness, ctx, "w1")
			await harness.fire("tool_execution_end", { toolName: "submit_plan", isError: true }, ctx)

			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(0)
		})

		it("submit_plan is neither write nor work: it never increments counters", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")

			await workAndExecute(harness, ctx, "w1")
			expect(getWorkToolCalls("session")).toBe(1)

			await submitPlan(harness, ctx)
			expect(getWorkToolCalls("session")).toBe(1)
		})

		it("does not queue a duplicate message when a check is already pending", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session")

			// User input delivered during the review window: the user_input check and
			// its instruction are already in place.
			await harness.fire("input", { type: "input", text: "One more thing", source: "interactive" }, ctx)
			await harness.fire(
				"message_start",
				{ type: "message_start", message: { role: "user", content: "One more thing" } },
				ctx,
			)
			// The user_input check arms without queueing an instruction steer — the
			// block reason carries the instructions.
			expect(steerCallsByReason(harness.sendMessage, "user_input")).toHaveLength(0)

			await submitPlan(harness, ctx)

			const pending = getPendingCheckins("session")
			expect(pending).toHaveLength(1)
			expect(pending[0]?.reasons.has("user_input")).toBe(true)
			expect(pending[0]?.reasons.has("plan_submission")).toBe(false)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(0)
		})

		it("resource disabled: no arming, work flows", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await workAndExecute(harness, ctx, "w1")

			isResourceEnabledMock.mockReturnValue(false)
			await submitPlan(harness, ctx)

			expect(getPendingCheckins("session")).toHaveLength(0)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(0)
			expect(await fireWork(harness, ctx, "w2")).toEqual({ block: false })
		})

		it("re-arms on a later submission after an intermediate reconciliation", async () => {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})

			// First submission: stale (work since the write) → armed.
			await workAndExecute(harness, ctx, "w1")
			await submitPlan(harness, ctx)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(1)

			// The model reconciles (deny-with-feedback turn), then completes more
			// work and submits again: armed again, second instruction queued.
			applyWriteTodos({ todos: [{ id: 1, content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await workAndExecute(harness, ctx, "w2")
			await submitPlan(harness, ctx)
			expect(steerCallsByReason(harness.sendMessage, "plan_submission")).toHaveLength(2)
			expect(getPendingCheckins("session")[0]?.reasons.has("plan_submission")).toBe(true)
		})
	})

	describe("check-in gate blocked-work ledger", () => {
		beforeEach(() => {
			__resetTodoStore()
			__resetCheckinGate()
			__resetReconciliationBookkeeping()
		})

		async function blockThenClose(close: () => void) {
			const harness = createTodosHarness()
			const ctx = createContext("session", [])
			await harness.fire("session_start", { reason: "new" }, ctx)
			applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
				origin: "tool",
				inputRevision: 0,
			})
			await fireInput(harness, ctx)
			const call = { type: "tool_call", toolName: "bash", input: { command: "echo x >> log" } }
			expect(await harness.fire("tool_call", { ...call, toolCallId: "w1" }, ctx)).toMatchObject({ block: true })

			close()
			expect(getPendingCheckins("session")).toHaveLength(0)

			// The model re-issues the call on its own, as the block reason tells it to.
			expect(await harness.fire("tool_call", { ...call, toolCallId: "w2" }, ctx)).toMatchObject({ block: false })

			const update = harness.registeredTool(TODOS_TOOL_NAME)
			const result = await update.execute(
				"u1",
				{ todos: [{ content: "task", status: "completed" }] },
				undefined,
				undefined,
				createToolContext("session", []),
			)
			return result.content[0].type === "text" ? result.content[0].text : ""
		}

		it("does not remind about a blocked call after a /todos command closed the check", async () => {
			const text = await blockThenClose(() =>
				applyWriteTodos({ todos: [{ content: "task", status: "in_progress" }] }, "session", {
					origin: "command",
					inputRevision: getInputRevision("session"),
				}),
			)
			expect(text).not.toContain("Re-issue")
		})

		it("does not remind about a blocked call after a background write dropped the check", async () => {
			const text = await blockThenClose(() => applyWriteTodos({ todos: [] }, "session"))
			expect(text).not.toContain("Re-issue")
		})
	})
})
