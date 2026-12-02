import { describe, expect, it } from "vitest"
import { fetchErrorLine } from "./fetch-error.js"

describe("fetchErrorLine", () => {
	it.each([
		{
			text: "Error: Blocked: 127.0.0.1 (loopback).\nhint",
			expected: "Blocked: 127.0.0.1 (loopback).",
		},
		{ text: "URL: x\n\nError: y", expected: undefined },
		{ text: "", expected: undefined },
		{ text: "Error: ", expected: "" },
	])("extracts only a leading error line from $text", ({ text, expected }) => {
		expect(fetchErrorLine(text)).toBe(expected)
	})
})
