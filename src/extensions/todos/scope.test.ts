import { describe, expect, it } from "vitest"
import {
	getTodoReplayScopeIdentity,
	getTodoScopeKey,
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

	it("normalizes legacy V1 phase scope keys to global on replay", () => {
		expect(parseTodoScopeKey("ferment:phase-1")).toEqual({ kind: "global" })
		expect(parseTodoScopeKey("ferment:phase%2Fone")).toEqual({ kind: "global" })
		expect(normalizeTodoScope({ kind: "ferment", phaseId: "phase-1" })).toEqual({ kind: "global" })
	})

	it("normalizes legacy V1 step scope keys to global on replay", () => {
		expect(parseTodoScopeKey("ferment-step:phase-1:step-2")).toEqual({ kind: "global" })
		expect(normalizeTodoScope({ kind: "ferment-step", phaseId: "phase-1", stepId: "step-2" })).toEqual({
			kind: "global",
		})
	})

	it("canonicalizes legacy scope forms without admitting them as new scopes", () => {
		const objectIdentity = getTodoReplayScopeIdentity({ kind: "ferment-step", phaseId: "phase%one", stepId: "step-1" })
		expect(objectIdentity).toBe(getTodoReplayScopeIdentity("ferment-step:phase%25one:step-1"))
		expect(getTodoReplayScopeIdentity({ kind: "ferment", phaseId: "phase-1" })).toBe(
			getTodoReplayScopeIdentity("ferment:phase-1"),
		)
		expect(getTodoReplayScopeIdentity({ kind: "unknown" })).toBeUndefined()
		expect(getTodoReplayScopeIdentity("other:list")).toBeUndefined()
		expect(getTodoReplayScopeIdentity("ferment-step:phase-1:step-1:extra")).toBeUndefined()
		expect(getTodoReplayScopeIdentity("ferment:%zz")).toBeUndefined()
	})

	it.each([
		{ kind: "ferment" },
		{ kind: "ferment", phaseId: "" },
		{ kind: "ferment", phaseId: 1 },
		{ kind: "ferment-step", phaseId: "phase-1" },
		{ kind: "ferment-step", phaseId: "phase-1", stepId: null },
		"ferment",
		"ferment-step",
		"ferment:%20",
		"ferment-step:p:%20",
	])("rejects malformed legacy scope fields: %j", (scope) => {
		expect(getTodoReplayScopeIdentity(scope)).toBeUndefined()
	})

	it("ignores irrelevant phase fields instead of creating a step identity", () => {
		const phase = { kind: "ferment", phaseId: "phase-1" }
		expect(getTodoReplayScopeIdentity({ ...phase, stepId: "irrelevant" })).toBe(getTodoReplayScopeIdentity(phase))
		expect(getTodoReplayScopeIdentity({ ...phase, stepId: "" })).toBe(getTodoReplayScopeIdentity(phase))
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
