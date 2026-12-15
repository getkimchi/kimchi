import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { PromptBlock } from "./prompt-supplement-registry.js"
import { clear, compose, has, register, size } from "./prompt-supplement-registry.js"

const block = (id: string): PromptBlock => ({ id, render: () => `content: ${id}` })

describe("prompt-supplement-registry", () => {
	beforeEach(() => clear())
	afterEach(() => clear())

	it("returns the registered adhoc block", () => {
		const value = block("plan")
		register("plan", value, { modes: ["adhoc"] })
		expect(compose("adhoc")).toEqual([value])
	})

	it("registers blocks for adhoc by default", () => {
		const value = block("default")
		register("default", value)
		expect(compose("adhoc")).toEqual([value])
	})

	it("replaces a duplicate key", () => {
		register("same", block("first"))
		register("same", block("second"))
		expect(compose("adhoc").map((value) => value.id)).toEqual(["second"])
	})

	it("preserves registration order across keys", () => {
		register("one", block("one"))
		register("two", block("two"))
		register("three", block("three"))
		expect(compose("adhoc").map((value) => value.id)).toEqual(["one", "two", "three"])
	})

	it("returns a snapshot unaffected by later mutations", () => {
		const snapshot = compose("adhoc")
		register("later", block("later"))
		expect(snapshot).toEqual([])
	})

	it("tracks keys and clears the registry", () => {
		register("key", block("key"))
		expect(has("key")).toBe(true)
		expect(size()).toBe(1)
		clear()
		expect(has("key")).toBe(false)
		expect(size()).toBe(0)
	})

	it("invokes render and suppress on composed blocks", () => {
		register("block", {
			id: "block",
			render: (ctx) => `mode: ${ctx.mode}`,
			suppress: () => new Set(["orchestration"]),
		})
		const composed = compose("adhoc")[0]
		expect(composed.render({ mode: "single" })).toBe("mode: single")
		expect(composed.suppress?.({ mode: "single" })?.has("orchestration")).toBe(true)
	})

	it("rejects an invalid registration mode", () => {
		// biome-ignore lint/suspicious/noExplicitAny: exercise runtime validation
		expect(() => register("bad", block("bad"), { modes: ["ferment" as any] })).toThrow(/invalid mode/)
	})

	it("rejects an invalid compose mode", () => {
		// biome-ignore lint/suspicious/noExplicitAny: exercise runtime validation
		expect(() => compose("ferment" as any)).toThrow(/invalid mode/)
	})
})
