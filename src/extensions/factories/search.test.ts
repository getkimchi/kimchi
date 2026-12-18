import { expect, it } from "vitest"
import type { Run } from "./client.js"
import { filterRuns, matchesQuery, runSearchText } from "./search.js"

function run(over: Partial<Run> & { id: string }): Run {
	return {
		task: "TASK-1",
		flow: "ship",
		stage: "verify",
		status: "running",
		status_enum: "FACTORY_RUN_STATUS_RUNNING",
		...over,
	}
}

const runs: Run[] = [
	run({ id: "a", task: "TASK-1", flow: "ship", stage: "sign-off", title: "Tighten the release checklist" }),
	run({ id: "b", task: "TASK-2", flow: "ship", stage: "verify", status: "failed" }),
	run({ id: "c", task: "OPS-9", flow: "deploy", stage: "publish", status: "succeeded" }),
]

it("keeps every run for an empty or blank query", () => {
	expect(filterRuns(runs, "")).toBe(runs)
	expect(filterRuns(runs, "   ")).toBe(runs)
	expect(matchesQuery(runs[0], "")).toBe(true)
})

it("matches the task, title, flow, stage and status of a run", () => {
	expect(filterRuns(runs, "TASK-1").map((r) => r.id)).toEqual(["a"])
	expect(filterRuns(runs, "release checklist").map((r) => r.id)).toEqual(["a"])
	expect(filterRuns(runs, "deploy").map((r) => r.id)).toEqual(["c"])
	expect(filterRuns(runs, "sign-off").map((r) => r.id)).toEqual(["a"])
	expect(filterRuns(runs, "failed").map((r) => r.id)).toEqual(["b"])
})

it("ignores the case of the query and of the run", () => {
	expect(filterRuns(runs, "task-1").map((r) => r.id)).toEqual(["a"])
	expect(filterRuns(runs, "SHIP").map((r) => r.id)).toEqual(["a", "b"])
})

it("matches a substring in the middle of a word", () => {
	expect(filterRuns(runs, "ASK-").map((r) => r.id)).toEqual(["a", "b"])
})

it("keeps the list order of the runs that match", () => {
	expect(filterRuns(runs, "s").map((r) => r.id)).toEqual(["a", "b", "c"])
	expect(filterRuns(runs, "e").map((r) => r.id)).toEqual(["a", "b", "c"])
})

it("keeps no run when nothing matches", () => {
	expect(filterRuns(runs, "nothing-here")).toEqual([])
})

it("trims the query before matching", () => {
	expect(filterRuns(runs, "  TASK-2  ").map((r) => r.id)).toEqual(["b"])
})

it("matches every word of the query in any field and in any order", () => {
	expect(filterRuns(runs, "ship failed").map((r) => r.id)).toEqual(["b"])
	expect(filterRuns(runs, "failed ship").map((r) => r.id)).toEqual(["b"])
	expect(filterRuns(runs, "checklist  TASK-1").map((r) => r.id)).toEqual(["a"])
})

it("keeps no run when one word of the query matches nothing", () => {
	expect(filterRuns(runs, "ship nothing-here")).toEqual([])
})

it("matches the human status label of a run", () => {
	const waiting = run({
		id: "w",
		status: "waiting-for-approval",
		status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
	})
	expect(filterRuns([...runs, waiting], "needs approval").map((r) => r.id)).toEqual(["w"])
})

it("reads the text a run is searched by", () => {
	expect(runSearchText(runs[0])).toBe("TASK-1 Tighten the release checklist ship sign-off running running")
	expect(runSearchText(run({ id: "d", task: "TASK-9" }))).toBe("TASK-9 ship verify running running")
})
