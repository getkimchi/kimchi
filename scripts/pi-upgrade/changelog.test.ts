import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { classifyChangelog, entriesToDecide, parseChangelog } from "./changelog.ts"

const CHANGELOG = `# Changelog

## [1.6.0] - 2026-11-20

### Breaking Changes

- \`render()\` now returns \`readonly string[]\`
  and is cached.

### Added

- Added a model.

### Fixed

- Fixed a provider timeout.

## [1.4.0] - 2026-10-21

### Fixed

- Fixed concurrent extension \`select\` dialogs: closing one shows the previous one again.

## [1.3.0] - 2026-10-15

### Breaking Changes

- Already reviewed.
`

describe("changelog gate", () => {
	const entries = parseChangelog(CHANGELOG)

	it("joins wrapped entries and gives each a version-bound id", () => {
		expect(entries[0]).toMatchObject({
			version: "1.6.0",
			section: "Breaking Changes",
			text: "`render()` now returns `readonly string[]` and is cached.",
		})
		expect(entries[0].id).toMatch(/^1\.6\.0:[0-9a-f]{8}$/)
		expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length)
	})

	it("asks for breaking changes and extension-facing fixes between the two versions only", () => {
		expect(entriesToDecide(entries, "1.3.0", "1.6.0").map((e) => `${e.version} ${e.section}`)).toEqual([
			"1.6.0 Breaking Changes",
			"1.4.0 Fixed",
		])
		expect(entriesToDecide(entries, "1.4.0", "1.6.0").map((e) => e.version)).toEqual(["1.6.0"])
	})

	it("accepts a reasoned no-impact and an affects entry with an existing test", () => {
		const repo = mkdtempSync(join(tmpdir(), "pi-changelog-"))
		writeFileSync(join(repo, "dialogs.test.ts"), "")
		const [render, dialogs] = entriesToDecide(entries, "1.3.0", "1.6.0")
		const out = classifyChangelog(
			[render, dialogs],
			{
				[render.id]: { decision: "no-impact", reason: "r" },
				[dialogs.id]: { decision: "affects", reason: "r", provenBy: "dialogs.test.ts" },
			},
			repo,
		)
		expect(out.map((e) => e.problem)).toEqual([undefined, undefined])
	})
})

describe("changelog gate problems", () => {
	const [render, dialogs] = entriesToDecide(parseChangelog(CHANGELOG), "1.3.0", "1.6.0")

	it("reports undecided entries, missing reasons and missing tests", () => {
		const problems = (policy: Parameters<typeof classifyChangelog>[1]) =>
			classifyChangelog([render, dialogs], policy, tmpdir()).map((e) => e.problem)
		expect(problems({})).toEqual(["no decision in changelog-policy.json", "no decision in changelog-policy.json"])
		expect(
			problems({
				[render.id]: { decision: "no-impact", reason: " " },
				[dialogs.id]: { decision: "affects", reason: "r" },
			}),
		).toEqual(["decision without a reason", "affects kimchi but names no provenBy test"])
		expect(
			problems({
				[render.id]: { decision: "no-impact", reason: "r" },
				[dialogs.id]: { decision: "affects", reason: "r", provenBy: "missing-x.test.ts" },
			})[1],
		).toBe("provenBy missing-x.test.ts does not exist")
	})

	it("refuses a changelog that does not cover the target version", () => {
		expect(() => entriesToDecide(parseChangelog(CHANGELOG), "1.3.0", "1.7.0")).toThrow("no 1.7.0 section")
	})
})
