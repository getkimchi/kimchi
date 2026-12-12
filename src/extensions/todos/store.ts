import { isStaleCtxError } from "../stale-ctx.js"
import { getOrCreateInnerMap } from "./nested-maps.js"
import { createEmptyTodosSliceState, reduceReplaceList } from "./reducer.js"
import { getTodoReplayScopeIdentity, getTodoScopeKey, normalizeTodoScope } from "./scope.js"
import type {
	TodoCounts,
	TodoDraft,
	TodoItem,
	TodoScope,
	TodosSliceState,
	TodoWriteContext,
	WriteTodosDetails,
	WriteTodosParams,
} from "./types.js"

export const GLOBAL_TODO_SCOPE: TodoScope = { kind: "global" }

/** Per-session todo state. Keyed by session id so that two concurrent keyed
 * sessions in the same process do not see each other's todos. */
const stateMap = new Map<string, TodosSliceState>()
const todoStoreListeners = new Set<
	(details: WriteTodosDetails, sessionId: string, context?: TodoWriteContext) => void
>()
/** Monotonic per-session, per-scope write counter. Bumped on every committed
 *  write so consumers can detect "the list changed since I last looked"
 *  without comparing content. Volatile bookkeeping — never persisted. */
const scopeWriteVersions = new Map<string, Map<string, number>>()

/** Current monotonic version of a scope's list (0 when never written). */
export function getTodoScopeVersion(scope: TodoScope, sessionId: string): number {
	return scopeWriteVersions.get(sessionId)?.get(getTodoScopeKey(scope)) ?? 0
}

function bumpTodoScopeVersion(scope: TodoScope, sessionId: string): void {
	const byScope = getOrCreateInnerMap(scopeWriteVersions, sessionId)
	const scopeKey = getTodoScopeKey(scope)
	byScope.set(scopeKey, (byScope.get(scopeKey) ?? 0) + 1)
}

/** Per-session, per-scope count of non-todo tool calls since the last write
 *  to that scope's list, keyed by session id and normalized scope key. */
const toolCallsSinceTodoWrite = new Map<string, Map<string, number>>()

/** Per-session count of all non-todo tool calls, regardless of whether a todo
 * list exists. Used by the one-shot early nudge to detect multi-step work
 * without a todo list. Never reset (one-shot gate is `todoNudgeFired`). */
const workToolCallsSinceStart = new Map<string, number>()

/** Per-session flag: has this session ever had a todo list? Used to gate
 * the one-shot early nudge — only fires when no list has ever been created. */
const sessionsWithTodos = new Set<string>()

/** Per-session flag: has the one-shot early nudge already fired? Prevents
 * the nudge from recurring after it fires once. */
const todoNudgeFired = new Set<string>()

/** Tracks whether the todo list has been updated since creation (vs create-and-forget).
 * Reset to false on create, set to true on any subsequent write. */
const todoListEverUpdated = new Set<string>()

export function getToolCallsSinceTodoWrite(scope: TodoScope, sessionId: string): number {
	return toolCallsSinceTodoWrite.get(sessionId)?.get(getTodoScopeKey(scope)) ?? 0
}

/** Increment the staleness counter for one scope's list and return the new
 *  post-increment count. */
export function bumpToolCallsSinceTodoWrite(scope: TodoScope, sessionId: string): number {
	const byScope = getOrCreateInnerMap(toolCallsSinceTodoWrite, sessionId)
	const scopeKey = getTodoScopeKey(scope)
	const next = (byScope.get(scopeKey) ?? 0) + 1
	byScope.set(scopeKey, next)
	return next
}

/** Increment the cumulative count of non-todo tool calls for a session.
 * Used by the one-shot early nudge — always incremented, never reset. */
export function bumpWorkToolCalls(sessionId: string): void {
	workToolCallsSinceStart.set(sessionId, (workToolCallsSinceStart.get(sessionId) ?? 0) + 1)
}

/** Returns the cumulative count of non-todo tool calls for a session. */
export function getWorkToolCalls(sessionId: string): number {
	return workToolCallsSinceStart.get(sessionId) ?? 0
}

export function resetToolCallsSinceTodoWrite(scope: TodoScope, sessionId: string): void {
	const byScope = toolCallsSinceTodoWrite.get(sessionId)
	if (byScope) byScope.delete(getTodoScopeKey(scope))
}

/** Session-wide cleanup: clears every scope's staleness counter for the
 *  session (replay, shutdown). Other sessions on the same host are
 *  unaffected. */
export function clearToolCallsSinceTodoWriteForSession(sessionId: string): void {
	toolCallsSinceTodoWrite.delete(sessionId)
}

/** Returns true if this session has ever had any todos in its store. */
export function hasEverHadTodos(sessionId: string): boolean {
	return sessionsWithTodos.has(sessionId)
}

/** Returns true if the one-shot early nudge has already fired for this session. */
export function hasTodoNudgeFired(sessionId: string): boolean {
	return todoNudgeFired.has(sessionId)
}

/** Marks that the one-shot early nudge has fired for this session. */
export function markTodoNudgeFired(sessionId: string): void {
	todoNudgeFired.add(sessionId)
}

/** Returns true if the todo list has been updated since creation (not create-and-forget). */
export function hasTodoListBeenUpdated(sessionId: string): boolean {
	return todoListEverUpdated.has(sessionId)
}

function getSessionState(sessionId: string): TodosSliceState {
	const existing = stateMap.get(sessionId)
	if (existing) {
		return existing
	}
	const created = createEmptyTodosSliceState()
	stateMap.set(sessionId, created)
	return created
}

function setSessionState(sessionId: string, next: TodosSliceState): void {
	stateMap.set(sessionId, next)
}

export function getTodoState(sessionId: string): TodosSliceState {
	return getSessionState(sessionId)
}

/** Resolve the single supported scope. The session id remains explicit at
 *  this boundary because the store is session-keyed. */
export function resolveTodoScope(_sessionId: string, scopeInput?: unknown): TodoScope {
	return normalizeTodoScope(scopeInput)
}

function resolveWriteTodoScope(params: WriteTodosParams, sessionId: string): TodoScope {
	return resolveTodoScope(sessionId, params.scope)
}

function notifyTodoStoreListeners(details: WriteTodosDetails, sessionId: string, context?: TodoWriteContext): void {
	// Isolate listener failures: the store is already updated when listeners
	// run, so an exception escaping here would surface as a bogus "Failed to
	// write todos" tool result even though the write landed (observed: a
	// listener leaked by a disposed session threw the stale-ctx error and the
	// model abandoned todo updates for the rest of that session).
	for (const listener of [...todoStoreListeners]) {
		try {
			listener(details, sessionId, context)
		} catch (error) {
			console.error("Todo store listener failed:", error)
			// A stale-ctx listener holds a disposed session's runtime and will
			// throw on every write forever — stop calling it. Generic errors may
			// be transient, so those listeners stay subscribed.
			if (isStaleCtxError(error)) {
				todoStoreListeners.delete(listener)
			}
		}
	}
}

export function applyWriteTodos(
	params: WriteTodosParams,
	sessionId: string,
	context?: TodoWriteContext,
): WriteTodosDetails {
	const scope = resolveWriteTodoScope(params, sessionId)
	const current = getSessionState(sessionId)
	const result = reduceReplaceList(current, { ...params, scope })
	setSessionState(sessionId, result.state)
	bumpTodoScopeVersion(scope, sessionId)

	// Track session state for nudge gating and create-and-forget detection.
	const hadTodosBefore = sessionsWithTodos.has(sessionId)
	const hasTodosAfter = result.details.todos.length > 0
	if (hasTodosAfter) {
		sessionsWithTodos.add(sessionId)
		// If the session already had todos, this is an update (not initial creation).
		if (hadTodosBefore) {
			todoListEverUpdated.add(sessionId)
		}
	} else if (hadTodosBefore) {
		// Clearing todos counts as an update.
		todoListEverUpdated.add(sessionId)
	}

	notifyTodoStoreListeners(result.details, sessionId, context)
	return result.details
}

export function getTodosForScope(scope: TodoScope, sessionId: string): TodoItem[] {
	return getSessionState(sessionId).byScope[getTodoScopeKey(scope)]?.todos ?? []
}

function isThenable(value: unknown): boolean {
	return (
		(typeof value === "object" || typeof value === "function") &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	)
}

/**
 * Synchronous read-modify-write on one scope's todo list.
 *
 * Reads the latest list for the scope, invokes `mutator` on a detached
 * snapshot, and commits the returned drafts via `applyWriteTodos` without
 * yielding to the event loop. Parallel add/mark calls therefore serialize
 * naturally with each other and with the remaining synchronous write paths
 * (replacement, clear, commands, ferment bridge) — there is no await between
 * read and commit anywhere.
 *
 * Contract:
 * - `undefined` commits nothing and notifies no store subscribers.
 * - The mutator only ever sees a detached snapshot, so a mutator that
 *   throws (or misbehaves) cannot modify stored items.
 * - A thenable result is rejected before committing: mutators must be
 *   synchronous. The `TodoDraft[] | undefined` return type also fails type
 *   checking for async callbacks; this guard covers callers that cast.
 * - Mutators must be pure: no reentrant store writes or async side effects.
 */
export function applyTodoMutation(
	scope: TodoScope,
	sessionId: string,
	mutator: (todos: readonly Readonly<TodoItem>[]) => TodoDraft[] | undefined,
	context?: TodoWriteContext,
): WriteTodosDetails | undefined {
	const snapshot = getTodosForScope(scope, sessionId).map((todo) => ({ ...todo }))
	const drafts = mutator(snapshot)
	if (drafts === undefined) return undefined
	if (isThenable(drafts)) {
		throw new Error("applyTodoMutation mutator must be synchronous — returned a thenable, refusing to commit")
	}
	return applyWriteTodos({ scope, todos: drafts }, sessionId, context)
}

export function getTodoCountsForScope(scope: TodoScope, sessionId: string): TodoCounts {
	const todos = getTodosForScope(scope, sessionId)
	return {
		total: todos.length,
		completed: todos.filter((todo) => todo.status === "completed").length,
		pending: todos.filter((todo) => todo.status === "pending").length,
		blocked: todos.filter((todo) => todo.status === "blocked").length,
		inProgress: todos.filter((todo) => todo.status === "in_progress").length,
	}
}

export function subscribeTodoStore(
	listener: (details: WriteTodosDetails, sessionId: string, context?: TodoWriteContext) => void,
): () => void {
	todoStoreListeners.add(listener)
	return () => {
		todoStoreListeners.delete(listener)
	}
}

export function clearTodoStore(sessionId: string): void {
	stateMap.delete(sessionId)
	scopeWriteVersions.delete(sessionId)
}

export function restoreTodoStoreFromDetails(details: readonly WriteTodosDetails[], sessionId: string): void {
	const latestByOriginalScope = new Map<string, WriteTodosDetails>()
	let hasInvalidScopes = false
	for (const detail of details) {
		const identity = getTodoReplayScopeIdentity(detail.scope)
		if (identity === undefined) {
			hasInvalidScopes = true
		} else {
			latestByOriginalScope.set(identity, detail)
		}
	}

	let restored = createEmptyTodosSliceState()
	if (!hasInvalidScopes && latestByOriginalScope.size === 1 && latestByOriginalScope.has("global")) {
		// Ordinary journals keep full replacement semantics and existing IDs.
		for (const detail of details) {
			restored = reduceReplaceList(restored, { scope: detail.scope, todos: detail.todos }).state
		}
	} else {
		// Preserve the final list of each distinct historical scope. Clears
		// apply to their original scope, not to unrelated historical lists.
		const merged = [...latestByOriginalScope.values()]
			.flatMap((detail) => detail.todos)
			.map((todo, index) => ({ ...todo, id: index + 1 }))
		restored = reduceReplaceList(restored, { scope: GLOBAL_TODO_SCOPE, todos: merged }).state
	}
	setSessionState(sessionId, restored)

	// Populate nudge/create-and-forget tracking so resumed sessions don't
	// get false positives. If the branch has any todos, the session has had
	// todos. If the branch has 2+ todo writes, the list has been updated.
	const hasAnyTodos = Object.values(restored.byScope).some((scope) => scope.todos.length > 0)
	if (hasAnyTodos) {
		sessionsWithTodos.add(sessionId)
	}
	if (details.length >= 2) {
		todoListEverUpdated.add(sessionId)
	}
}

export function __resetTodoStore(): void {
	stateMap.clear()
	todoStoreListeners.clear()
	toolCallsSinceTodoWrite.clear()
	workToolCallsSinceStart.clear()
	sessionsWithTodos.clear()
	todoNudgeFired.clear()
	todoListEverUpdated.clear()
	scopeWriteVersions.clear()
}
