import { describe, expect, it } from "vitest"
import { isInCommandReplyScope, withCommandReplyScope } from "./command-reply-scope.js"

describe("command reply scope", () => {
	it("is visible only to the executing command in its own session", async () => {
		expect(isInCommandReplyScope("one")).toBe(false)
		await withCommandReplyScope("one", async () => {
			expect(isInCommandReplyScope("one")).toBe(true)
			expect(isInCommandReplyScope("two")).toBe(false)
			await Promise.resolve()
			expect(isInCommandReplyScope("one")).toBe(true)
		})
		expect(isInCommandReplyScope("one")).toBe(false)
	})

	it("closes work started by the command once its handler settles", async () => {
		let release: (() => void) | undefined
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		let later = false
		await withCommandReplyScope("one", async () => {
			void blocked.then(() => {
				later = isInCommandReplyScope("one")
			})
		})
		release?.()
		await blocked
		await Promise.resolve()
		expect(later).toBe(false)
	})
})
