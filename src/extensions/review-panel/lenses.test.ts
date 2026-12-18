import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { customReviewLensFixture } from "../__mocks__/review-lenses.js"
import type { CustomReviewLensConfigEntry, CustomReviewLensDefinition } from "./custom-lenses.js"
import {
	DEFAULT_REVIEW_PANEL,
	parseReviewFindingIdentity,
	REVIEW_LENSES,
	resolveReviewPanel,
	reviewLensDisplayName,
	withConfiguredReviewLenses,
} from "./lenses.js"

const database = customReviewLensFixture("db-migrations", "Database Migrations", "Review migration safety.")
const api = customReviewLensFixture("api-compat", "API Compatibility", "Review existing callers.", "project")
const customLenses = [database, api]

function configured(...definitions: CustomReviewLensDefinition[]) {
	return {
		lenses: Object.fromEntries(
			definitions.map((definition) => [definition.id, { ok: true, definition } satisfies CustomReviewLensConfigEntry]),
		),
		errors: [],
	}
}

describe("custom review panel selection", () => {
	it("keeps the default panel unchanged even when custom lenses are configured", () => {
		const selected = resolveReviewPanel({ customLenses: [], availableCustomLenses: customLenses })
		expect(selected.lenses.map((lens) => lens.id)).toEqual([...DEFAULT_REVIEW_PANEL])
	})

	it("runs custom lenses only when explicitly named", () => {
		const selected = resolveReviewPanel({ lenses: ["db-migrations"], customLenses })
		expect(selected.lenses).toEqual([expect.objectContaining({ id: "db-migrations", source: "global" })])
		expect(selected.customLenses).toEqual(customLenses)
	})

	it("mixes built-in and custom IDs with registry order followed by --lens custom order", () => {
		const selected = resolveReviewPanel({
			lenses: ["api-compat", "security", "db-migrations", "spec", "api-compat"],
			customLenses,
		})
		expect(selected.lenses.map((lens) => lens.id)).toEqual(["spec", "security", "api-compat", "db-migrations"])
		expect(selected.lenses.map((lens) => lens.source)).toEqual([undefined, undefined, "project", "global"])
	})

	it("runs only built-ins for --all", () => {
		const selected = resolveReviewPanel({ all: true, customLenses: [], availableCustomLenses: customLenses })
		expect(selected.lenses.map((lens) => lens.id)).toEqual(REVIEW_LENSES.map((lens) => lens.id))
	})

	it("rejects an unknown ID with sanitized built-in and configured custom options", () => {
		expect(() => resolveReviewPanel({ lenses: ["missing"], customLenses })).toThrow(
			'Unknown review lens "missing". Available lenses: spec, standards, operational, adversarial, security, db-migrations, api-compat. Use --all to run every built-in lens.',
		)
	})

	it("escapes Unicode format characters in unknown IDs", () => {
		let message = ""
		try {
			resolveReviewPanel({ lenses: ["missing\u202eid"] })
		} catch (error) {
			message = error instanceof Error ? error.message : String(error)
		}
		expect(message).toContain("missing\\u{202e}id")
		expect(message).not.toContain("\u202e")
	})

	it("rejects more than eight selected custom lenses", () => {
		const definitions = Array.from({ length: 9 }, (_, index) =>
			customReviewLensFixture(`lens-${index}`, `Lens ${index}`, "Focus."),
		)
		expect(() => resolveReviewPanel({ lenses: definitions.map((lens) => lens.id), customLenses: definitions })).toThrow(
			"--lens accepts at most 8 custom lenses per run.",
		)
	})

	it("hydrates named config entries and retains all valid options for errors", () => {
		const hydrated = withConfiguredReviewLenses({ lenses: ["db-migrations"], all: false }, configured(...customLenses))
		expect(hydrated.customLenses).toEqual([database])
		expect(hydrated.availableCustomLenses).toEqual(customLenses)
		expect(resolveReviewPanel(hydrated).lenses.map((lens) => lens.id)).toEqual(["db-migrations"])
	})

	it.each(["constructor", "__proto__", "toString"])("treats inherited object key %s as an unknown lens", (id) => {
		const hydrated = withConfiguredReviewLenses({ lenses: [id], all: false }, configured(...customLenses))
		expect(hydrated.customLenses).toEqual([])
		expect(() => resolveReviewPanel(hydrated)).toThrow(`Unknown review lens "${id}"`)
	})

	it("fails selection of an invalid config entry with its problem and tier", () => {
		expect(() =>
			withConfiguredReviewLenses(
				{ lenses: ["broken"], all: false },
				{
					lenses: {
						broken: { ok: false, id: "broken", source: "project", error: 'review.lenses["broken"] focus is required.' },
					},
					errors: [],
				},
			),
		).toThrow('review.lenses["broken"] focus is required. Source: project config.')
	})
})

describe("review lens display names", () => {
	it("disambiguates a custom label that collides with a built-in ID", () => {
		const custom = customReviewLensFixture("api-spec", "spec", "Review the specification.")
		const selected = resolveReviewPanel({ lenses: ["spec", custom.id], customLenses: [custom] })
		const [builtIn, customLens] = selected.lenses
		if (!builtIn || !customLens) throw new Error("Expected a built-in and custom lens")
		expect(reviewLensDisplayName(builtIn, selected.lenses)).toBe("spec")
		expect(reviewLensDisplayName(customLens, selected.lenses)).toBe("spec (api-spec)")
	})

	it("keeps labels unique when a disambiguating suffix collides with another custom name", () => {
		const first = customReviewLensFixture("first", "spec", "First focus.")
		const second = customReviewLensFixture("second", "spec (first)", "Second focus.")
		const selected = resolveReviewPanel({ lenses: ["spec", first.id, second.id], customLenses: [first, second] })
		expect(selected.lenses.map((lens) => reviewLensDisplayName(lens, selected.lenses))).toEqual([
			"spec",
			"spec (first)",
			"spec (first) (second)",
		])
	})

	it("disambiguates custom labels after display normalization", () => {
		const first = customReviewLensFixture("first", "Shared\nName", "First focus.")
		const second = customReviewLensFixture("second", "Shared\tName", "Second focus.")
		const selected = resolveReviewPanel({ lenses: [first.id, second.id], customLenses: [first, second] })
		expect(selected.lenses.map((lens) => reviewLensDisplayName(lens, selected.lenses))).toEqual(["first", "second"])
	})

	it("keeps custom definition types owned by their defining module", () => {
		const source = readFileSync(new URL("./lenses.ts", import.meta.url), "utf8")
		expect(source).not.toMatch(/export\s+type\s*\{[^}]*\bCustomReviewLens(?:Definition|Id)\b/s)
	})
})

describe("review finding identity", () => {
	it("splits on the final sequence suffix when a config-key ID ends in a number", () => {
		expect(parseReviewFindingIdentity("db-migrations-v2-3")).toEqual({ lens: "db-migrations-v2", seq: 3 })
	})

	it("retains built-in identity parsing and rejects malformed identities", () => {
		expect(parseReviewFindingIdentity("spec-12")).toEqual({ lens: "spec", seq: 12 })
		expect(parseReviewFindingIdentity("spec-0")).toBeUndefined()
		expect(parseReviewFindingIdentity("db-migrations-1")).toEqual({ lens: "db-migrations", seq: 1 })
		expect(parseReviewFindingIdentity("not an identity")).toBeUndefined()
	})
})
