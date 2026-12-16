import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { EntryTrigger, EntryTriggerEvent } from "./entry-trigger-registry.js"
import { clear, dispatch, has, register, size } from "./entry-trigger-registry.js"

const planEvent: EntryTriggerEvent = { kind: "cli-flag", name: "plan", present: true }
const adhocTrigger =
	(reason: string): EntryTrigger =>
	() => ({ kind: "enter-mode", mode: "adhoc", reason })

describe("entry-trigger-registry", () => {
	beforeEach(() => clear())
	afterEach(() => clear())

	it("returns the first non-noop trigger in registration order", () => {
		register("noop", () => ({ kind: "noop" }))
		register("first", adhocTrigger("first"))
		register("second", adhocTrigger("second"))
		expect(dispatch(planEvent)).toEqual({ kind: "enter-mode", mode: "adhoc", reason: "first" })
	})

	it("returns noop when no trigger accepts the event", () => {
		register("noop", () => ({ kind: "noop" }))
		expect(dispatch(planEvent)).toEqual({ kind: "noop" })
	})

	it("returns noop when the registry is empty", () => {
		expect(dispatch(planEvent)).toEqual({ kind: "noop" })
	})

	it("short-circuits on reject", () => {
		register("reject", () => ({ kind: "reject", reason: "not allowed" }))
		register("later", adhocTrigger("later"))
		expect(dispatch(planEvent)).toEqual({ kind: "reject", reason: "not allowed" })
	})

	it("replaces an existing key without growing the registry", () => {
		register("same", adhocTrigger("first"))
		register("same", adhocTrigger("second"))
		expect(size()).toBe(1)
		expect(dispatch(planEvent)).toEqual({ kind: "enter-mode", mode: "adhoc", reason: "second" })
	})

	it("tracks registered keys and clears them for tests", () => {
		register("key", adhocTrigger("accepted"))
		expect(has("key")).toBe(true)
		expect(size()).toBe(1)
		clear()
		expect(has("key")).toBe(false)
		expect(size()).toBe(0)
	})

	it("passes CLI presence and values separately", () => {
		const event: EntryTriggerEvent = { kind: "cli-flag", name: "mode", present: true, value: "plan" }
		const listener = () => {
			let received: EntryTriggerEvent | undefined
			register("listener", (value) => {
				received = value
				return { kind: "noop" }
			})
			return () => received
		}
		const received = listener()
		dispatch(event)
		expect(received()).toEqual(event)
	})

	it("routes a Shift+Tab key event", () => {
		register("key", () => ({ kind: "switch-mode", mode: "adhoc", reason: "Shift+Tab" }))
		expect(dispatch({ kind: "key-press", key: "shift+tab" })).toEqual({
			kind: "switch-mode",
			mode: "adhoc",
			reason: "Shift+Tab",
		})
	})

	it("routes a questionnaire tool event", () => {
		const event: EntryTriggerEvent = { kind: "tool-call", toolName: "questionnaire", mode: "idle" }
		register("questionnaire", adhocTrigger("questionnaire"))
		expect(dispatch(event)).toEqual({ kind: "enter-mode", mode: "adhoc", reason: "questionnaire" })
	})

	it("rejects an empty key", () => {
		expect(() => register("", adhocTrigger("invalid"))).toThrow(/key must be a non-empty string/)
	})

	it("rejects a non-function trigger", () => {
		// biome-ignore lint/suspicious/noExplicitAny: exercise runtime validation
		expect(() => register("bad", "not a function" as any)).toThrow(/trigger.*must be a function/)
	})
})
