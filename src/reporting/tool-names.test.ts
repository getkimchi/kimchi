import { describe, expect, it } from "vitest"
import { isOwnToolName, OWN_TOOL_NAMES } from "./tool-names.js"

describe("own tool names", () => {
	it("contains exactly the 54 declared tools", () => {
		expect(OWN_TOOL_NAMES.size).toBe(54)
		expect(isOwnToolName("bash")).toBe(true)
		expect(isOwnToolName("Agent")).toBe(true)
	})

	it("accepts exact membership only", () => {
		for (const value of ["Bash", "bash ", "mcp__docs__search", "create_issue", "", 42]) {
			expect(isOwnToolName(value)).toBe(false)
		}
	})
})
