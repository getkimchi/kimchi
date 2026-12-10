import { describe, expect, it } from "vitest"
import { PERMISSION_MODE_META } from "./constants.js"

describe("permission mode messaging", () => {
	it("recommends an isolated remote workspace for yolo mode", () => {
		expect(PERMISSION_MODE_META.yolo.description).toContain("No permission prompts")
		expect(PERMISSION_MODE_META.yolo.description).toContain("isolated remote workspace")
	})
})
