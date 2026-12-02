import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { expect, it } from "vitest"
import { factoryRuns } from "../../../tests/e2e/tui/support/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { overview, runTable } from "./overview.js"

it("colours each configured stage from its state and includes only reached outcomes", () => {
	const [waiting, , ended] = factoryRuns()
	const flow = (d: typeof waiting) =>
		overview(testTheme, d, 74).find((line) => stripVTControlCharacters(line).startsWith("Stage ")) ?? ""
	const current = flow(waiting)
	expect(stripVTControlCharacters(current)).toContain("● ● ● ◉ ○   Team_PR-watch")
	expect(current).toContain(testTheme.fg("success", "●"))
	expect(current).toContain(testTheme.fg("error", "◉"))
	expect(current).toContain(testTheme.fg("dim", "○"))
	expect(stripVTControlCharacters(flow(ended))).toContain("● ● ● ● ○ ◉   handoff")
	expect(stripVTControlCharacters(flow({ ...waiting, work_stages: undefined }))).toContain("● ● ● ◉   Team_PR-watch")
})

it("colours a work stage from the latest visit when detail has advanced since listing", () => {
	const [waiting] = factoryRuns()
	const later = {
		...waiting,
		attempts: [
			{ stage: waiting.stage, attempt: 2, state: "foreign-display-word", state_enum: "FACTORY_STAGE_STATE_RUNNING" },
		],
	}
	const summary = overview(testTheme, later, 74).join("\n")
	expect(summary).toContain(testTheme.fg("warning", "◉"))
	expect(summary).not.toContain(testTheme.fg("error", "◉"))
})

it("keeps the submitted approval evidence separate from an earlier request or pushed commit", () => {
	const [waiting] = factoryRuns()
	const event = {
		kind: "merged",
		sentence: "Merged.",
		head_sha: "9922aabbccddeeff",
		pull_request: { uri: "https://example.test/requests/1" },
	}
	const summary = (d: typeof waiting) => stripVTControlCharacters(overview(testTheme, d, 74).join("\n"))
	const current = summary({ ...waiting, history: [event] })
	expect(current).toContain("requests/7")
	expect(current).not.toContain("requests/1")
	const missing = summary({ ...waiting, pending_approval: { id: "v", stage: "review" }, history: [event] })
	expect(missing).not.toContain("requests/1")
	expect(missing).not.toContain("9922aabb")
	const previous = summary({ ...waiting, pending_approval: undefined, history: [event] })
	expect(previous).toContain("requests/1")
	expect(previous).toContain("9922aabb")
	expect(previous).not.toContain("ccddeeff")
})

it("keeps the change time and the full status readable at 80 columns", () => {
	const rows = factoryRuns()
	const [head, ...lines] = runTable(testTheme, rows, 0, 74).map(stripVTControlCharacters)
	expect(head).toMatch(/Issue +Flow +Stage +Status +Updated/)
	expect(lines[0]).toMatch(/› TASK-7.*waiting-for-person +3m ago/)
	expect(lines.some((l) => l.includes("ended-needing-a-person"))).toBe(true)
	expect(lines.every((l) => visibleWidth(l) <= 74)).toBe(true)
	const unknown = runTable(testTheme, [{ ...rows[0], update_time: undefined }], 0, 74)
	expect(stripVTControlCharacters(unknown[1])).toMatch(/—$/)
})
