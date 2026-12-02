import { stripVTControlCharacters } from "node:util"
import { expect, it } from "vitest"
import { factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { checkLines, confirmation } from "./views.js"

it("shows the reviewed stage once and keeps wrapped check links indented", () => {
	const [run] = factoryRuns()
	const uri = "https://example.test/quality/1234567890123456789"
	const detail = {
		...run,
		pending_approval: {
			id: "review",
			stage: run.stage,
			head_sha: "abcdf012345678",
			checks: { complete: true, items: [{ name: "types", state: "passed", uri }] },
		},
	}
	const [name, ...link] = checkLines(testTheme, detail, 23).map(stripVTControlCharacters)
	expect(name).toBe("types · passed")
	expect(link.length).toBeGreaterThan(1)
	expect(link.every((l) => l.startsWith("  "))).toBe(true)
	expect(link.map((l) => l.trim()).join("")).toBe(uri)
	const result = confirmation(testTheme, detail, "approve", "", undefined, 70, 40, (lines) => ({ lines, atEnd: true }))
	expect(result.visible).toBe(true)
	const screen = result.lines.map(stripVTControlCharacters)
	expect(screen.filter((l) => l.includes(detail.stage))).toHaveLength(1)
	expect(screen).toContain("Commit  abcdf012   ·   1 passed")
})
