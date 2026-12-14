import { describe, expect, it } from "vitest"
import {
	getTodoScopeKey,
	isGlobalTodoScope,
	normalizeTodoScope,
	parseTodoScopeKey,
	validateExplicitTodoScope,
} from "./scope.js"

describe("todo scope helpers", () => {
	it("normalizes missing and global scopes", () => {
		expect(normalizeTodoScope(undefined)).toEqual({ kind: "global" })
		expect(normalizeTodoScope(null)).toEqual({ kind: "global" })
		expect(normalizeTodoScope("global")).toEqual({ kind: "global" })
		expect(normalizeTodoScope({ kind: "global" })).toEqual({ kind: "global" })
		expect(normalizeTodoScope({ type: "global" })).toEqual({ kind: "global" })
	})

	it("identifies every historically global replay scope", () => {
		for (const scope of [undefined, null, "", "global", {}, { kind: "global" }, { type: "global" }]) {
			expect(isGlobalTodoScope(scope)).toBe(true)
		}
	})

	it.each([
		{ kind: "ferment", phaseId: "phase-1" },
		{ kind: "ferment-step", phaseId: "phase-1", stepId: "step-1" },
		"ferment:phase-1",
		"ferment-step:phase-1:step-1",
		{ kind: "unknown" },
		"other:list",
		42,
	])("does not identify legacy or malformed replay scopes as global: %j", (scope) => {
		expect(isGlobalTodoScope(scope)).toBe(false)
	})

	it.each([
		"ferment",
		"ferment:phase-1",
		"ferment-step:phase-1:step-2",
	])("rejects obsolete V1 scope key %s", (scopeKey) => {
		expect(() => parseTodoScopeKey(scopeKey)).toThrowError(/Invalid todo scope key/)
	})

	it("builds and parses the global scope key", () => {
		expect(getTodoScopeKey({ kind: "global" })).toBe("global")
		expect(parseTodoScopeKey("global")).toEqual({ kind: "global" })
	})

	it("rejects an invalid scope key", () => {
		expect(() => parseTodoScopeKey("bad:key")).toThrowError(/Invalid todo scope key/)
	})
})

describe("validateExplicitTodoScope", () => {
	it("returns empty result for omitted or empty input", () => {
		expect(validateExplicitTodoScope(undefined)).toEqual({})
		expect(validateExplicitTodoScope(null)).toEqual({})
		expect(validateExplicitTodoScope("")).toEqual({})
		expect(validateExplicitTodoScope("{}")).toEqual({})
		expect(validateExplicitTodoScope({})).toEqual({})
	})

	it("accepts the global scope", () => {
		expect(validateExplicitTodoScope("global")).toEqual({ scope: { kind: "global" } })
		expect(validateExplicitTodoScope({ kind: "global" })).toEqual({ scope: { kind: "global" } })
	})

	it("rejects an unknown string scope", () => {
		const result = validateExplicitTodoScope("phase-1")
		expect(result.scope).toBeUndefined()
		expect(result.error).toContain("Unknown todo scope 'phase-1'")
	})

	it("rejects an unknown object scope kind", () => {
		const result = validateExplicitTodoScope({ kind: "unknown" })
		expect(result.scope).toBeUndefined()
		expect(result.error).toContain("Unknown todo scope kind 'unknown'")
	})

	it("rejects the legacy phase scope for new writes", () => {
		expect(validateExplicitTodoScope({ kind: "ferment", phaseId: "phase-2" }).error).toContain('Use "global"')
	})

	it("rejects the legacy step scope for new writes", () => {
		expect(validateExplicitTodoScope({ kind: "ferment-step", phaseId: "phase-2", stepId: "step-3" }).error).toContain(
			'Use "global"',
		)
	})

	it("rejects scope missing kind entirely", () => {
		const result = validateExplicitTodoScope({ phaseId: "phase-1" })
		expect(result.scope).toBeUndefined()
		expect(result.error).toContain("missing 'kind'")
	})

	it("rejects non-string non-object input", () => {
		const result = validateExplicitTodoScope(42)
		expect(result.scope).toBeUndefined()
		expect(result.error).toContain("expected an object or string")
	})
})
