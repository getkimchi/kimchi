import { describe, expect, it } from "vitest"
import { isPrintModeEnabled, setPrintGate, shouldSuppressInteractiveTools, withPrintGate } from "./print-mode.js"

describe("print-mode gates", () => {
	it("defaults to interactive: nothing suppressed", () => {
		expect(isPrintModeEnabled()).toBe(false)
		expect(shouldSuppressInteractiveTools()).toBe(false)
	})

	it("plain print run suppresses interactive tools", () => {
		return withPrintGate({ print: true }, async () => {
			expect(isPrintModeEnabled()).toBe(true)
			expect(shouldSuppressInteractiveTools()).toBe(true)
		})
	})

	it("interactive run suppresses nothing", () => {
		return withPrintGate({ print: false }, async () => {
			expect(shouldSuppressInteractiveTools()).toBe(false)
		})
	})

	it("withPrintGate restores the previous flag even when fn throws", async () => {
		setPrintGate(false)
		await expect(
			withPrintGate({ print: true }, async () => {
				throw new Error("boom")
			}),
		).rejects.toThrow("boom")
		expect(isPrintModeEnabled()).toBe(false)
	})
})
