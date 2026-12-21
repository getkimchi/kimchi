import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { expect, it } from "vitest"
import { coordinationFactoryRuns, factoryRuns } from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import { runTable } from "./list.js"
import { overview, primaryRequest, runStages } from "./overview.js"

it("summarizes the work stages and keeps terminal outcomes separate", () => {
	const [waiting, , ended] = factoryRuns()
	const flow = (d: typeof waiting) => overview(testTheme, d, 160).find((line) => line.includes("Workflow")) ?? ""
	expect(stripVTControlCharacters(flow(waiting))).toBe("Workflow  ✓─✓─✓─◉─○  sign-off")
	expect(flow(waiting)).toContain(testTheme.fg("error", "◉"))
	const stages = runStages(ended)
	expect(stages.map((s) => s.name)).toEqual(ended.stage_progress?.map((s) => s.stage))
	expect(stages.filter((s) => s.outcome).map((s) => s.name)).toEqual(["handoff", "delivered", "halt"])
	expect(stages.filter((s) => s.current).map((s) => s.name)).toEqual(["handoff"])
	expect(runStages({ ...ended, work_stages: undefined }).some((s) => s.outcome)).toBe(false)
})

it("uses the latest visit when the server omits stage progress", () => {
	const [waiting] = factoryRuns()
	const later = {
		...waiting,
		stage_progress: undefined,
		attempts: [
			{ stage: waiting.stage, attempt: 1, state: "failed" },
			{ stage: waiting.stage, attempt: 2, state: "running" },
		],
	}
	const summary = overview(testTheme, later, 74).join("\n")
	expect(summary).toContain(testTheme.fg("warning", "◉"))
	expect(summary).not.toContain(testTheme.fg("error", "◉"))
})

it("uses the ordered stage states even when the current stage has no visit", () => {
	const [waiting] = factoryRuns()
	const run = {
		...waiting,
		status: "running",
		status_enum: "FACTORY_RUN_STATUS_RUNNING",
		attempts: [{ stage: "outline", attempt: 1, state: "done" }],
		work_stages: [waiting.stage, "outline"],
		stage_progress: [
			{ stage: "outline", state: "done" },
			{ stage: waiting.stage, state: "needs-human" },
			{ stage: "unused-outcome", state: "not-reached" },
		],
	}
	const strip = overview(testTheme, run, 120).find((line) => line.includes("◉")) ?? ""
	expect(stripVTControlCharacters(strip)).toContain("✓─◉  sign-off")
	expect(strip).toContain(testTheme.fg("error", "◉"))
	const missing = overview(testTheme, { ...run, stage_progress: undefined }, 74).join("\n")
	expect(missing).toContain(testTheme.fg("dim", "◉"))
})

it("shows the queued workflow and labels partial or missing stage information", () => {
	const queued = factoryRuns()[6]
	const summary = (d: typeof queued) => stripVTControlCharacters(overview(testTheme, d, 160).join("\n"))
	expect(summary(queued)).toContain("Workflow  ○─○─○─○─○  No current stage")
	expect(summary(queued)).not.toContain("(current)")
	const legacy = { ...queued, work_stages: undefined, stage_progress: undefined }
	expect(summary(legacy)).toContain("Workflow unavailable")
	expect(summary({ ...legacy, stage: "deploy", attempts: [{ stage: "build", attempt: 1, state: "done" }] })).toContain(
		"Known stages  ✓─◉  deploy",
	)
})

it("preserves the current name when it is missing from progress and spans multiple lines", () => {
	const queued = factoryRuns()[6]
	const stage = "承認".repeat(12)
	const lines = overview(testTheme, { ...queued, stage }, 24).map(stripVTControlCharacters)
	expect(lines.every((line) => visibleWidth(line) <= 24)).toBe(true)
	expect(lines.join("").replaceAll(" ", "")).toContain(stage)
	expect(runStages({ ...queued, stage }).at(-1)).toMatchObject({ name: stage, current: true, completed: false })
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

it("keeps the workflow visible before a first visit and identifies the reached terminal outcome", () => {
	const rows = factoryRuns()
	const parent = overview(testTheme, rows[4], 74, rows).map(stripVTControlCharacters)
	expect(parent).toContain("Restarted as TASK-4")
	expect(parent.join(" ")).toContain("No current stage")
	expect(parent.join(" ")).toContain("○─○─○─○─○")
	const ended = overview(testTheme, rows[7], 74).map(stripVTControlCharacters)
	expect(ended.join(" ")).toContain("◉  delivered")
	expect(ended.join(" ")).not.toContain("Flow completed")
	expect(runTable(testTheme, rows, 4, 74)[5]).toContain(testTheme.fg("error", "●"))
})

it("attributes stop explanations to Author only for human-authored stops", () => {
	const rows = factoryRuns()
	const humanDecline = stripVTControlCharacters(overview(testTheme, rows[2], 120).join("\n"))
	expect(humanDecline).toContain("Author  “Please include the migration step.”")
	const stageFailure = stripVTControlCharacters(overview(testTheme, rows[3], 120).join("\n"))
	expect(stageFailure).toContain("Detail  The export still lacks a header.")
	expect(stageFailure).not.toContain("Author")
})

it("shows multi-repo context, coordination ask, watchdog, retries, PR checks and latest board event", () => {
	const [coordinator, child] = coordinationFactoryRuns()
	const coordText = stripVTControlCharacters(overview(testTheme, coordinator, 90).join("\n"))
	expect(coordText).toContain("Add repository web-app?")
	expect(coordText).toContain("Role  org coordinator · 2 flows")
	expect(coordText).toContain("Linear  https://linear.app/testorg/issue/ENG-42")
	expect(coordText).toContain("Flows  api: needs answer · worker: running")
	const childText = stripVTControlCharacters(overview(testTheme, child, 90).join("\n"))
	expect(childText).toContain("Repo  api · parent platform 00000010")
	expect(childText).toContain("PR  api #42 (open) · 4/4 passed")
	expect(childText).toContain("Watchdog  watching · Waiting for repo request decision.")
	expect(childText).toContain("Retries left  2")
	expect(childText).toContain("Board  api: Needs shared UI schema in web-app.")
})

it("does not fall back to another flow when the attention-targeted request is unanswerable", () => {
	const [coordinator] = coordinationFactoryRuns()
	const targetedUnanswerable = {
		...coordinator,
		ticket_attention: { action: "answer", run_id: "child-unanswerable" },
		requests: [
			{
				requesting_run_id: "child-unanswerable",
				repository: "docs",
				operation: "add",
				reason: "Still with coordinator.",
				allowed_responses: [],
			},
			{
				id: "req-other",
				requesting_run_id: "child-other",
				repository: "web-app",
				operation: "add",
				reason: "Another flow asked.",
				allowed_responses: ["approve" as const, "decline" as const],
			},
		],
	}
	expect(primaryRequest(targetedUnanswerable)?.requesting_run_id).toBe("child-unanswerable")
	const text = stripVTControlCharacters(overview(testTheme, targetedUnanswerable, 90).join("\n"))
	expect(text).toContain("Coordinator reviewing request to add repository docs")
	expect(text).not.toContain("Add repository web-app?")

	const missingTarget = {
		...targetedUnanswerable,
		ticket_attention: { action: "answer", run_id: "child-missing" },
	}
	expect(primaryRequest(missingTarget)).toBeUndefined()
})
