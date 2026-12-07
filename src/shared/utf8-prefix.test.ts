import { describe, expect, it } from "vitest"
import { utf8Prefix } from "./utf8-prefix.js"

describe("utf8Prefix", () => {
	it("clips without splitting a UTF-8 code point", () => {
		expect(utf8Prefix("a🙂b", 4)).toBe("a")
		expect(utf8Prefix("a🙂b", 5)).toBe("a🙂")
		expect(utf8Prefix("a🙂b", 6)).toBe("a🙂b")
	})

	it("handles zero and negative limits", () => {
		expect(utf8Prefix("🙂", 0)).toBe("")
		expect(utf8Prefix("🙂", -1)).toBe("")
	})
})
