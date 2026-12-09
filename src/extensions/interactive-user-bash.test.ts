import { InteractiveMode } from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import {
	applyInteractiveUserBashPatch,
	isUserBashRunning,
	registerInteractiveUserBash,
} from "./interactive-user-bash.js"

function fakeMode(running: boolean) {
	const session = { sessionManager: {}, isBashRunning: running }
	return { session }
}

describe("isUserBashRunning", () => {
	it("is false for a session manager that was never registered", () => {
		expect(isUserBashRunning({})).toBe(false)
	})

	it("reads the live state of the registered session", () => {
		const mode = fakeMode(false)
		registerInteractiveUserBash(mode)
		expect(isUserBashRunning(mode.session.sessionManager)).toBe(false)
		mode.session.isBashRunning = true
		expect(isUserBashRunning(mode.session.sessionManager)).toBe(true)
	})

	it("keeps each session manager bound to its own session", () => {
		const first = fakeMode(true)
		const second = fakeMode(false)
		registerInteractiveUserBash(first)
		registerInteractiveUserBash(second)
		expect(isUserBashRunning(first.session.sessionManager)).toBe(true)
		expect(isUserBashRunning(second.session.sessionManager)).toBe(false)
	})
})

describe("applyInteractiveUserBashPatch", () => {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype adapter
	const prototype = InteractiveMode.prototype as any

	// An upstream rename would leave the patch without effect, with no error.
	it("finds the upstream method it wraps", () => {
		expect(typeof prototype.bindCurrentSessionExtensions).toBe("function")
	})

	it("registers the session after upstream binds the session extensions, once", async () => {
		const upstream = prototype.bindCurrentSessionExtensions
		const original = vi.fn(async () => "bound")
		prototype.bindCurrentSessionExtensions = original
		try {
			applyInteractiveUserBashPatch()
			applyInteractiveUserBashPatch()

			const mode = fakeMode(true)
			await expect(prototype.bindCurrentSessionExtensions.call(mode)).resolves.toBe("bound")
			expect(original).toHaveBeenCalledTimes(1)
			expect(isUserBashRunning(mode.session.sessionManager)).toBe(true)
		} finally {
			prototype.bindCurrentSessionExtensions = upstream
			prototype.__kimchiUserBashPatched = undefined
		}
	})

	it("warns and patches nothing when the upstream method is missing", () => {
		const upstream = prototype.bindCurrentSessionExtensions
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		prototype.bindCurrentSessionExtensions = undefined
		try {
			applyInteractiveUserBashPatch()
			expect(prototype.bindCurrentSessionExtensions).toBeUndefined()
			expect(String(warn.mock.calls[0])).toContain("bindCurrentSessionExtensions not found")
		} finally {
			prototype.bindCurrentSessionExtensions = upstream
			prototype.__kimchiUserBashPatched = undefined
			warn.mockRestore()
		}
	})
})
