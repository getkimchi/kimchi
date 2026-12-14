export const TODO_TOOL_RESULT_SCHEMA_VERSION = 1 as const

export const TODO_STATUS = {
	PENDING: "pending",
	IN_PROGRESS: "in_progress",
	BLOCKED: "blocked",
	COMPLETED: "completed",
} as const
export const TODO_STATUSES = Object.values(TODO_STATUS)
export type TodoStatus = (typeof TODO_STATUSES)[number]

export interface TodoScopeGlobal {
	kind: "global"
}

export type TodoScope = TodoScopeGlobal

export interface TodoDraft {
	id?: number
	content: string
	status: TodoStatus
	activeForm?: string
	note?: string
}

export interface TodoItem {
	id: number
	content: string
	status: TodoStatus
	activeForm?: string
	note?: string
}

export interface TodoScopeState {
	nextId: number
	todos: TodoItem[]
}

export interface TodosSliceState {
	byScope: Record<string, TodoScopeState>
}

export interface TodoCounts {
	total: number
	completed: number
	pending: number
	blocked: number
	inProgress: number
}

export interface WriteTodosParams {
	scope?: unknown
	todos: TodoDraft[]
}

/** Origin of a todo store write. Determines whether the write can
 *  acknowledge user input (see todos/reconciliation.ts): real assistant
 *  (tool) and command writes reconcile their scope; unattributed writes —
 *  no context passed, e.g. the ferment bridge's background lifecycle
 *  sync — do not. */
export type TodoWriteOrigin = "tool" | "command"

/** Context attached to a store write so subscribers can tell real
 *  reconciling writes from background ones. */
export interface TodoWriteContext {
	origin: TodoWriteOrigin
	/** Session input revision accepted when the write was admitted. */
	inputRevision?: number
}

export interface WriteTodosDetails {
	schemaVersion: typeof TODO_TOOL_RESULT_SCHEMA_VERSION
	scope: TodoScope
	todos: TodoItem[]
	updatedAt: string
}
