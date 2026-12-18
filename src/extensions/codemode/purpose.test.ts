import { describe, expect, it } from "vitest"
import { codemodePurpose } from "./purpose.js"

describe("codemodePurpose", () => {
	it("reads and normalizes a first-line purpose", () => {
		expect(codemodePurpose({ code: "// @description:  Filter   files   by name \nreturn 'ok';" })).toBe(
			"Filter files by name",
		)
	})

	it("reads purpose immediately after @options", () => {
		expect(
			codemodePurpose({ code: '// @options: {"max_output_tokens": 40}\n// @description: Filter files\nreturn "ok";' }),
		).toBe("Filter files")
	})

	it("accepts exactly 120 characters", () => {
		expect(codemodePurpose({ code: `// @description: ${"x".repeat(120)}` })).toHaveLength(120)
	})

	it("cuts a longer purpose to 120 characters with an ellipsis instead of dropping it", () => {
		expect(codemodePurpose({ code: `// @description: ${"x".repeat(121)}` })).toBe(`${"x".repeat(119)}…`)
	})

	it("measures the limit in code points, not UTF-16 units", () => {
		const emoji = "😀".repeat(61)
		expect(codemodePurpose({ code: `// @description: ${emoji}` })).toBe(emoji)
	})

	it("handles a CRLF @options line", () => {
		expect(codemodePurpose({ code: "// @options: {}\r\n// @description: Filter files\r\nreturn 1" })).toBe(
			"Filter files",
		)
	})

	// JavaScript ends a line comment at any of these, so the code after one is
	// executable source and must never become part of the title.
	it.each([
		["CRLF", "\r\n"],
		["CR", "\r"],
		["LINE SEPARATOR", "\u2028"],
		["PARAGRAPH SEPARATOR", "\u2029"],
	])("ends the purpose at a %s line terminator", (_name, terminator) => {
		expect(codemodePurpose({ code: `// @description: Filter${terminator}return 42` })).toBe("Filter")
		expect(codemodePurpose({ code: `// @options: {}${terminator}// @description: Filter${terminator}return 42` })).toBe(
			"Filter",
		)
	})
})

describe("codemodePurpose terminal control sanitization", () => {
	const TITLE = "\x1b]0;codemode-title\x07" // OSC 0 with BEL
	const CLIPBOARD = "\x1b]52;c;Y29kZW1vZGU=\x1b\\" // OSC 52 with ST
	const SGR = "\x1b[48;2;4;5;6m" // CSI SGR

	it("strips an OSC 0 title sequence from the purpose, keeping surrounding text", () => {
		expect(codemodePurpose({ code: `// @description: before${TITLE}after` })).toBe("beforeafter")
	})

	it("returns undefined when only a title sequence remains after sanitization", () => {
		expect(codemodePurpose({ code: `// @description: ${TITLE}` })).toBeUndefined()
	})

	it("strips a CSI SGR sequence from the purpose", () => {
		expect(codemodePurpose({ code: `// @description: before${SGR}after` })).toBe("beforeafter")
	})

	it("returns undefined when only CSI remains after sanitization", () => {
		expect(codemodePurpose({ code: `// @description: ${SGR}` })).toBeUndefined()
	})

	it("strips an OSC 52 clipboard sequence from the purpose", () => {
		expect(codemodePurpose({ code: `// @description: before${CLIPBOARD}after` })).toBe("beforeafter")
	})

	it("strips a C1 CSI sequence from the purpose", () => {
		// C1 CSI introduction: 0x9B followed by final byte
		expect(codemodePurpose({ code: `// @description: before\x9b31mafter` })).toBe("beforeafter")
	})

	it("strips an unterminated CSI sequence, consuming the entire tail", () => {
		expect(codemodePurpose({ code: `// @description: before\x1b[48;2;4;5;6` })).toBe("before")
	})

	it("strips an unterminated OSC sequence, consuming the entire tail", () => {
		expect(codemodePurpose({ code: `// @description: before\x1b]0;no-terminator` })).toBe("before")
	})

	it("truncates to 120 code points after sanitization, not before", () => {
		const raw = `${TITLE}${"+".repeat(121)}`
		const result = codemodePurpose({ code: `// @description: ${raw}` })
		expect(result).toHaveLength(120)
		expect(result?.endsWith("…")).toBe(true)
		expect(result?.startsWith("+")).toBe(true)
	})
})

describe("codemodePurpose invalid metadata", () => {
	it.each([
		"// @description: Filter files\n// @options: {}",
		"// @description: Filter files\u2028// @options: {}",
		"const x = 1;\n// @description: Late purpose",
		"// @description:    \nreturn 1",
	])("returns the fallback for invalid purpose metadata: %j", (code) => {
		expect(codemodePurpose({ code })).toBeUndefined()
	})
})
