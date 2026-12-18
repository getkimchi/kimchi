import { describe, expect, it } from "vitest"
import { cleanRemoteText } from "./remote-text.js"

describe("cleanRemoteText", () => {
	it("removes escape codes, control characters and invisible format characters", () => {
		expect(cleanRemoteText("\x1b[31mred\x1b[0m\nnext‮")).toBe("red next")
	})

	it("removes a terminal title sequence", () => {
		expect(cleanRemoteText("a\x1b]0;evil\x07b")).toBe("ab")
	})

	it("keeps ordinary text", () => {
		expect(cleanRemoteText("  Žluťoučký  kůň 🐴 ")).toBe("Žluťoučký kůň 🐴")
	})
})
