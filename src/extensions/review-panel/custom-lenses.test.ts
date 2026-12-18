import { describe, expect, it } from "vitest"
import {
	CUSTOM_REVIEW_LENS_COUNT_LIMIT,
	customReviewLensSourceLabel,
	parseCustomReviewLensConfigEntry,
	validateCustomReviewLensDefinitions,
} from "./custom-lenses.js"

function valid(id: string, source: "global" | "project" = "global") {
	return { id, name: "Lens", focus: "Focus.", source }
}

describe("custom review lens config entries", () => {
	it("uses the config key as ID, defaults its name, trims text, and records its source", () => {
		expect(
			parseCustomReviewLensConfigEntry("db-migrations", { focus: "  Check rollback safety.  " }, "project", ["spec"]),
		).toEqual({
			ok: true,
			definition: {
				id: "db-migrations",
				name: "db-migrations",
				focus: "Check rollback safety.",
				source: "project",
			},
		})
	})

	it.each([
		["", { focus: "Focus." }, "key must start"],
		["Database", { focus: "Focus." }, "key must start"],
		["db_migrations", { focus: "Focus." }, "key must start"],
		["1db", { focus: "Focus." }, "key must start"],
		["a".repeat(33), { focus: "Focus." }, "1-32 characters"],
		["spec", { focus: "Focus." }, "reserved built-in"],
		["orchestrator", { focus: "Focus." }, "reserved internal review writer ID"],
		["final", { focus: "Focus." }, "reserved internal review writer ID"],
		["follow-up-1", { focus: "Focus." }, "reserved internal review writer ID"],
		["follow-up-12", { focus: "Focus." }, "reserved internal review writer ID"],
		["lens", null, "must be an object"],
		["lens", [], "must be an object"],
		["lens", { name: "One", focus: "Focus.", extra: true }, "unknown field"],
		["lens", { name: 1, focus: "Focus." }, 'field "name" must be a string'],
		["lens", { name: null, focus: "Focus." }, 'field "name" must be a string'],
		["lens", { name: "One" }, 'field "focus" must be a string'],
		["lens", { name: " ", focus: "Focus." }, "name must contain 1-40"],
		["lens", { name: "x".repeat(41), focus: "Focus." }, "name must contain 1-40"],
		["lens", { name: "One", focus: "" }, "focus must contain 1-1000"],
		["lens", { name: "One", focus: "x".repeat(1001) }, "focus must contain 1-1000"],
		["lens", { name: "API/DB", focus: "Focus." }, 'must not contain "/" or ":"'],
		["lens", { name: "API:DB", focus: "Focus." }, 'must not contain "/" or ":"'],
		["lens", { name: "API\u202eDB", focus: "Focus." }, "Unicode format characters"],
		["lens", { name: "\u0301", focus: "Focus." }, "positive visible width"],
	])("retains a per-entry error without throwing for %s", (id, value, message) => {
		const entry = parseCustomReviewLensConfigEntry(id, value, "global", ["spec"])
		expect(entry).toMatchObject({ ok: false, id, source: "global", error: expect.stringContaining(message) })
	})

	it("sanitizes terminal controls in names and escapes format characters in validation errors", () => {
		const name = "\u001b[31mSecurity\u001b[0m \u001b]0;title\u0007Lens\u009f"
		const parsed = parseCustomReviewLensConfigEntry("security-lens", { name, focus: "Focus." }, "global", [])
		expect(parsed).toEqual({
			ok: true,
			definition: { id: "security-lens", name: "Security Lens", focus: "Focus.", source: "global" },
		})
		const invalid = parseCustomReviewLensConfigEntry("bad\u202ekey", { focus: "Focus." }, "global", [])
		expect(invalid.ok).toBe(false)
		if (invalid.ok) throw new Error("Expected an invalid key")
		expect(invalid.error).toContain("bad\\u{202e}key")
		expect(invalid.error).not.toContain("\u202e")
		const controls = parseCustomReviewLensConfigEntry(
			"lens",
			{ name, focus: "Focus.", "bad\u001b[2J": true },
			"global",
			[],
		)
		expect(controls.ok).toBe(false)
		if (!controls.ok) expect(controls.error).not.toContain("\u001b")
	})
})

describe("persisted custom review lenses", () => {
	it("round-trips config-key IDs and source tiers without deriving replacements", () => {
		expect(
			validateCustomReviewLensDefinitions(
				[valid("db-migrations"), valid("a".repeat(32)), valid("api-compat", "project")],
				["spec"],
			),
		).toEqual([valid("db-migrations"), valid("a".repeat(32)), valid("api-compat", "project")])
	})

	it.each([
		[[valid("spec")], "reserved built-in"],
		[[valid("orchestrator")], "reserved internal review writer ID"],
		[[valid("final")], "reserved internal review writer ID"],
		[[valid("follow-up-1")], "reserved internal review writer ID"],
		[[valid("not_valid")], "key must start"],
		[[{ ...valid("one"), source: "file" }], 'source must be "global" or "project"'],
		[[{ ...valid("one"), extra: true }], "unknown field"],
		[[valid("same"), valid("same")], "IDs must be unique"],
	])("rejects invalid restored state %#", (value, message) => {
		expect(() => validateCustomReviewLensDefinitions(value, ["spec"])).toThrow(message as string)
	})

	it("accepts eight selected lenses and rejects a ninth", () => {
		const definitions = Array.from({ length: CUSTOM_REVIEW_LENS_COUNT_LIMIT }, (_, index) => valid(`lens-${index}`))
		expect(validateCustomReviewLensDefinitions(definitions)).toHaveLength(8)
		expect(() => validateCustomReviewLensDefinitions([...definitions, valid("ninth")])).toThrow("at most 8")
	})

	it("labels config tiers for report headers", () => {
		expect(customReviewLensSourceLabel("global")).toBe("global config")
		expect(customReviewLensSourceLabel("project")).toBe("project config")
	})
})
