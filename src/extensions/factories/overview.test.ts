import { stripVTControlCharacters } from "node:util"
import { expect, it } from "vitest"
import { factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { runTable } from "./list.js"
import { overview, priority } from "./overview.js"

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
	const current = summary({ ...waiting, request_uri: event.pull_request.uri, head_sha: event.head_sha, history: [] })
	expect(current).toContain("requests/7")
	expect(current).not.toContain("requests/1")
	const missing = summary({
		...waiting,
		pending_approval: { id: "v", stage: "review" },
		request_uri: event.pull_request.uri,
		head_sha: event.head_sha,
		history: [],
	})
	expect(missing).not.toContain("requests/1")
	expect(missing).not.toContain("9922aabb")
	const previous = summary({
		...waiting,
		pending_approval: undefined,
		request_uri: event.pull_request.uri,
		head_sha: event.head_sha,
		history: [],
	})
	expect(previous).toContain("requests/1")
	expect(previous).toContain("9922aabb")
	expect(previous).not.toContain("ccddeeff")
})

it("omits an unreached strip and a successful terminal stop, and keeps a restarted failure red", () => {
	const rows = factoryRuns()
	const parent = overview(testTheme, rows[4], 74, rows).map(stripVTControlCharacters)
	expect(parent).toContain("Restarted as TASK-4")
	expect(priority(rows[4])).toBeGreaterThan(priority(rows[3]))
	expect(parent.join(" ")).not.toContain("○")
	const ended = overview(testTheme, rows[6], 74).map(stripVTControlCharacters)
	expect(ended.join(" ")).not.toContain("Flow completed")
	expect(runTable(testTheme, rows, 4, 74)[5]).toContain(testTheme.fg("error", "●"))
})
