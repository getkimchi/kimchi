import type { TodoScope } from "./types.js"

export type { TodoScope }

type UnknownRecord = Record<string, unknown>

function asString(value: unknown): string | undefined {
	const text = typeof value === "string" ? value.trim() : ""
	return text.length > 0 ? text : undefined
}

function rawKind(raw: UnknownRecord): string | undefined {
	return asString(raw.kind) ?? asString(raw.type)
}

function isEmptyScopeInput(scopeInput: unknown): boolean {
	if (scopeInput === undefined || scopeInput === null) return true
	if (typeof scopeInput === "string") {
		const trimmed = scopeInput.trim()
		return trimmed === "" || trimmed === "{}"
	}
	if (typeof scopeInput === "object") {
		return Object.keys(scopeInput as UnknownRecord).length === 0
	}
	return false
}

export interface ValidateScopeResult {
	scope?: TodoScope
	error?: string
}

/** Validate new tool input. Only the global scope is accepted for new writes. */
export function validateExplicitTodoScope(rawScope: unknown): ValidateScopeResult {
	if (isEmptyScopeInput(rawScope)) return {}
	if (typeof rawScope === "string") {
		const kind = asString(rawScope)
		if (!kind || kind === "global") return { scope: { kind: "global" } }
		return { error: `Unknown todo scope '${rawScope}'. Omit scope for auto-routing, or use {kind:"global"}.` }
	}
	if (typeof rawScope !== "object") {
		return { error: `Invalid todo scope: expected an object or string, got ${typeof rawScope}.` }
	}
	const raw = rawScope as UnknownRecord
	const kind = rawKind(raw)
	if (!kind) return { error: `Todo scope is missing 'kind'. Use "global".` }
	if (kind !== "global") return { error: `Unknown todo scope kind '${kind}'. Use "global".` }
	return { scope: { kind: "global" } }
}

/** Lenient normalization for internal writes to the only supported scope. */
export function normalizeTodoScope(_rawScope: unknown): TodoScope {
	return { kind: "global" }
}

/** Return whether a persisted Todo write belongs to the global replay stream. */
export function isGlobalTodoScope(rawScope: unknown): boolean {
	if (rawScope === undefined || rawScope === null) return true
	if (typeof rawScope === "string") {
		const key = rawScope.trim()
		return key === "" || key === "global"
	}
	if (typeof rawScope !== "object") return false
	const raw = rawScope as UnknownRecord
	return Object.keys(raw).length === 0 || rawKind(raw) === "global"
}

export function getTodoScopeKey(scope: TodoScope): string {
	if (scope.kind !== "global") throw new Error(`Invalid todo scope kind '${scope.kind}'`)
	return "global"
}

/** Parse a scope key from the global-only persisted store. */
export function parseTodoScopeKey(scopeKey: string): TodoScope {
	if (scopeKey !== "global") throw new Error(`Invalid todo scope key '${scopeKey}'`)
	return { kind: "global" }
}
