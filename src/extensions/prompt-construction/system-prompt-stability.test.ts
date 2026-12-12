import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { createEventBus } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createContext } from "../__mocks__/context.js"
import { TriggerEngine } from "../behaviours/engine.js"
import type { ResolverIO } from "../behaviours/session-context.js"
import { tool } from "../behaviours/triggers.js"
import type { TriggeredBehaviour } from "../behaviours/types.js"
import { BEHAVIOUR_BODY_TYPE, wireBehaviours } from "../behaviours/wiring.js"
import { buildPlanModeSupplementBlock } from "../permissions/index.js"
import type { PermissionModeState } from "../permissions/types.js"
import { TODO_CUSTOM_ENTRY_TYPE } from "../todos/constants.js"
import todosExtension, { TODO_EARLY_NUDGE_THRESHOLD } from "../todos/index.js"
import { __resetTodoStore, applyWriteTodos } from "../todos/store.js"
import { createSystemPromptBlocks } from "./index.js"
import { buildSystemPrompt, type EnvironmentInfo } from "./system-prompt.js"

type ExtensionHandler = (event: unknown, ctx: ExtensionContext) => unknown | Promise<unknown>

type BeforeAgentStartResult = { systemPrompt?: string } | undefined

type ContextResult = { messages?: Array<{ content?: unknown }> } | undefined

type SendMessageCall = { message: unknown; options?: { deliverAs?: string } }

interface MessageLike {
	role?: string
	customType?: string
	content?: unknown
}

/** Custom types whose persisted history entries are multi-copy suppressed by
 *  the deterministic context-view strip (keep newest only). */
const SUPPRESSED_STATE_TYPES = new Set(["todo-state"])

function nonStateMessages(view: MessageLike[]): MessageLike[] {
	return view.filter((m) => !SUPPRESSED_STATE_TYPES.has(String(m.customType)))
}

const SESSION_ID = "system-prompt-stability-session"

const testEnv: EnvironmentInfo = {
	os: "Linux",
	rawPlatform: "linux",
	cpuArchitecture: "x64",
	shell: "/bin/bash",
	osVersion: "#1 SMP PREEMPT_DYNAMIC Test",
	username: "testuser",
	homeDir: "/home/testuser",
	cwd: "/home/testuser/projects/myapp",
	documentsDir: "/home/testuser/projects/myapp/.kimchi/docs",
	localDate: "2026-01-01",
	isGitRepo: false,
}

const tools = [
	{ name: "read", description: "Read file contents" },
	{ name: "bash", description: "Execute bash commands" },
]

function extractTodoContextText(result: ContextResult): string {
	return (result?.messages ?? [])
		.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
		.join("\n")
}

type WorkflowSurface = "non-ferment"

interface TestHarness {
	surface: WorkflowSurface
	ctx: ExtensionContext
	pi: ExtensionAPI
	handlers: Map<string, ExtensionHandler[]>
	fire(event: string, payload: unknown): Promise<unknown>
	registerPlanningBlock(): void
	buildFinalSystemPrompt(): Promise<string>
	buildContextView(): Promise<MessageLike[]>
	buildContextText(): Promise<string>
	buildModelVisiblePrefix(): Promise<string>
	getSentMessages(): SendMessageCall[]
	/** Messages persisted so far, in append order (mirrors the session manager's
	 *  append of custom messages sent via pi.sendMessage). */
	getHistory(): readonly MessageLike[]
	appendHistory(...messages: MessageLike[]): void
}

function createHarness(surface: WorkflowSurface): TestHarness {
	const handlers = new Map<string, ExtensionHandler[]>()

	// Messages sent via pi.sendMessage persist into session history in
	// production (custom_message entries); the harness mirrors that append so
	// the strip-only context handlers operate over the same growing stream.
	const history: MessageLike[] = []

	const pi = {
		events: createEventBus(),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		registerShortcut: vi.fn(),
		registerMessageRenderer: vi.fn(),
		appendEntry: vi.fn(),
		sendMessage: vi.fn((message: MessageLike) => {
			history.push({ role: "custom", ...message })
		}),
		sendUserMessage: vi.fn(),
		getActiveTools: vi.fn(() => []),
		getAllTools: vi.fn(() => []),
		getFlag: vi.fn(),
		setFlag: vi.fn(),
		on: vi.fn((event: string, handler: ExtensionHandler) => {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		}),
	} as unknown as ExtensionAPI

	const ctx = createContext({
		hasUI: false,
		sessionManager: {
			getSessionId: () => SESSION_ID,
			getBranch: () => [],
		},
	})

	function registerPlanningBlock(): void {}

	async function fire(event: string, payload: unknown): Promise<unknown> {
		let result: unknown
		let currentPayload = payload
		for (const handler of handlers.get(event) ?? []) {
			result = await handler(currentPayload, ctx)
			const contextResult = result as ContextResult
			if (event === "context" && contextResult?.messages) {
				currentPayload = { type: "context", messages: contextResult.messages }
			}
		}
		// For context events the effective request view is the final chained
		// payload — a handler returning undefined means "no change", not
		// "empty view".
		return event === "context" ? currentPayload : result
	}

	async function buildFinalSystemPrompt(): Promise<string> {
		// Intentionally bypasses prompt-enrichment.ts: production rebuilds this
		// same prompt through buildSystemPrompt with dynamic env fields (date,
		// git state) and the appendSystemPrompt path. The contract under test is
		// block-layer determinism, not end-to-end assembly of env-sensitive
		// content — env fields are fixed via testEnv by design.
		let prompt = buildSystemPrompt({ tools, env: testEnv, mode: "single", sessionId: SESSION_ID })
		for (const handler of handlers.get("before_agent_start") ?? []) {
			const result = (await handler(
				{
					type: "before_agent_start",
					prompt: "",
					images: undefined,
					systemPrompt: prompt,
					systemPromptOptions: {},
				},
				ctx,
			)) as BeforeAgentStartResult
			if (result?.systemPrompt) prompt = result.systemPrompt
		}
		return prompt
	}

	async function buildContextView(): Promise<MessageLike[]> {
		const result = (await fire("context", { type: "context", messages: [...history] })) as ContextResult
		return (result?.messages ?? []) as MessageLike[]
	}

	async function buildContextText(): Promise<string> {
		return extractTodoContextText({ messages: await buildContextView() })
	}

	/* The provider's cache key is the model-visible prefix of the whole
	 * request: the system prompt plus the role/customType/content sequence of
	 * injected transient messages. The projection deliberately strips
	 * per-message timestamps — those are session metadata the model never
	 * sees, so excluding them is correctness-preserving, not a codified
	 * carve-out. */
	async function buildModelVisiblePrefix(): Promise<string> {
		const messages = (await buildContextView()).map((message) => {
			const projected = message as { role?: string; customType?: string; content?: unknown }
			return { role: projected.role, customType: projected.customType, content: projected.content }
		})
		return JSON.stringify({ systemPrompt: await buildFinalSystemPrompt(), messages })
	}

	function getSentMessages(): SendMessageCall[] {
		const mock = pi.sendMessage as ReturnType<typeof vi.fn>
		return mock.mock.calls.map(([message, options]) => ({ message, options }))
	}

	return {
		surface,
		ctx,
		pi,
		handlers,
		fire,
		registerPlanningBlock,
		buildFinalSystemPrompt,
		buildContextView,
		buildContextText,
		buildModelVisiblePrefix,
		getSentMessages,
		getHistory: () => history,
		appendHistory: (...messages: MessageLike[]) => {
			history.push(...messages)
		},
	}
}

/** A fresh harness per test: new event bus, new vi.fn mocks, new handler map.
 *  Module-global block registries are cleaned via the session_shutdown fired
 *  in each afterEach, so no state can leak between tests. */
describe("system prompt stability contract", () => {
	describe("global todo volatility across all workflows", () => {
		for (const surface of ["non-ferment"] as WorkflowSurface[]) {
			describe(`workflow: ${surface}`, () => {
				let harness: TestHarness
				let unsubscribeTodoSync: (() => void) | undefined

				beforeEach(async () => {
					harness = createHarness(surface)
					__resetTodoStore()
					todosExtension(harness.pi)
					harness.registerPlanningBlock()
					await harness.fire("session_start", { reason: "new" })
				})

				afterEach(async () => {
					await harness.fire("session_shutdown", {})
					unsubscribeTodoSync?.()
					unsubscribeTodoSync = undefined
					__resetTodoStore()
				})

				it("keeps the assembled system prompt stable when todos are added, updated, and cleared", async () => {
					const promptBefore = await harness.buildFinalSystemPrompt()
					expect(promptBefore).toContain("## Todos")
					expect(await harness.buildContextText()).not.toContain("## Current Todos")

					applyWriteTodos({ todos: [{ content: "initial task", status: "pending" }] }, SESSION_ID)
					const afterAdd = await harness.buildContextText()
					expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)
					expect(afterAdd).toContain("initial task")

					applyWriteTodos({ todos: [{ id: 1, content: "updated task", status: "in_progress" }] }, SESSION_ID)
					const afterUpdate = await harness.buildContextText()
					expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)
					expect(afterUpdate).toContain("updated task")
					// The superseded state block is stripped from the request view.
					expect(afterUpdate).not.toContain("initial task")

					applyWriteTodos({ todos: [] }, SESSION_ID)
					const afterClear = await harness.buildContextText()
					expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)
					expect(afterClear).not.toContain("updated task")
				})
			})
		}
	})

	describe("persisted state delivery", () => {
		for (const surface of ["non-ferment"] as WorkflowSurface[]) {
			describe(`workflow: ${surface}`, () => {
				let harness: TestHarness
				let unsubscribeTodoSync: (() => void) | undefined

				beforeEach(async () => {
					harness = createHarness(surface)
					__resetTodoStore()
					todosExtension(harness.pi)
					harness.registerPlanningBlock()
					await harness.fire("session_start", { reason: "new" })
				})

				afterEach(async () => {
					await harness.fire("session_shutdown", {})
					unsubscribeTodoSync?.()
					unsubscribeTodoSync = undefined
					__resetTodoStore()
				})

				/* Prefix caching cares about the whole request, not just the system
				 * prompt. Todo/ferment state now flows through *persisted* custom
				 * messages (one per actual change), never through transient pushes
				 * inside the context event. The request view must be a deterministic
				 * function of persisted history: identical renders for identical
				 * history, and identical block bytes when the store returns to prior
				 * contents. */

				it("delivers state via persisted messages, never via the context event itself", async () => {
					// Nothing in history → the context event appends nothing.
					expect(await harness.buildContextView()).toEqual([])

					applyWriteTodos({ todos: [{ content: "determinism task", status: "pending" }] }, SESSION_ID)

					const stateCalls = harness
						.getSentMessages()
						.filter((call) => (call.message as { customType?: string }).customType === "todo-state")
					expect(stateCalls).toHaveLength(1)
					expect(stateCalls[0]?.options?.deliverAs).toBe("steer")
					expect((stateCalls[0]?.message as { display?: boolean }).display).toBe(false)

					// The persisted block appears in the next request's view exactly
					// because it is part of history — not because a handler appended it.
					const view = await harness.buildContextView()
					expect(view).toHaveLength(1)
					expect(String(view[0]?.content)).toContain("determinism task")
				})

				it("renders a byte-identical view across consecutive renders with no state change", async () => {
					applyWriteTodos({ todos: [{ content: "determinism task", status: "pending" }] }, SESSION_ID)

					const first = await harness.buildContextText()
					const second = await harness.buildContextText()

					expect(first).toContain("determinism task")
					expect(second).toBe(first)
				})

				it("re-renders identical block bytes when the store returns to prior contents", async () => {
					applyWriteTodos({ todos: [{ id: 1, content: "restore task", status: "pending" }] }, SESSION_ID)
					applyWriteTodos({ todos: [{ id: 1, content: "restore task mutated", status: "in_progress" }] }, SESSION_ID)
					applyWriteTodos({ todos: [{ id: 1, content: "restore task", status: "pending" }] }, SESSION_ID)

					const blocks = harness
						.getSentMessages()
						.map((call) => call.message as { customType?: string; content?: string })
						.filter((message) => message.customType === "todo-state")
					expect(blocks).toHaveLength(3)
					// Persist-on-change purity: returning to the prior store contents
					// persists byte-identical block content.
					expect(blocks[2]?.content).toBe(blocks[0]?.content)
				})
			})
		}
	})

	describe("request-level prefix containment", () => {
		for (const surface of ["non-ferment"] as WorkflowSurface[]) {
			describe(`workflow: ${surface}`, () => {
				let harness: TestHarness
				let unsubscribeTodoSync: (() => void) | undefined

				beforeEach(async () => {
					harness = createHarness(surface)
					__resetTodoStore()
					todosExtension(harness.pi)
					harness.registerPlanningBlock()
					await harness.fire("session_start", { reason: "new" })
				})

				afterEach(async () => {
					await harness.fire("session_shutdown", {})
					unsubscribeTodoSync?.()
					unsubscribeTodoSync = undefined
					__resetTodoStore()
				})

				/* The provider's cache can only hit when each request's message list
				 * is a strict prefix-extension of the previous request. With state
				 * persisted into history, a real state change causes one bounded
				 * invalidation (the superseded block is stripped, the new block is
				 * appended); everything else must remain a growing prefix. This is
				 * the property the old transient tail-push permanently violated. */

				it("each request view prefix-extends the previous, modulo superseded state blocks", async () => {
					const u1: MessageLike = { role: "user", content: "u1" }
					const asst: MessageLike = { role: "assistant", content: "a1" }
					const toolResult: MessageLike = { role: "toolResult", content: "t1" }
					const u2: MessageLike = { role: "user", content: "u2" }

					harness.appendHistory(u1)
					const view1 = await harness.buildContextView()

					applyWriteTodos({ todos: [{ content: "prefix task", status: "pending" }] }, SESSION_ID)
					const view2 = await harness.buildContextView()

					harness.appendHistory(asst, toolResult)
					const view3 = await harness.buildContextView()

					// Mid-sequence todo write: the superseded block is stripped, the
					// new block is appended — exactly one bounded invalidation.
					applyWriteTodos({ todos: [{ id: 1, content: "prefix task", status: "completed" }] }, SESSION_ID)
					harness.appendHistory(u2)
					const view4 = await harness.buildContextView()

					// Non-state messages form a growing prefix chain.
					const views = [view1, view2, view3, view4]
					for (let i = 1; i < views.length; i++) {
						const prev = nonStateMessages(views[i - 1] ?? [])
						const curr = nonStateMessages(views[i] ?? [])
						expect(curr.length).toBeGreaterThanOrEqual(prev.length)
						expect(curr.slice(0, prev.length)).toEqual(prev)
					}

					// At most one persisted block per state type in every view — the
					// deterministic strip keeps the view stable between writes.
					for (const view of views) {
						expect(view.filter((m) => m.customType === "todo-state")).toHaveLength(
							view.some((m) => m.customType === "todo-state") ? 1 : 0,
						)
					}

					// Every message in every request view is a persisted history
					// entry: nothing is injected transiently, so the tail breakpoint
					// candidate (last message) is always real history.
					for (const view of views) {
						for (const message of view) {
							expect(harness.getHistory()).toContain(message)
						}
					}

					// The newest state is visible; the superseded one is not.
					const text4 = view4.map((m) => String(m.content)).join("\n")
					expect(text4).toContain("✓ prefix task")
					expect(text4).not.toContain("○ prefix task")
				})

				it("keeps the full prefix byte-identical across consecutive turns with no state change", async () => {
					applyWriteTodos(
						{ todos: [{ id: 1, content: "steady task", status: "in_progress", note: "keep working" }] },
						SESSION_ID,
					)
					const turnA = await harness.buildModelVisiblePrefix()
					const turnB = await harness.buildModelVisiblePrefix()
					expect(turnB).toBe(turnA)
				})
			})
		}
	})

	describe("todo early-nudge trigger boundary", () => {
		let harness: TestHarness

		beforeEach(async () => {
			harness = createHarness("non-ferment")
			__resetTodoStore()
			todosExtension(harness.pi)
			await harness.fire("session_start", { reason: "new" })
		})

		afterEach(async () => {
			await harness.fire("session_shutdown", {})
			__resetTodoStore()
		})

		async function fireToolExecutionEnd(toolName: string): Promise<void> {
			await harness.fire("tool_execution_end", {
				type: "tool_execution_end",
				toolName,
				toolCallId: `call-${toolName}`,
				input: {},
				isError: false,
				result: { content: [], details: {} },
			})
		}

		function earlyNudgeCalls(): SendMessageCall[] {
			return harness.getSentMessages().filter((call) => {
				const details = (call.message as { details?: { reason?: string } } | undefined)?.details
				return call.options?.deliverAs === "steer" && details?.reason === "early_nudge"
			})
		}

		/* Steer messages are transient injections into the current request's
		 * prefix. Every steer that fires without its declared trigger is a cache
		 * invalidation, so these tests pin the boundary: only work-tool-call
		 * threshold crossings on todo-less sessions may emit the early nudge. */

		it("does not fire below the work-tool threshold", async () => {
			for (let i = 0; i < TODO_EARLY_NUDGE_THRESHOLD - 1; i++) await fireToolExecutionEnd("bash")
			expect(earlyNudgeCalls()).toHaveLength(0)
		})

		it("fires exactly once when the threshold is crossed and never recurs", async () => {
			for (let i = 0; i < TODO_EARLY_NUDGE_THRESHOLD; i++) await fireToolExecutionEnd("bash")

			const firstPass = earlyNudgeCalls()
			expect(firstPass).toHaveLength(1)
			expect((firstPass[0]?.message as { customType?: string }).customType).toBe(TODO_CUSTOM_ENTRY_TYPE)

			// Further work tool calls must not emit another nudge — the prefix
			// stabilises after the single steer.
			for (let i = 0; i < 3; i++) await fireToolExecutionEnd("bash")
			expect(earlyNudgeCalls()).toHaveLength(1)
		})

		it("never fires once the session has had a todo list", async () => {
			applyWriteTodos({ todos: [{ content: "planned task", status: "pending" }] }, SESSION_ID)
			applyWriteTodos({ todos: [] }, SESSION_ID)

			for (let i = 0; i < TODO_EARLY_NUDGE_THRESHOLD + 3; i++) await fireToolExecutionEnd("bash")
			expect(earlyNudgeCalls()).toHaveLength(0)
		})

		it("does not count todo tool calls toward the threshold", async () => {
			for (let i = 0; i < TODO_EARLY_NUDGE_THRESHOLD - 2; i++) await fireToolExecutionEnd("bash")
			for (let i = 0; i < 3; i++) await fireToolExecutionEnd("write_todos")
			expect(earlyNudgeCalls()).toHaveLength(0)

			await fireToolExecutionEnd("read")
			expect(earlyNudgeCalls()).toHaveLength(0)

			// Second-to-last work tool call plus this one reaches the threshold.
			await fireToolExecutionEnd("read")
			expect(earlyNudgeCalls()).toHaveLength(1)
		})
	})

	describe("behaviours steer trigger boundary", () => {
		/* Tool-triggered behaviour bodies are delivered as steer messages at
		 * tool_result time (wiring.ts). Each steer injects a transient message
		 * into the current request's prefix, so the boundary matters: a steer
		 * must follow its declared trigger, and no unrelated state mutation may
		 * flush or re-emit it. */
		const glabBehaviour: TriggeredBehaviour = {
			kind: "triggered",
			name: "glab-cli",
			description: "glab CLI guidance",
			body: "Use glab for GitLab.",
			triggers: { tool: tool("bash", (i) => String(i.command).startsWith("glab ")) },
		}

		const stubResolverIO: ResolverIO = {
			hasCli: () => false,
			readGitRemoteHost: () => undefined,
			isGitRepo: () => false,
			walkPaths: () => new Set<string>(),
			detectLspExtensions: () => new Set<string>(),
		}

		let harness: TestHarness

		beforeEach(async () => {
			harness = createHarness("non-ferment")
			__resetTodoStore()
			todosExtension(harness.pi)
			wireBehaviours(harness.pi, [glabBehaviour], { resolverIO: stubResolverIO })
			await harness.fire("session_start", { reason: "new" })
		})

		afterEach(async () => {
			await harness.fire("session_shutdown", {})
			__resetTodoStore()
		})

		function behaviourSteers(): unknown[] {
			return harness.getSentMessages().filter((call) => {
				const message = call.message as { customType?: string } | undefined
				return call.options?.deliverAs === "steer" && message?.customType === BEHAVIOUR_BODY_TYPE
			})
		}

		it("emits no steer for non-matching tool calls or unrelated state mutations", async () => {
			await harness.fire("turn_start", { turnIndex: 1 })
			await harness.fire("tool_call", { toolName: "bash", input: { command: "curl https://x" } })
			await harness.fire("tool_result", { toolName: "bash", input: { command: "curl https://x" } })

			applyWriteTodos({ todos: [{ content: "unrelated task", status: "pending" }] }, SESSION_ID)
			await harness.buildContextText()
			await harness.fire("tool_result", { toolName: "bash", input: { command: "echo hi" } })

			expect(behaviourSteers()).toHaveLength(0)
		})

		it("steers exactly once on the matching trigger and is not re-flushed by unrelated mutations", async () => {
			await harness.fire("turn_start", { turnIndex: 1 })
			await harness.fire("tool_call", { toolName: "bash", input: { command: "glab mr list" } })
			await harness.fire("tool_result", { toolName: "bash", input: { command: "glab mr list" } })

			const firstPass = behaviourSteers()
			expect(firstPass).toHaveLength(1)
			expect((firstPass[0] as { message?: { content?: string } })?.message?.content).toContain("Use glab for GitLab.")

			// Unrelated volatile-state mutations must not re-emit the pending body.
			applyWriteTodos({ todos: [{ content: "another task", status: "pending" }] }, SESSION_ID)
			await harness.buildContextText()
			await harness.fire("tool_result", { toolName: "bash", input: { command: "echo next" } })

			expect(behaviourSteers()).toHaveLength(1)
		})
	})

	describe("permissions plan-mode-supplement bounded dynamism", () => {
		let harness: TestHarness
		let mode: PermissionModeState

		beforeEach(async () => {
			harness = createHarness("non-ferment")
			__resetTodoStore()
			mode = { mode: "plan", initiatedBy: "user", source: "runtime" }
			todosExtension(harness.pi)
			createSystemPromptBlocks(harness.pi, "permissions").register(buildPlanModeSupplementBlock(() => mode))
			await harness.fire("session_start", { reason: "new" })
		})

		afterEach(async () => {
			await harness.fire("session_shutdown", {})
			__resetTodoStore()
		})

		it("holds the assembled prompt byte-stable across todo mutations while plan mode is active", async () => {
			const promptBefore = await harness.buildFinalSystemPrompt()
			expect(promptBefore).toContain("Plan mode is active")

			applyWriteTodos({ todos: [{ content: "plan-task", status: "pending" }] }, SESSION_ID)
			expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)

			applyWriteTodos({ todos: [{ id: 1, content: "plan-task", status: "completed" }] }, SESSION_ID)
			expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)
		})

		it("toggles only with the permission mode and restores exact prior prompts", async () => {
			const promptPlan = await harness.buildFinalSystemPrompt()

			mode = { mode: "default", initiatedBy: "user", source: "runtime" }
			const promptDefault = await harness.buildFinalSystemPrompt()
			expect(promptDefault).not.toContain("Plan mode is active")
			// Static sections are untouched by the mode toggle.
			expect(promptDefault).toContain("## Todos")

			mode = { mode: "plan", initiatedBy: "user", source: "runtime" }
			expect(await harness.buildFinalSystemPrompt()).toBe(promptPlan)
		})
	})

	describe("behaviours triggered:* bounded dynamism", () => {
		let harness: TestHarness
		let engine: TriggerEngine
		const behaviour: TriggeredBehaviour = {
			kind: "triggered",
			name: "test-tool-behaviour",
			description: "loaded for tests",
			body: "## Tool Behaviour\nPrefer gh over raw curl.",
			triggers: { tool: tool("bash") },
		}

		beforeEach(async () => {
			harness = createHarness("non-ferment")
			__resetTodoStore()
			engine = new TriggerEngine([behaviour])
			todosExtension(harness.pi)
			const behaviourBlocks = createSystemPromptBlocks(harness.pi, "behaviours")
			behaviourBlocks.register({
				id: "rules",
				render: () => "## Rules\nUse gh for GitHub operations.",
			})
			behaviourBlocks.register({
				id: `triggered:${behaviour.name}`,
				render: () => (engine.isLoaded(behaviour.name) ? behaviour.body : undefined),
			})
			await harness.fire("session_start", { reason: "new" })
		})

		afterEach(async () => {
			await harness.fire("session_shutdown", {})
			__resetTodoStore()
		})

		it("holds the loaded block byte-stable across unrelated todo mutations", async () => {
			engine.evaluateToolTriggers({ toolName: "bash", input: { command: "gh pr list" } }, 0)
			expect(engine.isLoaded(behaviour.name)).toBe(true)

			const promptBefore = await harness.buildFinalSystemPrompt()
			expect(promptBefore).toContain(behaviour.body)

			applyWriteTodos({ todos: [{ content: "behaviour-task", status: "pending" }] }, SESSION_ID)
			expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)

			applyWriteTodos({ todos: [] }, SESSION_ID)
			expect(await harness.buildFinalSystemPrompt()).toBe(promptBefore)
		})

		it("renders nothing until the trigger loads the behaviour", async () => {
			const promptUnloaded = await harness.buildFinalSystemPrompt()
			expect(promptUnloaded).not.toContain("Tool Behaviour")

			engine.evaluateToolTriggers({ toolName: "bash", input: { command: "gh pr list" } }, 0)
			expect(await harness.buildFinalSystemPrompt()).toContain(behaviour.body)
		})

		it("keeps the static rules section byte-identical when a triggered behaviour loads", async () => {
			const promptBefore = await harness.buildFinalSystemPrompt()
			expect(promptBefore).toContain("## Rules")
			expect(promptBefore).not.toContain(behaviour.body)

			engine.evaluateToolTriggers({ toolName: "bash", input: { command: "gh pr list" } }, 0)

			const promptAfter = await harness.buildFinalSystemPrompt()
			expect(promptAfter).toContain(behaviour.body)
			// The rules block is untouched; the triggered block is inserted after
			// it by alphabetical id order, so removing the triggered body plus the
			// inter-block delimiter restores the exact prior prompt.
			expect(promptAfter.replace(`${behaviour.body}\n\n`, "")).toBe(promptBefore)
		})
	})
})
