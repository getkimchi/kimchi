import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { parseTodoScopeKey } from "./scope.js"
import { getTodoState } from "./store.js"
import type { TodoItem, TodoStatus } from "./types.js"

function statusGlyph(status: TodoStatus): string {
	switch (status) {
		case "completed":
			return "✓"
		case "in_progress":
			return "▶"
		case "blocked":
			return "!"
		default:
			return "○"
	}
}

function formatTodoLine(todo: TodoItem): string {
	return `- ${statusGlyph(todo.status)} ${todo.content}`
}

function formatProgressSummary(todos: TodoItem[]): string {
	const total = todos.length
	if (total === 0) return ""
	const completed = todos.filter((todo) => todo.status === "completed").length
	const active = todos.filter((todo) => todo.status === "pending" || todo.status === "in_progress").length
	const blocked = todos.filter((todo) => todo.status === "blocked").length
	const parts = [`${completed}/${total} done`, `${active} active`]
	if (blocked > 0) parts.push(`${blocked} blocked`)
	return parts.join(" · ")
}

export function renderTodoEntries(
	todos: readonly TodoItem[],
	opts: { empty: string; separator: string; prefix?: string },
): string {
	if (todos.length === 0) return opts.empty
	return todos.map((todo) => `${opts.prefix ?? ""}[${todo.status}] #${todo.id} ${todo.content}`).join(opts.separator)
}

/** Render the global todo store as a stable markdown section. Legacy V1 keys
 *  normalize to global without adding phase/step-specific presentation. */
export function renderTodoStateMarkdown(sessionId: string): string | undefined {
	const todos: TodoItem[] = []
	for (const [scopeKey, scopeState] of Object.entries(getTodoState(sessionId).byScope)) {
		try {
			parseTodoScopeKey(scopeKey)
		} catch {
			continue
		}
		todos.push(...scopeState.todos)
	}
	if (todos.length === 0) return undefined
	const lines = ["## Current Todos", "", `**Global** (${formatProgressSummary(todos)})`]
	for (const todo of [...todos].sort((a, b) => a.id - b.id)) lines.push(formatTodoLine(todo))
	return lines.join("\n")
}

export function renderTodoStateBlock(ctx: ExtensionContext): string | undefined {
	return renderTodoStateMarkdown(ctx.sessionManager.getSessionId())
}

export { renderTodoStateMarkdown as __test_renderTodoStateMarkdown }
