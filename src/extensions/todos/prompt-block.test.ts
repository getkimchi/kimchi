import { beforeEach, describe, expect, it } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { buildSystemPrompt, type EnvironmentInfo } from "../prompt-construction/system-prompt.js"
import { __test_renderTodoStateMarkdown } from "./state-markdown.js"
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
function _writeTodoAndBump(
	content: string,
	status: TodoStatus,
	bumps: number,
	sessionId: string = TEST_SESSION_ID,
): void {
	writeTodo(content, status, sessionId)
	for (let i = 0; i < bumps; i++) bumpToolCallsSinceTodoWrite(GLOBAL_TODO_SCOPE, sessionId)
}

/** Create a todo list then write it a second time to mark it as "updated" (not create-and-forget). */
function _createAndUpdateTodo(content: string, status: TodoStatus, sessionId: string = TEST_SESSION_ID): void {
	writeTodo(content, status, sessionId)
	writeTodo(content, status, sessionId)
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

		expect(descriptions).toContain("contract with the user")
		expect(descriptions).toContain("code changes, debugging, reviews, investigations")
		expect(descriptions).toContain("start short (2-3 items)")
		expect(descriptions).toContain("Skip it for single-step answers")
		expect(descriptions).toContain("Do not leave TODO placeholders in code")
		expect(descriptions).toContain("pair todo updates with work tool calls when possible")
		expect(descriptions).toContain("todo-only updates are appropriate at wrap-up")
		expect(descriptions).toContain("Preserve deferred, blocked, uncertain, and awaiting-approval work")
		expect(descriptions).toContain("natural breakpoint")
		expect(descriptions).toContain("staleness warning")
		expect(descriptions).toContain("never authorize")
		expect(descriptions).toContain("explicit user approval")
		expect(descriptions).not.toContain("before your final response")
	})

	it("guidance speaks only the one-tool contract without retired verbs", () => {
		const descriptions = collectTodoToolDescriptions()
		for (const retired of [
			"create_todos",
			"update_todos",
			"add_todo",
			"mark_todo",
			"clear_todos",
			"write_todos",
			"confirm_todos",
		]) {
			expect(descriptions).not.toContain(retired)
		}
		expect(descriptions).toContain("`update` re-statuses or edits existing items by id")
		expect(descriptions).toContain("keeping existing ids and user-created todos")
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
})
