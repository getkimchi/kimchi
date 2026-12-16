import { beforeEach, describe, expect, it } from "vitest"
import { __test_renderTodoPromptBlock } from "./prompt-block.js"
import { __test_renderTodoStateMarkdown } from "./state-markdown.js"
import { __resetTodoStore, applyWriteTodos, bumpToolCallsSinceTodoWrite, GLOBAL_TODO_SCOPE } from "./store.js"
import type { TodoStatus } from "./types.js"

const TEST_SESSION_ID = "test-session"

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

describe("todo prompt block", () => {
	beforeEach(() => {
		__resetTodoStore()
	})

	it("renders guidance without a current list", () => {
		const block = __test_renderTodoPromptBlock()
		expect(block).toContain("## Todos")
		expect(block).toContain("contract with the user")
		expect(block).toContain("code changes, debugging, reviews, investigations")
		expect(block).toContain("start short (2-3 items)")
		expect(block).toContain("Skip it for single-step answers")
		expect(block).toContain("Do not leave TODO placeholders in code")
		expect(block).toContain("pair todo updates with work tool calls when possible")
		expect(block).toContain("todo-only updates are appropriate at wrap-up")
		expect(block).toContain("Preserve deferred, blocked, uncertain, and awaiting-approval work")
		expect(block).toContain("natural breakpoint")
		expect(block).toContain("staleness warning")
		expect(block).toContain("never authorize")
		expect(block).toContain("explicit user approval")
		expect(block).not.toContain("before your final response")
	})

	it("keeps guidance stable when todos exist", () => {
		applyWriteTodos(
			{
				todos: [
					{ content: "alpha", status: "in_progress" },
					{ content: "bravo", status: "pending" },
				],
			},
			TEST_SESSION_ID,
		)

		expect(__test_renderTodoPromptBlock()).not.toContain("Current global todos:")
		expect(__test_renderTodoPromptBlock()).not.toContain("alpha")
		expect(__test_renderTodoPromptBlock()).not.toContain("bravo")
	})

	it("guidance speaks only the one-tool contract without retired verbs", () => {
		const block = __test_renderTodoPromptBlock()
		for (const retired of [
			"create_todos",
			"update_todos",
			"add_todo",
			"mark_todo",
			"clear_todos",
			"write_todos",
			"confirm_todos",
		]) {
			expect(block).not.toContain(retired)
		}
		expect(block).toContain("update to re-status or edit existing items by id")
		expect(block).toContain("keeping existing ids and user-created todos")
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
