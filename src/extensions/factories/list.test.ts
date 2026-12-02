import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { expect, it } from "vitest"
import { factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { runTable } from "./list.js"

it("keeps the change time and the full status readable at 80 columns", () => {
	const rows = factoryRuns()
	const table = runTable(testTheme, rows, 0, 74)
	expect(table.join("\n")).toContain(`${testTheme.fg("dim", "●")} queued`)
	const [head, ...lines] = table.map(stripVTControlCharacters)
	expect(head).toMatch(/Issue +Flow +Stage +Status +Updated/)
	expect(lines[0]).toMatch(/› TASK-7.*waiting-for-approval +3m ago/)
	expect(lines.some((l) => l.includes("needs-human"))).toBe(true)
	expect(lines.every((l) => visibleWidth(l) <= 74)).toBe(true)
	const unknown = runTable(testTheme, [{ ...rows[0], update_time: undefined }], 0, 74)
	expect(stripVTControlCharacters(unknown[1])).toMatch(/—$/)
})
