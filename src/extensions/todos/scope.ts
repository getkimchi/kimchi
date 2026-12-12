import type { TodoScope } from "./types.js"

export type { TodoScope }

type UnknownRecord = Record<string, unknown>

export interface ScopeKindHandler {
	kind: string
	normalize(raw: UnknownRecord): TodoScope | undefined
	toKey(scope: TodoScope): string
	fromKey(parts: string[]): TodoScope | undefined
}

const scopeKindHandlers = new Map<string, ScopeKindHandler>()

function asString(value: unknown): string | undefined {
	const text = typeof value === "string" ? value.trim() : ""
	return text.length > 0 ? text : undefined
}

function rawKind(raw: UnknownRecord): string | undefined {
	return asString(raw.kind) ?? asString(raw.type)
}

export function registerTodoScopeKind(handler: ScopeKindHandler): void {
	scopeKindHandlers.set(handler.kind, handler)
}

registerTodoScopeKind({
	kind: "global",
	normalize: (raw) => (rawKind(raw) === undefined || rawKind(raw) === "global" ? { kind: "global" } : undefined),
	toKey: () => "global",
	fromKey: (parts) => (parts.length === 0 ? { kind: "global" } : undefined),
})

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

/** Lenient normalization for internal restore paths. Legacy V1 scopes collapse to global. */
export function normalizeTodoScope(_rawScope: unknown): TodoScope {
	return { kind: "global" }
}

/** Canonical identity of a supported current or historical scope used only
 * for replay isolation and merging. Returns undefined for malformed scopes.
 * No lifecycle scope is retained or introduced by this compatibility helper. */
export function getTodoReplayScopeIdentity(rawScope: unknown): string | undefined {
	if (rawScope === undefined || rawScope === null) return "global"
	if (typeof rawScope === "string") {
		const key = rawScope.trim()
		if (key === "" || key === "global") return "global"
		if (key === "ferment" || key === "ferment-step") return undefined
		let kind: string | undefined
		if (key.startsWith("ferment:")) kind = "ferment"
		else if (key.startsWith("ferment-step:")) kind = "ferment-step"
		if (!kind) return undefined
		const parts = key.slice(kind.length + 1).split(":")
		if (parts.length > (kind === "ferment" ? 1 : 2)) return undefined
		try {
			const [phaseId, stepId] = parts.map((part) => decodeURIComponent(part))
			if (!phaseId?.trim() || (kind === "ferment-step" && !stepId?.trim())) return undefined
			return JSON.stringify([kind, phaseId, stepId ?? null])
		} catch {
			return undefined
		}
	}
	if (typeof rawScope !== "object") return undefined
	const raw = rawScope as UnknownRecord
	if (Object.keys(raw).length === 0) return "global"
	const kind = rawKind(raw)
	if (kind === "global") return "global"
	if (kind !== "ferment" && kind !== "ferment-step") return undefined
	if (typeof raw.phaseId !== "string" || raw.phaseId.trim() === "") return undefined
	if (kind === "ferment-step" && (typeof raw.stepId !== "string" || raw.stepId.trim() === "")) {
		return undefined
	}
	return JSON.stringify([kind, raw.phaseId, kind === "ferment-step" ? raw.stepId : null])
}

export function getTodoScopeKey(scope: TodoScope): string {
	const handler = scopeKindHandlers.get(scope.kind)
	if (!handler) throw new Error(`Invalid todo scope kind '${scope.kind}'`)
	return handler.toKey(scope)
}

/** Parse scope keys from persisted state. V1 phase and step keys replay as global. */
export function parseTodoScopeKey(scopeKey: string): TodoScope {
	if (scopeKey === "ferment" || scopeKey.startsWith("ferment:") || scopeKey.startsWith("ferment-step:")) {
		return { kind: "global" }
	}
	const [kind, ...encodedParts] = scopeKey.split(":")
	const handler = kind ? scopeKindHandlers.get(kind) : undefined
	if (!handler) throw new Error(`Invalid todo scope key '${scopeKey}'`)
	const scope = handler.fromKey(encodedParts.map((part) => decodeURIComponent(part)))
	if (!scope) throw new Error(`Invalid todo scope key '${scopeKey}'`)
	return scope
}
