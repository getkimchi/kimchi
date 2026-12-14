import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Ferment, Phase } from "../../ferment/types.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { FERMENT_EVENTS } from "../ferment/domain-events.js"
import { setActive } from "../ferment/state.js"
import {
	bumpStallCounter,
	FERMENT_STEP_STALL_CUSTOM_TYPE,
	fireStepStallSteerIfStalled,
	registerFermentTodoSync,
} from "../ferment/todo-sync.js"
import { buildSystemPrompt, type EnvironmentInfo } from "../prompt-construction/system-prompt.js"
import { FERMENT_TODO_GUIDANCE, renderFermentTodoPromptBlock } from "./ferment-prompt-block.js"
import { __test_renderTodoStateMarkdown, renderTodoStateBlock } from "./state-markdown.js"
import { __resetTodoStore, applyWriteTodos, bumpToolCallsSinceTodoWrite, GLOBAL_TODO_SCOPE } from "./store.js"
import { registerTodosTool } from "./tool.js"
import type { TodoStatus } from "./types.js"

const TEST_SESSION_ID = "test-session"

const testEnv: EnvironmentInfo = {
	os: "Linux",
	rawPlatform: "linux",
	cpuArchitecture: "x64",
	shell: "/bin/bash",
	osVersion: "test",
	username: "testuser",
	homeDir: "/home/testuser",
	cwd: "/home/testuser/project",
	documentsDir: "/home/testuser/project/.kimchi/docs",
	localDate: "2026-01-01",
	isGitRepo: false,
}

/** The todo guidance now lives in the tool descriptions. Collect them the way
 *  the model sees them: every registered todo tool's description, joined. */
function collectTodoToolDescriptions(): string {
	const pi = createExtensionApi()
	registerTodosTool(pi.api)
	return pi
		.getRegisteredTools()
		.map((tool) => tool.description)
		.filter((description): description is string => typeof description === "string")
		.join("\n")
}

// ─── Test helpers ───────────────────────────────────────────────────────────

/** Write a single global todo with the given content and status. */
function writeTodo(content: string, status: TodoStatus, sessionId: string = TEST_SESSION_ID): void {
	applyWriteTodos({ todos: [{ content, status }] }, sessionId)
}

/** Write a single global todo, then bump the staleness counter N times. */
function writeTodoAndBump(
	content: string,
	status: TodoStatus,
	bumps: number,
	sessionId: string = TEST_SESSION_ID,
): void {
	writeTodo(content, status, sessionId)
	for (let i = 0; i < bumps; i++) bumpToolCallsSinceTodoWrite(GLOBAL_TODO_SCOPE, sessionId)
}

/** Create a todo list then write it a second time to mark it as "updated" (not create-and-forget). */
function createAndUpdateTodo(content: string, status: TodoStatus, sessionId: string = TEST_SESSION_ID): void {
	writeTodo(content, status, sessionId)
	writeTodo(content, status, sessionId)
}

// ─── Cross-session stall-counter helpers ────────────────────────────────────

function createFakePI(): {
	pi: ExtensionAPI
	emit: (channel: string, payload: unknown) => void
	sendMessage: ExtensionAPI["sendMessage"]
} {
	const listeners = new Map<string, Array<(payload: unknown) => void>>()

	const events = {
		on: (channel: string, handler: (payload: unknown) => void) => {
			if (!listeners.has(channel)) {
				listeners.set(channel, [])
			}
			const list = listeners.get(channel)
			if (list) {
				list.push(handler)
			}
			return () => {
				const list = listeners.get(channel)
				if (list) {
					const idx = list.indexOf(handler)
					if (idx !== -1) list.splice(idx, 1)
				}
			}
		},
		emit: (channel: string, payload: unknown) => {
			const list = listeners.get(channel)
			if (list) {
				for (const fn of list) {
					fn(payload)
				}
			}
		},
	}

	const sendMessage = vi.fn()
	const pi = {
		events,
		sendMessage,
	} as unknown as ExtensionAPI

	return { pi, emit: events.emit, sendMessage: sendMessage as unknown as ExtensionAPI["sendMessage"] }
}

function createTestFerment(phaseId: string, stepCount: number): Ferment {
	const steps = Array.from({ length: stepCount }, (_, i) => ({
		id: `step-${i + 1}`,
		index: i + 1,
		description: `Step ${i + 1}`,
		status: "pending" as const,
	}))

	const phase: Phase = {
		id: phaseId,
		index: 1,
		name: "Test Phase",
		goal: "Test phase goal",
		status: "active",
		steps,
	}

	return {
		id: "ferment-prompt-block-test",
		name: "Test Ferment",
		status: "running",
		worktree: { path: "/tmp" },
		scoping: {},
		phases: [phase],
		decisions: [],
		memories: [],
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	}
}

// ─── Test suites ────────────────────────────────────────────────────────────

describe("todo guidance lives in the tool descriptions", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("no longer registers a system-prompt block", () => {
		// The guidance used to be a ~1.6k-char system-prompt block in every
		// session. It now rides on the tool descriptions, where the model acts
		// on it — see src/extensions/todos/tool.ts.
		const prompt = buildSystemPrompt({
			tools: [],
			env: testEnv,
			mode: "single",
		})
		expect(prompt).not.toContain("## Todos")
		expect(prompt).not.toContain("contract with the user")
	})

	it("carries the usage rules on the todo tool descriptions", () => {
		const descriptions = collectTodoToolDescriptions()

		expect(descriptions).toContain("Start short (2-3 items)")
		expect(descriptions).toContain("skip it for single-step answers")
		expect(descriptions).toContain("Keep at most one item in_progress")
		expect(descriptions).toContain("preserve deferred, blocked, uncertain, and awaiting-approval work")
	})
})

describe("todo state prompt block (headless)", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("returns undefined when the store is empty", () => {
		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toBeUndefined()
	})

	it("returns undefined when only the global scope is empty", () => {
		applyWriteTodos({ scope: { kind: "global" }, todos: [] }, TEST_SESSION_ID)
		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toBeUndefined()
	})

	it("renders global todos with widget-style glyphs", () => {
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [
					{ content: "pending one", status: "pending" },
					{ content: "working one", status: "in_progress" },
					{ content: "blocked one", status: "blocked" },
					{ content: "done one", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(md).toBeDefined()
		expect(md).toContain("## Current Todos")
		expect(md).toContain("**Global**")
		expect(md).toContain("- ○ pending one")
		expect(md).toContain("- ▶ working one")
		expect(md).toContain("- ! blocked one")
		expect(md).toContain("- ✓ done one")
	})

	it("renders a progress summary in the scope header", () => {
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [
					{ content: "pending one", status: "pending" },
					{ content: "working one", status: "in_progress" },
					{ content: "blocked one", status: "blocked" },
					{ content: "done one", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(md).toContain("1/4 done · 2 active · 1 blocked")
	})

	it("renders a ferment phase with header and indented steps", () => {
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] Test Phase", status: "in_progress", activeForm: "Test Phase" },
					{ content: "↳ Step 1", status: "completed" },
					{ content: "↳ Step 2", status: "in_progress" },
					{ content: "↳ Step 3", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(md).toContain("**[Phase 1] Test Phase**")
		expect(md).toContain("- ✓ ↳ Step 1")
		expect(md).toContain("- ▶ ↳ Step 2")
		expect(md).toContain("- ○ ↳ Step 3")
	})

	it("renders ferment-step scopes with a header line per step", () => {
		applyWriteTodos(
			{
				scope: { kind: "ferment-step", phaseId: "phase-1", stepId: "step-2" },
				todos: [{ content: "agent-written plan bullet", status: "in_progress" }],
			},
			TEST_SESSION_ID,
		)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(md).toContain("**Step phase-1/step-2**")
		expect(md).toContain("- ▶ agent-written plan bullet")
	})

	it("groups global + multiple ferment phases together", () => {
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "global thing", status: "pending" }],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] First", status: "in_progress", activeForm: "First" },
					{ content: "↳ step", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-2" },
				todos: [
					{ content: "[Phase 2] Second", status: "in_progress", activeForm: "Second" },
					{ content: "↳ other step", status: "completed" },
				],
			},
			TEST_SESSION_ID,
		)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		// Sections in order: Global, Phase 1, Phase 2
		const globalIdx = md?.indexOf("**Global**") ?? -1
		const phase1Idx = md?.indexOf("**[Phase 1] First**") ?? -1
		const phase2Idx = md?.indexOf("**[Phase 2] Second**") ?? -1
		expect(globalIdx).toBeGreaterThanOrEqual(0)
		expect(phase1Idx).toBeGreaterThan(globalIdx)
		expect(phase2Idx).toBeGreaterThan(phase1Idx)
	})

	it("reflects subsequent writes (renders fresh state each call)", () => {
		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toBeUndefined()

		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "first", status: "pending" }],
			},
			TEST_SESSION_ID,
		)
		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toContain("- ○ first")

		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "first", status: "completed" }],
			},
			TEST_SESSION_ID,
		)
		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toContain("- ✓ first")
	})
})

describe("state markdown purity (cache-safety contract)", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("renders byte-identical output across staleness counter changes", () => {
		writeTodo("work", "in_progress")
		const baseline = __test_renderTodoStateMarkdown(TEST_SESSION_ID)

		for (let i = 0; i < 30; i++) bumpToolCallsSinceTodoWrite(GLOBAL_TODO_SCOPE, TEST_SESSION_ID)

		expect(__test_renderTodoStateMarkdown(TEST_SESSION_ID)).toBe(baseline)
	})

	it("contains no staleness or create-and-forget warnings at any counter value", () => {
		writeTodoAndBump("work", "in_progress", 30)

		const md = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(md).toContain("work")
		expect(md).not.toContain("changes since last update")
		expect(md).not.toContain("never updated")
	})

	it("two renders of the same store are byte-identical", () => {
		createAndUpdateTodo("work", "completed")

		const first = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		const second = __test_renderTodoStateMarkdown(TEST_SESSION_ID)
		expect(second).toBe(first)
	})
})

describe("todo state block visibility", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("renders markdown when the session has a UI and todos exist", () => {
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "headline", status: "pending" }],
			},
			TEST_SESSION_ID,
		)
		const ctx = createContext({ hasUI: true, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		expect(renderTodoStateBlock(ctx)).toContain("- ○ headline")
	})

	it("returns undefined when the session has a UI but the store is empty", () => {
		const ctx = createContext({ hasUI: true, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		expect(renderTodoStateBlock(ctx)).toBeUndefined()
	})

	it("renders markdown when the session is headless", () => {
		applyWriteTodos(
			{
				scope: { kind: "global" },
				todos: [{ content: "headline", status: "pending" }],
			},
			TEST_SESSION_ID,
		)
		const ctx = createContext({ hasUI: false, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		expect(renderTodoStateBlock(ctx)).toContain("- ○ headline")
	})

	it("renders ferment-scoped todos in TUI mode", () => {
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] Implementation", status: "in_progress" },
					{ content: "↳ Step 1", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)
		const ctx = createContext({ hasUI: true, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		const block = renderTodoStateBlock(ctx)
		expect(block).toContain("[Phase 1] Implementation")
		expect(block).toContain("↳ Step 1")
	})
})

describe("todo state block rendering", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("renders todo state markdown when the store is populated", () => {
		applyWriteTodos(
			{
				scope: { kind: "ferment", phaseId: "phase-1" },
				todos: [
					{ content: "[Phase 1] Build", status: "in_progress" },
					{ content: "↳ Write code", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		const ctx = createContext({ hasUI: true, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		// renderTodoStateBlock in TUI mode: state lives in the context event, not
		// the system prompt — the block is just the same markdown renderer.
		const md = renderTodoStateBlock(ctx)
		expect(md).toContain("## Current Todos")
		expect(md).toContain("[Phase 1] Build")
		expect(md).toContain("↳ Write code")
	})

	it("does not append todo state when store is empty", () => {
		const ctx = createContext({ hasUI: true, sessionManager: { getSessionId: () => TEST_SESSION_ID } })
		// Empty store → undefined (the context handler skips injection).
		const md = renderTodoStateBlock(ctx)
		expect(md).toBeUndefined()
	})
})

describe("ferment-conditional todo guidance", () => {
	function makeFerment(): Ferment {
		return {
			id: "f-guidance-test",
			name: "Guidance Test",
			status: "running",
			worktree: { path: "/tmp" },
			scoping: {},
			phases: [],
			decisions: [],
			memories: [],
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		}
	}

	afterEach(() => {
		setActive(undefined)
	})

	it("the ferment supplement stays independent of the todo tool descriptions", () => {
		const withoutFerment = collectTodoToolDescriptions()
		setActive(makeFerment())
		const withFerment = collectTodoToolDescriptions()
		expect(withFerment).toBe(withoutFerment)
		expect(withFerment).not.toContain("When working inside a ferment step")
	})

	it("ferment supplement block renders only while a ferment is active", () => {
		expect(renderFermentTodoPromptBlock()).toBeUndefined()

		setActive(makeFerment())
		const supplement = renderFermentTodoPromptBlock()
		expect(supplement).toBe(FERMENT_TODO_GUIDANCE)
		expect(supplement).toContain("When working inside a ferment step")
		expect(supplement).toContain("sub-task todo list is OPTIONAL")
	})

	it("ferment step guidance permits focused steps to skip todo lists (measured run: 22 create_todos in 28 steps manufactured churn)", () => {
		setActive(makeFerment())
		const supplement = renderFermentTodoPromptBlock()
		expect(supplement).toContain("skip the list and just do the work")
		expect(supplement).toContain("roughly 5+ tool calls")
		expect(supplement).toContain("state of record")
		expect(supplement).toContain("one batched update_todos call")
		expect(supplement).toContain("never spend a whole turn only updating todos")
	})

	it("ferment supplement block is absent once the ferment is cleared", () => {
		setActive(undefined)
		expect(renderFermentTodoPromptBlock()).toBeUndefined()
	})
})

describe("cross-session stall steer isolation", () => {
	afterEach(() => {
		setActive(undefined)
	})

	function stallSteers(sendMessage: ExtensionAPI["sendMessage"]): unknown[] {
		return vi
			.mocked(sendMessage)
			.mock.calls.filter(
				([message]) => (message as { customType?: string }).customType === FERMENT_STEP_STALL_CUSTOM_TYPE,
			)
	}

	it("fires the stall steer only for the session whose step stalls", () => {
		const { pi, emit, sendMessage } = createFakePI()
		const ferment = createTestFerment("phase-1", 1)
		setActive(ferment)

		const unsubA = registerFermentTodoSync(pi, "session-a")

		emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-1",
			phaseIndex: 1,
			phaseName: "Test Phase",
		})
		emit(FERMENT_EVENTS.STEP_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-1",
			stepId: "step-1",
			stepIndex: 1,
		})

		// Bump session A's stall counter across the 12-turn threshold.
		for (let i = 0; i < 12; i++) {
			bumpStallCounter("session-a")
		}

		fireStepStallSteerIfStalled(pi, "session-a")
		// Session B has no running step and no stall counter; no steer.
		fireStepStallSteerIfStalled(pi, "session-b")

		const steers = stallSteers(sendMessage)
		expect(steers).toHaveLength(1)
		expect((steers[0] as [{ content: string }])[0].content).toContain("Step todos have not been updated for 12 turns")

		// And the stalling session's own state block stays free of stall text.
		const mdA = __test_renderTodoStateMarkdown("session-a")
		expect(mdA).not.toContain("have not been updated")

		unsubA()
	})

	it("is one-shot per stall epoch and resets on a step-scope todo write", () => {
		const { pi, emit, sendMessage } = createFakePI()
		const ferment = createTestFerment("phase-epoch", 1)
		setActive(ferment)

		const unsub = registerFermentTodoSync(pi, "session-epoch")

		emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-epoch",
			phaseIndex: 1,
			phaseName: "Test Phase",
		})
		emit(FERMENT_EVENTS.STEP_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-epoch",
			stepId: "step-1",
			stepIndex: 1,
		})

		for (let i = 0; i < 12; i++) bumpStallCounter("session-epoch")
		fireStepStallSteerIfStalled(pi, "session-epoch")
		for (let i = 0; i < 5; i++) bumpStallCounter("session-epoch")
		fireStepStallSteerIfStalled(pi, "session-epoch")
		expect(stallSteers(sendMessage)).toHaveLength(1)

		// A step-scope todo write resets the epoch; crossing the threshold
		// again fires exactly one more steer.
		applyWriteTodos(
			{
				scope: { kind: "ferment-step", phaseId: "phase-epoch", stepId: "step-1" },
				todos: [{ content: "tried X", status: "in_progress" }],
			},
			"session-epoch",
		)
		for (let i = 0; i < 12; i++) bumpStallCounter("session-epoch")
		fireStepStallSteerIfStalled(pi, "session-epoch")
		expect(stallSteers(sendMessage)).toHaveLength(2)

		unsub()
	})

	it("does not fire at under-threshold turn counts (measured run: 5-turn nag manufactured churn)", () => {
		const { pi, emit, sendMessage } = createFakePI()
		const ferment = createTestFerment("phase-quiet", 1)
		setActive(ferment)

		const unsub = registerFermentTodoSync(pi, "session-quiet")

		emit(FERMENT_EVENTS.PHASE_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-quiet",
			phaseIndex: 1,
			phaseName: "Test Phase",
		})
		emit(FERMENT_EVENTS.STEP_STARTED, {
			fermentId: ferment.id,
			phaseId: "phase-quiet",
			stepId: "step-1",
			stepIndex: 1,
		})

		for (let i = 0; i < 10; i++) bumpStallCounter("session-quiet")
		fireStepStallSteerIfStalled(pi, "session-quiet")

		expect(stallSteers(sendMessage)).toHaveLength(0)

		unsub()
	})
})
