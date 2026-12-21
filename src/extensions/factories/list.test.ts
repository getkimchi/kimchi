import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { expect, it } from "vitest"
import { coordinationFactoryRuns, factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { runTable } from "./list.js"

it("keeps the change time and the full status readable at 80 columns", () => {
	const rows = factoryRuns()
	const table = runTable(testTheme, rows, 0, 74)
	expect(table.join("\n")).toContain(`${testTheme.fg("dim", "●")} queued`)
	const [head, ...lines] = table.map(stripVTControlCharacters)
	expect(head).toMatch(/Issue +Flow +Stage +Status +Updated/)
	expect(lines[0]).toMatch(/› TASK-7.*needs approval +3m ago/)
	expect(lines.some((l) => l.includes("needs human"))).toBe(true)
	expect(lines.every((l) => visibleWidth(l) <= 74)).toBe(true)
	const unknown = runTable(testTheme, [{ ...rows[0], update_time: undefined }], 0, 74)
	expect(stripVTControlCharacters(unknown[1])).toMatch(/—$/)
})

it("shows coordinator and child repository indicators cleanly at 80 columns", () => {
	const rows = coordinationFactoryRuns()
	const table = runTable(testTheme, rows, 1, 74)
	const lines = table.map(stripVTControlCharacters)
	expect(lines[1]).toContain("ENG-42")
	expect(lines[2]).toContain("› ↳ ENG-42")
	expect(lines[2]).toContain("ship · api")
	expect(lines[2]).toContain("needs answer")
	expect(lines.every((l) => visibleWidth(l) <= 74)).toBe(true)
})
