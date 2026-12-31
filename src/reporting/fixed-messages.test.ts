import { afterEach, describe, expect, it } from "vitest"
import { isFixedErrorMessage, setFixedErrorMessagesForTests } from "./fixed-messages.js"

afterEach(() => {
	setFixedErrorMessagesForTests(undefined)
})

describe("isFixedErrorMessage", () => {
	it("accepts nothing without a fixed-message list", () => {
		setFixedErrorMessagesForTests(undefined)
		expect(isFixedErrorMessage("Callback server returned no code")).toBe(false)
		expect(isFixedErrorMessage("")).toBe(false)
	})

	it("accepts only exact string members of the list", () => {
		const message = "Callback server returned no code"
		setFixedErrorMessagesForTests([message])
		expect(isFixedErrorMessage(message)).toBe(true)
		for (const value of [`${message} `, `${message} again`, message.slice(0, -1), message.toUpperCase(), 42, null]) {
			expect(isFixedErrorMessage(value)).toBe(false)
		}
	})
})
