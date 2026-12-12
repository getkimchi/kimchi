import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { deriveFermentV2Name, normalizeFermentTitle } from "./name.js"

describe("normalizeFermentTitle", () => {
	it("normalizes whitespace and matching outer quotes", () => {
		expect(normalizeFermentTitle('  "Build   OAuth Login"  ')).toBe("Build OAuth Login")
		expect(normalizeFermentTitle("  `Build   OAuth Login`  ")).toBe("Build OAuth Login")
		expect(normalizeFermentTitle("  'Build   OAuth Login'  ")).toBe("Build OAuth Login")
	})

	it("returns undefined for empty values", () => {
		expect(normalizeFermentTitle(undefined)).toBeUndefined()
		expect(normalizeFermentTitle("   ")).toBeUndefined()
		expect(normalizeFermentTitle('""')).toBeUndefined()
	})

	it("truncates long titles at a word boundary within 60 characters", () => {
		const title = normalizeFermentTitle(
			"Build a complete OAuth login and account linking migration with rollout safeguards",
		)

		expect(title).toBe("Build a complete OAuth login and account linking migration")
		expect(title?.length).toBeLessThanOrEqual(60)
	})
})

describe("deriveFermentV2Name", () => {
	it("uses a normalized preferred name", () => {
		expect(deriveFermentV2Name("ignored", '  "Build   OAuth Login"  ')).toBe("Build OAuth Login")
	})

	it("limits the display name to six words", () => {
		expect(deriveFermentV2Name("ignored", "one two three four five six seven")).toBe("one two three four five six")
	})

	it("keeps the display name within 36 visible columns", () => {
		const name = deriveFermentV2Name("ignored", "Build a complete OAuth login and account linking migration")
		expect(visibleWidth(name)).toBeLessThanOrEqual(36)
	})

	it("falls back to the objective and then Untitled run", () => {
		expect(deriveFermentV2Name("# Build OAuth Login", "  ")).toBe("Build OAuth Login")
		expect(deriveFermentV2Name("  ", '""')).toBe("Untitled run")
	})
})
