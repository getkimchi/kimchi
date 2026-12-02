import { afterEach, describe, expect, it, vi } from "vitest"
import { STATUS_KEY, type TeleportContext } from "../types.js"
import { info, readyFailureMessage, refuse, TeleportRefusal, warn } from "./errors.js"

function makeCtx(hasUI: boolean) {
	const ui = { notify: vi.fn(), setStatus: vi.fn() }
	// The report helpers read only these two fields.
	const ctx: Pick<TeleportContext, "hasUI" | "ui"> = { hasUI, ui: ui as unknown as TeleportContext["ui"] }
	return { ctx: ctx as TeleportContext, ui }
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("teleport reports with a UI", () => {
	it("refuse clears the status, notifies an error and throws", () => {
		const { ctx, ui } = makeCtx(true)
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

		expect(() => refuse(ctx, "no")).toThrow(TeleportRefusal)
		expect(ui.setStatus).toHaveBeenCalledWith(STATUS_KEY, undefined)
		expect(ui.notify).toHaveBeenCalledWith("no", "error")
		expect(consoleError).not.toHaveBeenCalled()
	})

	it("warn and info notify with their level", () => {
		const { ctx, ui } = makeCtx(true)

		warn(ctx, "careful")
		info(ctx, "fyi")

		expect(ui.notify).toHaveBeenNthCalledWith(1, "careful", "warning")
		expect(ui.notify).toHaveBeenNthCalledWith(2, "fyi", "info")
	})
})

// print and json modes have no UI: ui.notify reaches no one, so reports go to the console.
describe("teleport reports without a UI", () => {
	it("refuse prints the error to stderr and still throws", () => {
		const { ctx, ui } = makeCtx(false)
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})

		expect(() => refuse(ctx, "/terminal needs the interactive terminal.")).toThrow(TeleportRefusal)
		expect(consoleError).toHaveBeenCalledWith("/terminal needs the interactive terminal.")
		expect(ui.notify).not.toHaveBeenCalled()
	})

	it("warn prints to stderr as a warning", () => {
		const { ctx, ui } = makeCtx(false)
		const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})

		warn(ctx, "careful")

		expect(consoleWarn).toHaveBeenCalledWith("careful")
		expect(ui.notify).not.toHaveBeenCalled()
	})

	it("info prints with console.log, which non-interactive modes send to stderr", () => {
		const { ctx, ui } = makeCtx(false)
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {})

		info(ctx, "fyi")

		expect(consoleLog).toHaveBeenCalledWith("fyi")
		expect(ui.notify).not.toHaveBeenCalled()
	})
})

describe("readyFailureMessage", () => {
	it("names the readiness error", () => {
		expect(readyFailureMessage(new Error("timed out"))).toBe("Sandbox never became ready: timed out")
	})

	it("names a non-Error value", () => {
		expect(readyFailureMessage("HTTP 503")).toBe("Sandbox never became ready: HTTP 503")
	})
})
