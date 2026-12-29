import { stripVTControlCharacters } from "node:util"
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, expect, it, vi } from "vitest"
import {
	coordinationFactoryRuns,
	factoryCatalogFixture,
	factoryRuns,
	runtimeConfigFixture,
} from "../__mocks__/factory-runs.js"
import { testTheme } from "../__mocks__/theme.js"
import type { Action, Detail, FactoryClient } from "./client.js"
import { NotAPersonError } from "./client.js"
import { FactoriesPanel, type FactoriesPanelClient } from "./panel.js"

const waiting: Detail = {
	id: "test-run-1",
	task: "TASK-1",
	flow: "ship",
	stage: "sign-off",
	status: "waiting-for-approval",
	status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
	need: "Review the proposed change.",
	allowed_actions: [
		{ action: "approve", next_stage: "merge" },
		{ action: "decline", next_stage: "revise" },
	],
	pending_approval: {
		id: "visit-2",
		stage: "sign-off",
		head_sha: "a1b2c3d4",
		merge_request_uri: "https://example.test/requests/2",
		checks: { complete: true, items: [{ name: "unit", state: "passed" }] },
	},
	work_stages: ["Plan_it", "sign-off"],
}
const stopped: Detail = {
	...waiting,
	id: "test-run-2",
	task: "TASK-2",
	status: "failed",
	status_enum: "FACTORY_RUN_STATUS_FAILED",
	stage: "review",
	pending_approval: undefined,
	allowed_actions: [{ action: "restart" }],
	need: "Review the stopped run.",
	stop: {
		stage: "verify",
		attempt: 2,
		result_enum: "FACTORY_STOP_RESULT_STAGE_FAILED",
		reason: "Stage failed.",
		explanation: "exit code 1: unit check failed",
	},
}

function fixture(rows: Detail[] = [waiting, stopped], extra?: Partial<FactoriesPanelClient>) {
	const list = vi.fn<FactoryClient["list"]>(async () => ({ runs: [...rows], nextCursor: "" }))
	const count = vi.fn<FactoryClient["count"]>(async () => rows.length)
	const get = vi.fn(async (id: string) => {
		const row = rows.find((r) => r.id === id)
		if (!row) throw new Error("Run not found")
		return row
	})
	const step = vi.fn<FactoryClient["step"]>()
	const answer = vi.fn(async (_choice: Action, _run: Detail, _note?: string) => "Recorded by the reviewer.")
	const screen = { requestRender: vi.fn(), terminal: { rows: 40 } }
	const done = vi.fn()
	const view = new FactoriesPanel(screen, testTheme, { list, count, get, step, answer, ...extra }, done)
	// The search row carries the cursor of the focused field, so its sequences go too.
	const text = (width = 95) => stripTerminalSequences(stripVTControlCharacters(view.render(width).join("\n")))
	return { list, count, get, step, answer, screen, view, text, done }
}
afterEach(() => vi.useRealTimers())

it("keeps check details behind c, including failed names on the overview", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	expect(f.text()).toContain("1 needs approval")
	expect(f.text()).toContain("https://example.test/requests/2")
	expect(f.text()).toContain("Commit  a1b2c3d4   ·   1 passed")
	expect(f.text()).not.toContain("unit · passed")
	f.view.handleInput("c")
	expect(f.text()).toContain("unit · passed")
	for (const key of ["a", "r", "d", "y"]) f.view.handleInput(key)
	expect(f.text()).toContain("Esc  Back")
	expect(f.get).toHaveBeenCalledOnce()
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("\x1b")
	for (const [checks, label] of [
		[undefined, "No checks recorded"],
		[{ complete: true, items: [] }, "No checks recorded"],
		[{ complete: false, items: [] }, "Check results incomplete"],
		[{ complete: false, items: [{ name: "types", state: "failed" }] }, "Failed: types · incomplete"],
	] as const) {
		f.get.mockResolvedValueOnce({
			...waiting,
			pending_approval: {
				id: "visit-2",
				stage: waiting.stage,
				checks: checks && { ...checks, items: [...checks.items] },
			},
		})
		await f.view.refresh()
		expect(f.text()).toContain(label)
	}
})

it("draws the configured flow solely from the selected run", async () => {
	const f = fixture([waiting])
	f.get.mockResolvedValue({
		...waiting,
		work_stages: ["finish", waiting.stage, "ship"],
		attempts: [
			{ stage: "finish", state: "done", attempt: 1 },
			{
				stage: waiting.stage,
				state: waiting.status,
				attempt: 1,
			},
		],
	})
	await f.view.refresh()
	expect(f.text()).toContain(`Workflow  ✓─◉─○  ${waiting.stage}`)
	f.view.handleInput("\r")
	const flow = f.text()
	expect(flow).toContain("Switch run")
	expect(flow).not.toContain("╭")
	expect(flow).toMatch(/✓ +finish +Completed/)
	expect(flow).toMatch(/◉ +sign-off +Current · needs approval/)
	expect(flow).toContain("○  ship")
	for (const key of ["a", "r", "d", "y"]) f.view.handleInput(key)
	expect(f.get).toHaveBeenCalledOnce()
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("\x1b")
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("Approve TASK-1?"))
})

it("changes menu tabs with arrows and Tab, retains the selection and returns to the editor", async () => {
	const f = fixture()
	await f.view.refresh()
	const tab = (name: string) => testTheme.bg("selectedBg", testTheme.bold(testTheme.fg("accent", ` ${name} `)))
	const active = () => f.view.render(80)[0]
	expect(active()).toContain(tab("Runs"))
	f.view.handleInput("\x1b[C")
	expect(active()).toContain(tab("Full flow"))
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.text()).toContain("Current stage  review"))
	f.view.handleInput("\x1b[D")
	expect(active()).toContain(tab("Runs"))
	expect(f.text()).toContain("› TASK-2")
	f.view.handleInput("\t")
	expect(active()).toContain(tab("Full flow"))
	f.view.handleInput("\x1b")
	expect(active()).toContain(tab("Runs"))
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
})

it("moves the current marker on refresh and pages through every stage of a long workflow", async () => {
	const stages = Array.from({ length: 60 }, (_, i) => `stage-${i + 1}`)
	const row = { ...waiting, stage: stages[39], work_stages: stages }
	const f = fixture([row])
	f.screen.terminal.rows = 23
	await f.view.refresh()
	f.view.handleInput("f")
	expect(f.text(80)).toMatch(/◉ +stage-40 +Current/)
	expect(f.text(80)).not.toContain("○  stage-1 ")
	f.get.mockResolvedValueOnce({ ...row, stage: stages[6] })
	f.view.handleInput("\x12")
	await vi.waitFor(() => expect(f.text(80)).toContain("Current stage  stage-7"))
	expect(f.text(80)).toMatch(/◉ +stage-7 +Current/)
	for (let i = 0; i < 6 && !f.text(80).includes("○  stage-1 "); i++) f.view.handleInput("\x1b[5~")
	expect(f.text(80)).toContain("○  stage-1 ")
	expect(f.text(80)).not.toContain("○  stage-60")
	const pages = [f.text(80)]
	for (let i = 0; i < 60 && !pages.at(-1)?.includes("○  stage-60"); i++) {
		f.view.handleInput("\x1b[6~")
		pages.push(f.text(80))
	}
	expect(pages.join("\n")).toMatch(/◉ +stage-7 +Current/)
	expect(pages.at(-1)).toContain("○  stage-60")
	expect(f.get).toHaveBeenCalledTimes(2)
})

it("keeps full flow attached to the selection through late replies, failed reads and an empty refresh", async () => {
	vi.useFakeTimers()
	const rows = factoryRuns()
	const f = fixture(rows)
	await f.view.refresh()
	f.view.handleInput("f")
	expect(f.text()).toContain("3 of 5 completed")
	expect(f.text()).toContain("◇ handoff")
	let late!: (d: Detail) => void
	f.get.mockReturnValueOnce(
		new Promise((resolve) => {
			late = resolve
		}),
	)
	f.view.handleInput("j")
	await vi.advanceTimersByTimeAsync(200)
	f.view.handleInput("j")
	expect(f.text()).toContain("Reading selected run")
	expect(f.text()).not.toContain("3 of 5 completed")
	await vi.advanceTimersByTimeAsync(200)
	late(rows[1])
	await vi.advanceTimersByTimeAsync(0)
	expect(f.text()).toMatch(/◉ +handoff +Current · needs human/)
	expect(f.text()).toContain("› TASK-2")
	f.get.mockRejectedValueOnce(new Error("Run is unavailable."))
	f.view.handleInput("j")
	await vi.advanceTimersByTimeAsync(200)
	expect(f.text()).toContain("Run is unavailable.")
	expect(f.text()).not.toContain("Outcomes")
	f.view.handleInput("\x12")
	await vi.advanceTimersByTimeAsync(0)
	expect(f.text()).toMatch(/◉ +verify +Current · failed/)
	f.view.handleInput("\x1b")
	expect(f.text()).toContain("› TASK-5")
	expect(f.done).not.toHaveBeenCalled()
	f.view.handleInput("f")
	f.list.mockResolvedValueOnce({ runs: [], nextCursor: "" })
	await f.view.refresh()
	expect(f.text()).toContain("Switch run")
	expect(f.text()).toContain("No factory runs.")
})

it("keeps long stage names readable in the single-column view and counts only completed stages", async () => {
	const name = "承認".repeat(12)
	const f = fixture([
		{
			...stopped,
			stage: name,
			work_stages: ["failed-stage", "skipped-stage", name],
			stage_progress: [
				{ stage: "failed-stage", state: "failed" },
				{ stage: "skipped-stage", state: "skipped" },
				{ stage: name, state: "running" },
			],
		},
	])
	await f.view.refresh()
	f.view.handleInput("f")
	for (const width of [25, 55, 80, 120]) expect(f.view.render(width).every((l) => visibleWidth(l) <= width)).toBe(true)
	expect(f.text(55)).toContain("1 of 1")
	expect(f.text(55)).toContain("0 of 3 completed")
	expect(f.text(55)).toContain("Skipped")
	expect(f.text(55)).toMatch(/failed-stage +failed/)
	const folded = f
		.text(25)
		.split("\n")
		.map((line) => line.trim())
		.join("")
		.replaceAll(" ", "")
	expect(folded).toContain(name)
})
it.each([
	["d", waiting, "decline"],
	["r", stopped, "restart"],
] as const)("edits an optional note for %s without sending on a typed shortcut", async (key, row, action) => {
	const f = fixture([row])
	await f.view.refresh()
	f.view.handleInput(key)
	await vi.waitFor(() => expect(f.text()).toContain("Edit optional note"))
	if (action === "decline") expect(f.text()).toContain("Next stage  revise")
	f.view.handleInput("e")
	for (const ch of "retry") f.view.handleInput(ch)
	expect(f.text()).not.toContain("Next stage")
	f.view.handleInput("\r")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	expect(f.text()).toContain("Note  retry")
	expect(f.text()).not.toContain("Next stage")
	f.view.handleInput("e")
	f.view.handleInput("n")
	f.view.handleInput("\x1b")
	expect(f.text()).toContain("Note  retry")
	f.view.handleInput("y")
	f.view.handleInput("y")
	expect(f.answer.mock.calls).toEqual([[action, row, "retry"]])
})

it("pages through a long approval before enabling confirmation", async () => {
	const f = fixture([
		{
			...waiting,
			pending_approval: {
				id: "v",
				stage: "review",
				checks: {
					complete: true,
					items: Array.from({ length: 24 }, (_, i) => ({ name: `check-${i}`, state: "passed" })),
				},
			},
		},
	])
	f.screen.terminal.rows = 20
	await f.view.refresh()
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("PgUp/PgDn"))
	expect(f.text()).not.toContain("Edit optional note")
	expect(f.text()).toContain("PgDn  Review")
	expect(f.text()).not.toContain("Send once")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	for (let i = 0; i < 5; i++) {
		f.view.handleInput("\x1b[6~")
		f.text()
	}
	expect(f.text()).toContain("check-23")
	f.view.handleInput("y")
	expect(f.answer).toHaveBeenCalledOnce()
})

it("shows the recorded cause and successor and only offers actions from the server", async () => {
	const row = {
		...stopped,
		allowed_actions: [],
		stop: { stage: "", reason: "Future pause." },
		successor_run_id: "new-run",
	}
	const f = fixture([row])
	await f.view.refresh()
	expect(f.text()).toContain("Future pause.")
	expect(f.text()).not.toContain("Author  “")
	expect(f.text()).toContain("Restarted as TASK-2")
	expect(f.text()).not.toContain("[r]")
	f.view.handleInput("r")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
})

it("shows the server’s page in order and colours statuses by enum", async () => {
	const unknown = {
		...stopped,
		id: "new",
		task: "TASK-3",
		status: "paused-for-audit",
		status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
	}
	const running = {
		...unknown,
		id: "running",
		task: "TASK-4",
		status: "server-word",
		status_enum: "FACTORY_RUN_STATUS_RUNNING",
	}
	const succeeded = {
		...unknown,
		id: "succeeded",
		task: "TASK-5",
		status: "succeeded",
		status_enum: "FACTORY_RUN_STATUS_SUCCEEDED",
	}
	const handoff = {
		...unknown,
		id: "handoff",
		task: "TASK-6",
		status: "needs-human",
		status_enum: "FACTORY_RUN_STATUS_NEEDS_HUMAN",
	}
	const rows = [running, unknown, succeeded, stopped, handoff, waiting]
	const f = fixture(rows)
	await f.view.refresh()
	expect(f.text()).toMatch(/Issue +Flow +Stage +Status/)
	expect(f.text()).toMatch(/› TASK-4 +ship +review +● server word/)
	const table = f
		.text()
		.split("\n")
		.filter((line) => line.includes("● "))
	expect(table).toHaveLength(rows.length)
	for (const [i, row] of rows.entries()) expect(table[i]).toContain(row.task)
	const rendered = f.view.render(95).join("\n")
	for (const [color, status] of [
		["dim", "paused for audit"],
		["error", "needs approval"],
		["error", "needs human"],
		["error", stopped.status],
		["warning", "server word"],
		["success", succeeded.status],
	] as const) {
		expect(rendered).toContain(`${testTheme.fg(color, "●")} ${status}`)
	}
	for (const width of [1, 4, 25, 55]) expect(f.view.render(width).every((l) => visibleWidth(l) <= width)).toBe(true)
})
it("loads a resting selection once and refreshes the cache on Ctrl+R", async () => {
	vi.useFakeTimers()
	const f = fixture()
	await f.view.refresh()
	f.view.handleInput("j")
	f.view.handleInput("k")
	await vi.advanceTimersByTimeAsync(200)
	expect(f.get.mock.calls).toEqual([[waiting.id]])
	f.view.handleInput("j")
	await vi.advanceTimersByTimeAsync(200)
	expect(f.text()).toContain("verify (visit 2) · Stage failed.")
	expect(f.text()).toContain("Detail  exit code 1: unit check failed")
	expect(f.text()).not.toContain("Author  “exit code 1: unit check failed”")
	f.view.handleInput("k")
	await vi.advanceTimersByTimeAsync(0)
	f.view.handleInput("\x12")
	await vi.advanceTimersByTimeAsync(0)
	expect(f.get.mock.calls).toEqual([[waiting.id], [stopped.id], [waiting.id]])
})
it.each([
	["a", "approve"],
	["d", "decline"],
	["r", "restart"],
] as const)("requires a visible confirmation for %s and submits exactly once", async (key, action) => {
	const row = action === "restart" ? stopped : waiting
	const f = fixture([row])
	await f.view.refresh()
	f.view.handleInput("y")
	f.view.handleInput(key)
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	await vi.waitFor(() => expect(f.text()).toContain("n / Esc  Cancel"))
	expect(f.get.mock.calls).toEqual([[row.id], [row.id]])
	expect(f.text()).toContain(row.id.slice(0, 8))
	expect(f.text()).toContain(action === "restart" ? "from the beginning" : "Commit  a1b2c3d4")
	f.view.handleInput("\x1b")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput(key)
	f.screen.terminal.rows = 3
	await vi.waitFor(() => expect(f.text()).toContain("Resize to confirm"))
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	f.screen.terminal.rows = 40
	f.text()
	f.view.handleInput("y")
	f.view.handleInput("y")
	expect(f.answer.mock.calls).toEqual([[action, row, ""]])
	await vi.waitFor(() => expect(f.text()).toContain("Recorded by the reviewer."))
})

it("shows the fresh commit and answers only the approval that was confirmed", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	const fresh = { ...waiting, pending_approval: { id: "new-visit", stage: waiting.stage, head_sha: "bbbb2222" } }
	f.get.mockResolvedValueOnce(fresh)
	f.view.handleInput("a")
	f.view.handleInput("y")
	await vi.waitFor(() => expect(f.text()).toContain("Commit  bbbb2222"))
	expect(f.text()).not.toContain("a1b2c3d4")
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("y")
	expect(f.answer.mock.calls).toEqual([["approve", fresh, ""]])
})

it("withdraws a stale action when a fresh read fails or stops offering it", async () => {
	for (const failed of [false, true]) {
		const f = fixture([waiting])
		await f.view.refresh()
		if (failed) f.get.mockRejectedValueOnce(new Error("Run is unavailable."))
		else f.get.mockResolvedValueOnce({ ...waiting, allowed_actions: [], pending_approval: undefined })
		f.view.handleInput("d")
		await vi.waitFor(() => expect(f.text()).toContain(failed ? "Run is unavailable." : "no longer available"))
		f.view.handleInput("y")
		expect(f.answer).not.toHaveBeenCalled()
	}
})

it("closes during a send without resubmitting or reading the closed panel", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	let finish!: (value: string) => void
	f.answer.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("n / Esc  Cancel"))
	f.view.handleInput("y")
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
	finish("Recorded by the reviewer.")
	await Promise.resolve()
	expect(f.answer).toHaveBeenCalledTimes(1)
	expect(f.get).toHaveBeenCalledTimes(2)
})

it("keeps the server's reply when search or scope keys are pressed during a send", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	let finish!: (value: string) => void
	f.answer.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("n / Esc  Cancel"))
	f.view.handleInput("y")
	for (const key of ["s", "/", "x"]) f.view.handleInput(key)
	finish("The server did not confirm the answer.")
	await vi.waitFor(() => expect(f.text()).toContain("The server did not confirm the answer."))
	expect(f.text()).toContain("Mine · 2 runs")
	expect(f.text()).not.toContain("/  x")
	expect(f.list.mock.calls.map(([, scope]) => scope)).toEqual(["mine"])
})

it("closes on Esc during a send instead of clearing the applied search", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	f.view.handleInput("\r")
	f.answer.mockReturnValueOnce(new Promise(() => {}))
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("n / Esc  Cancel"))
	f.view.handleInput("y")
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
})

it("keeps a selection made while refreshing if the new list still contains it", async () => {
	const f = fixture()
	await f.view.refresh()
	let finish!: (page: Awaited<ReturnType<FactoryClient["list"]>>) => void
	f.list.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	const loading = f.view.refresh()
	f.view.handleInput("j")
	finish({ runs: [waiting, stopped], nextCursor: "" })
	await loading
	expect(f.text()).toContain(`› ${stopped.task}`)
})
it("opens the five newest history entries and preserves every server sentence", async () => {
	const sha = "aabbccdd001122334455"
	const history = Array.from({ length: 7 }, (_, i) => ({
		kind: "branch-pushed",
		stage: "build",
		occur_time: "2031-02-01T10:12:34.112233Z",
		head_sha: sha,
		sentence: `Event ${i} at ${sha}.`,
	}))
	const f = fixture([{ ...waiting, history }])
	await f.view.refresh()
	expect(f.text()).not.toContain("Event 0")
	f.view.handleInput("h")
	const screen = f.text()
	expect(screen).toContain(`Event 0 at ${sha}.  ·  aabbccdd`)
	expect(screen).toContain("Event 4")
	expect(screen).not.toContain("Event 5")
	expect(screen).not.toContain("112233Z")
	expect(screen).toContain(sha)
})

it("rejects mismatched detail without offering an action", async () => {
	const f = fixture()
	f.list.mockResolvedValue({ runs: [waiting], nextCursor: "" })
	f.get.mockResolvedValue(stopped)
	await f.view.refresh()
	expect(f.text()).toContain("selected run changed")
	f.view.handleInput("a")
	f.text()
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
})

it("reads only the requested visit summary and keeps action keys out of visit browsing", async () => {
	const attempts = [
		{ stage: "verify", attempt: 2, state: "failed" },
		{ stage: "finish", attempt: 1, state: "done" },
	]
	const row = {
		...stopped,
		attempts,
		restart_of_run_id: "parent",
		history: [
			{
				kind: "approval-answered",
				sentence: "Decision recorded: decline.",
				stage: "verify",
				attempt: 2,
				answer: { decision: "decline", answered_by: "reviewer", note: "Fix it." },
			},
			{ kind: "admitted", sentence: "Run admitted." },
		],
	}
	const f = fixture([row])
	f.step
		.mockResolvedValueOnce({
			...attempts[0],
			tries: 2,
			items: [{ name: "Check report", kind: "checks", checks: { total: 0, complete: false } }],
		})
		.mockResolvedValueOnce({ ...attempts[1], tries: 1, items: [] })
	await f.view.refresh()
	const before = f.text()
	expect(before).toContain("Restart of parent")
	expect(before).not.toContain("Answered by")
	f.view.handleInput("h")
	const history = f.text()
	expect(history).toContain("Answered by  reviewer")
	expect(history.indexOf("Decision recorded")).toBeLessThan(history.indexOf("Run admitted."))
	for (const key of ["a", "r", "d", "y"]) f.view.handleInput(key)
	expect(f.get).toHaveBeenCalledOnce()
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("\x1b")
	expect(f.step).not.toHaveBeenCalled()
	f.view.handleInput("v")
	await vi.waitFor(() => expect(f.text()).toContain("Checks  0"))
	expect(f.text()).not.toContain("false")
	expect(f.step.mock.calls).toEqual([[row.id, attempts[0]]])
	for (const key of ["a", "d", "r", "y"]) f.view.handleInput(key)
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("\x1b[C")
	await vi.waitFor(() => expect(f.text()).toContain("No result items were recorded."))
	f.view.handleInput("\x1b")
	expect(f.text()).toContain("[v] Visits")
	expect(f.done).not.toHaveBeenCalled()
})

it("keeps all fixture runs and the complete overview visible at narrow and wide terminal sizes", async () => {
	const rows = factoryRuns()
	const f = fixture(rows)
	await f.view.refresh()
	for (const width of [80, 120, 160]) {
		const lines = f.view.render(width).map(stripVTControlCharacters)
		const body = lines.join("\n")
		expect(body).toContain("2 need approval")
		expect(lines.filter((l) => l.includes("TASK-") && l.includes("●"))).toHaveLength(rows.length)
		expect(body).toContain("Updated")
		expect(body).toContain("3 passed")
		expect(body).toContain("Tighten the release checklist")
		expect(body).not.toContain("PgUp/PgDn")
		expect(lines.filter((l) => l.includes("◉"))).toHaveLength(1)
		expect(lines.every((l) => visibleWidth(l) <= width)).toBe(true)
	}
})

it("keeps the previous selection and list through a pending and then failed refresh", async () => {
	const f = fixture()
	await f.view.refresh()
	let fail!: (e: Error) => void
	f.list.mockReturnValueOnce(
		new Promise((_, reject) => {
			fail = reject
		}),
	)
	const refresh = f.view.refresh()
	expect(f.text()).toContain(waiting.task)
	expect(f.text()).toContain("Commit  a1b2c3d4")
	fail(new Error("Cannot read the run list."))
	await refresh
	const screen = f.text()
	expect(screen).toContain(stopped.task)
	expect(screen).toContain("Commit  a1b2c3d4")
	expect(screen.indexOf("Cannot read the run list.")).toBeGreaterThan(screen.indexOf(stopped.task))
})
it("shows when older runs are outside the list in both views", async () => {
	const f = fixture()
	f.list.mockResolvedValue({ runs: [waiting], nextCursor: "older" })
	await f.view.refresh()
	await f.view.refresh()
	expect(f.list).toHaveBeenCalledTimes(2)
	expect(f.text()).toContain("[m] Load older runs")
	f.view.handleInput("\t")
	expect(f.text()).toContain("Press m to load older runs")
	f.list.mockResolvedValueOnce({ runs: [waiting, stopped], nextCursor: "" })
	f.view.handleInput("m")
	expect(f.text()).toContain("Reading older runs")
	f.view.handleInput("m")
	expect(f.list).toHaveBeenCalledTimes(3)
	await vi.waitFor(() => expect(f.text()).toContain(stopped.task))
	expect(f.list).toHaveBeenLastCalledWith({ runs: [waiting], nextCursor: "older" }, "mine")
	expect(f.text()).not.toContain("load older runs")
})

it("keeps the previous list when a refresh supersedes a pending older page and fails", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockResolvedValueOnce({ runs: [waiting], nextCursor: "older" })
	await f.view.refresh()
	let finish!: (page: Awaited<ReturnType<FactoryClient["list"]>>) => void
	f.list.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const older = f.view.refresh(true)
	f.list.mockRejectedValueOnce(new Error("Could not refresh factory runs."))
	await f.view.refresh()
	expect(f.text()).not.toContain("Reading older runs")
	finish({ runs: [waiting, stopped], nextCursor: "" })
	await older
	expect(f.text()).toContain("Could not refresh factory runs.")
	expect(f.text()).toContain("[m] Load older runs")
	expect(f.text()).not.toContain(stopped.task)
})

it("ignores m during a refresh and then uses the fresh cursor", async () => {
	const f = fixture()
	f.list.mockResolvedValueOnce({ runs: [waiting], nextCursor: "stale" })
	await f.view.refresh()
	let finish!: (page: Awaited<ReturnType<FactoryClient["list"]>>) => void
	f.list.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	f.view.handleInput("\x12")
	f.view.handleInput("m")
	expect(f.list).toHaveBeenCalledTimes(2)
	finish({ runs: [stopped], nextCursor: "fresh" })
	await vi.waitFor(() => expect(f.text()).toContain(stopped.task))
	expect(f.text()).not.toContain(waiting.task)
	f.view.handleInput("m")
	expect(f.list).toHaveBeenLastCalledWith({ runs: [stopped], nextCursor: "fresh" }, "mine")
})

it.each([waiting, stopped])("offers inspection only for an API key on $task", async (row) => {
	const f = fixture([{ ...row, readOnly: true }])
	await f.view.refresh()
	expect(f.text()).toContain("API keys are read-only")
	for (const [key, label] of [
		["a", "Approve"],
		["d", "Decline"],
		["r", "Restart"],
	]) {
		expect(f.text()).not.toContain(`[${key}] ${label}`)
		f.view.handleInput(key)
		f.view.handleInput("y")
	}
	expect(f.get).toHaveBeenCalledOnce()
	expect(f.answer).not.toHaveBeenCalled()
})

it("reads the exact attempt when two visits share a stage", async () => {
	const old = { stage: "build", state: "failed", attempt: 1 }
	const latest = { ...old, attempt: 2 }
	const row = { ...stopped, attempts: [old, latest] }
	const f = fixture([row])
	f.step.mockImplementation(async (_id, v) => ({ ...v, tries: 2, items: [] }))
	await f.view.refresh()
	f.view.handleInput("v")
	await vi.waitFor(() => expect(f.text()).toContain("Visit  2 of 2"))
	f.view.handleInput("\x1b[D")
	await vi.waitFor(() => expect(f.text()).toContain("Visit  1 of 2"))
	expect(f.get.mock.calls).toEqual([[row.id]])
	expect(f.step.mock.calls.at(-1)).toEqual([row.id, old])
})

it("keeps a row in place when a fresh detail reports a new status and successor", async () => {
	const parent = { ...waiting, id: "parent", task: "TASK-parent" }
	const f = fixture([parent, waiting])
	f.get.mockResolvedValueOnce({
		...stopped,
		id: parent.id,
		task: parent.task,
		successor_run_id: "child",
		allowed_actions: [],
	})
	await f.view.refresh()
	expect(f.text()).toContain("Restarted as TASK-parent")
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.text()).toContain(`› ${waiting.task}`))
})

it("resets submitting when selection changes while a submission is in flight", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	let finish!: (value: string) => void
	f.answer.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("n / Esc  Cancel"))
	f.view.handleInput("y")
	// Simulate an external refresh bumping selectionVersion before answer resolves.
	const refreshed = f.view.refresh()
	finish("Recorded approve.")
	await refreshed
	// Panel must not be wedged in submitting=true: navigation keys work again.
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.text()).toContain(`› ${stopped.task}`))
})

it("answers coordination requests, opens board events and browses the catalog tab", async () => {
	const [coordinator, child] = coordinationFactoryRuns()
	const req = child.requests?.[0]
	if (!req) throw new Error("expected request")
	const declineOnlyChild: Detail = {
		...child,
		requests: [{ ...req, allowed_responses: ["decline"] }],
	}
	const answerCoordination = vi.fn<FactoryClient["answerCoordination"]>(async () => "Recorded decline · now.")
	const listFactories = vi.fn<FactoryClient["listFactories"]>(async () => factoryCatalogFixture())
	const getRuntimeConfig = vi.fn<FactoryClient["getRuntimeConfig"]>(async () => runtimeConfigFixture())
	const f = fixture([coordinator, declineOnlyChild], { answerCoordination, listFactories, getRuntimeConfig })

	await f.view.refresh()
	expect(f.text(80)).toContain("[a] Approve repo")
	expect(f.text(80)).toContain("[d] Decline repo")
	expect(f.text(80)).toContain("[b] Board")

	f.view.handleInput("b")
	expect(f.text(80)).toContain("Needs shared UI schema in web-app.")
	f.view.handleInput("\x1b")

	// Move to decline-only child flow: Approve repo is blocked; Decline repo works with optional note.
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.text(80)).toContain("[d] Decline repo"))
	expect(f.text(80)).not.toContain("[a] Approve repo")
	f.view.handleInput("a")
	f.view.handleInput("y")
	expect(answerCoordination).not.toHaveBeenCalled()

	f.view.handleInput("d")
	await vi.waitFor(() => expect(f.text(80)).toContain("Decline repo web-app?"))
	f.view.handleInput("e")
	for (const ch of "keep here") f.view.handleInput(ch)
	f.view.handleInput("\r")
	expect(f.text(80)).toContain("Note  keep here")
	f.view.handleInput("y")
	await vi.waitFor(() => expect(answerCoordination).toHaveBeenCalledOnce())
	expect(answerCoordination.mock.calls).toEqual([[child.id, req.id, "decline", "keep here"]])

	// Tab to Full flow, then Catalog, and return to Runs.
	f.view.handleInput("k")
	await vi.waitFor(() => expect(f.text(80)).toContain("Role  org coordinator"))
	f.view.handleInput("\t")
	expect(f.text(80)).toContain("Flows  2")
	expect(f.text(80)).toContain("Recent board")
	f.view.handleInput("\t")
	await vi.waitFor(() => expect(f.text(80)).toContain("Linear ENG, Jira TASK"))
	expect(f.text(80)).toContain("scope: organization")
	expect(listFactories).toHaveBeenCalledOnce()
	expect(getRuntimeConfig).toHaveBeenCalledOnce()
	expect(f.view.render(80).every((line) => visibleWidth(line) <= 80)).toBe(true)

	f.view.handleInput("\t")
	expect(f.text(80)).toContain("› ENG-42")
})

it("invalidates cached child run details after coordinator answer and clears stale settings on failed refresh", async () => {
	const [coordinator, child] = coordinationFactoryRuns()
	const freshCoord: Detail = { ...coordinator, requests: [] }
	const freshChild: Detail = { ...child, requests: [], attention: undefined, status: "running" }
	const answerCoordination = vi.fn<FactoryClient["answerCoordination"]>(async () => "Recorded approve · now.")
	const listFactories = vi.fn<FactoryClient["listFactories"]>(async () => factoryCatalogFixture())
	const getRuntimeConfig = vi
		.fn<FactoryClient["getRuntimeConfig"]>()
		.mockResolvedValueOnce(runtimeConfigFixture())
		.mockRejectedValueOnce(new Error("Runtime settings request failed."))

	const f = fixture([coordinator, child], { answerCoordination, listFactories, getRuntimeConfig })
	f.get.mockImplementation(async (id) => {
		if (id === coordinator.id) return answerCoordination.mock.calls.length ? freshCoord : coordinator
		if (id === child.id) return answerCoordination.mock.calls.length ? freshChild : child
		throw new Error("Run not found")
	})

	// Cache child detail first, then move back to coordinator and answer its coordination request.
	await f.view.refresh()
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.text(80)).toContain("[a] Approve repo"))
	f.view.handleInput("k")
	await vi.waitFor(() => expect(f.text(80)).toContain("Role  org coordinator"))
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text(80)).toContain("Asking flow  api"))
	f.view.handleInput("y")
	await vi.waitFor(() => expect(answerCoordination).toHaveBeenCalledOnce())

	// Navigating back to child must re-fetch rather than serving stale cached actions.
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.get.mock.calls.filter(([id]) => id === child.id)).toHaveLength(2))
	expect(f.text(80)).not.toContain("[a] Approve repo")
	expect(f.text(80)).not.toContain("[d] Decline repo")

	// Open Catalog (loads settings), then Ctrl+R when getRuntimeConfig fails: stale settings must clear and error must render.
	f.view.handleInput("\t")
	f.view.handleInput("\t")
	await vi.waitFor(() => expect(f.text(80)).toContain("scope: organization"))
	f.view.handleInput("\x12")
	await vi.waitFor(() => expect(f.text(80)).toContain("Runtime settings request failed."))
	expect(f.text(80)).not.toContain("scope: organization")
})

it("evicts cached details and refreshes when a list refresh happens during an in-flight coordination write", async () => {
	const [coordinator, child] = coordinationFactoryRuns()
	const freshCoord: Detail = { ...coordinator, requests: [] }
	const freshChild: Detail = { ...child, requests: [], attention: undefined, status: "running" }
	let committed = false
	let resolveWrite!: (value: string) => void
	const answerCoordination = vi.fn<FactoryClient["answerCoordination"]>(
		() =>
			new Promise((resolve) => {
				resolveWrite = (value) => {
					committed = true
					resolve(value)
				}
			}),
	)

	const f = fixture([coordinator, child], { answerCoordination })
	f.list.mockImplementation(async () => ({
		runs: committed ? [freshCoord, freshChild] : [coordinator, child],
		nextCursor: "",
	}))
	f.get.mockImplementation(async (id) => {
		if (id === coordinator.id) return committed ? freshCoord : coordinator
		if (id === child.id) return committed ? freshChild : child
		throw new Error("Run not found")
	})

	await f.view.refresh()
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text(80)).toContain("Approve repo web-app?"))
	f.view.handleInput("y")
	await vi.waitFor(() => expect(answerCoordination).toHaveBeenCalledOnce())

	// A refresh while the write is in flight bumps selectionVersion and caches pre-write snapshots.
	await f.view.refresh()
	expect(f.text(80)).toContain("Add repository web-app?")

	// Completing the write after selectionVersion changed must clear stale cache and refresh fresh state.
	resolveWrite("Recorded approve · now.")
	await vi.waitFor(() => expect(f.text(80)).not.toContain("Add repository web-app?"))
	expect(f.text(80)).not.toContain("[a] Approve repo")
	expect(f.text(80)).not.toContain("Recorded approve · now.")

	// Switching to child must also fetch post-write state instead of stale cached actions.
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.get.mock.calls.some(([id]) => id === child.id)).toBe(true))
	expect(f.text(80)).not.toContain("[a] Approve repo")
	expect(f.text(80)).not.toContain("[d] Decline repo")
})

const stoppedAtThree: Detail = {
	...stopped,
	allowed_actions: [
		{ action: "restart" },
		{ action: "continue", next_stage: "verify", stages: ["verify", "build", "plan"] },
	],
}

it("continues a stopped run from a chosen stage and keeps start over as the second action", async () => {
	const f = fixture([stoppedAtThree])
	await f.view.refresh()
	expect(f.text()).toMatch(/\[c\] Continue\s+\[r\] Restart/)
	f.view.handleInput("c")
	await vi.waitFor(() => expect(f.text()).toContain("Start a new run at verify, keeping the work done so far?"))
	f.view.handleInput("j")
	f.view.handleInput("j")
	f.view.handleInput("j")
	f.view.handleInput("k")
	await vi.waitFor(() => expect(f.text()).toContain("Start a new run at build, keeping the work done so far?"))
	f.view.handleInput("y")
	await vi.waitFor(() => expect(f.answer).toHaveBeenCalledWith("continue", stoppedAtThree, "", "build"))
	expect(f.answer).toHaveBeenCalledTimes(1)
})

it("keeps the picked stage when the run check finishes after the pick", async () => {
	const f = fixture([stoppedAtThree])
	await f.view.refresh()
	f.view.handleInput("c")
	f.view.handleInput("j")
	await vi.waitFor(() => expect(f.get).toHaveBeenCalled())
	await vi.waitFor(() => expect(f.text()).not.toContain("Checking"))
	expect(f.text()).toContain("Start a new run at build, keeping the work done so far?")
})

it("ignores confirm until the newly picked stage has been rendered", async () => {
	const f = fixture([stoppedAtThree])
	await f.view.refresh()
	f.view.handleInput("c")
	await vi.waitFor(() => expect(f.text()).toContain("at verify"))
	f.view.handleInput("j")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
	await vi.waitFor(() => expect(f.text()).toContain("at build"))
	f.view.handleInput("y")
	await vi.waitFor(() => expect(f.answer).toHaveBeenCalledWith("continue", stoppedAtThree, "", "build"))
	expect(f.answer).toHaveBeenCalledTimes(1)
})

it("keeps Continue on c and moves Checks to x when both are offered", async () => {
	const withChecks: Detail = { ...stoppedAtThree, pending_approval: waiting.pending_approval }
	const f = fixture([withChecks])
	await f.view.refresh()
	expect(f.text()).toContain("[x] Checks")
	f.view.handleInput("x")
	await vi.waitFor(() => expect(f.text()).toContain("unit"))
	f.view.handleInput("\x1b")
	f.view.handleInput("c")
	await vi.waitFor(() => expect(f.text()).toContain("Start a new run at verify"))
})

it("starts over without a stage", async () => {
	const f = fixture([stoppedAtThree])
	await f.view.refresh()
	f.view.handleInput("r")
	await vi.waitFor(() => expect(f.text()).toContain("from the beginning"))
	f.view.handleInput("y")
	await vi.waitFor(() => expect(f.answer).toHaveBeenCalledWith("restart", stoppedAtThree, ""))
})

it("filters the run list as the search is typed", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	expect(f.text()).toContain("2 runs")
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	expect(f.text()).toContain("1 of 2 runs")
	expect(f.text()).toContain("› TASK-1")
	expect(f.text()).not.toContain("TASK-2")
})

it("keeps the search open while typing and closes it on Enter", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	expect(f.text()).toContain("task, title, flow, stage or status")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	expect(f.text()).toContain("/  TASK-1")
	// Enter leaves the field; the status line shows the query that stays applied.
	f.view.handleInput("\r")
	expect(f.text()).toContain('Mine · 1 of 2 runs matches "TASK-1"')
	expect(f.text()).not.toContain("/  TASK-1")
	expect(f.text()).toContain("› TASK-1")
	expect(f.text()).not.toContain("TASK-2")
})

it("clears the query and closes the field with one Esc", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	expect(f.text()).not.toContain("TASK-2")
	f.view.handleInput("\x1b")
	expect(f.text()).toContain("Mine · 2 runs")
	expect(f.text()).toContain("› TASK-1")
	expect(f.text()).not.toContain("task, title, flow, stage or status")
	expect(f.done).not.toHaveBeenCalled()
	// The field is closed and no query is applied, so Esc closes the panel.
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
})

it("clears an applied query with Esc before Esc closes the panel", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	f.view.handleInput("\r")
	expect(f.text()).toContain("Esc  Clear search")
	f.view.handleInput("\x1b")
	expect(f.done).not.toHaveBeenCalled()
	expect(f.text()).toContain("Mine · 2 runs")
	expect(f.text()).toContain("Esc  Close")
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
})

it("closes on one Esc after applying a whitespace-only query", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	f.view.handleInput(" ")
	f.view.handleInput("\r")
	expect(f.text()).toContain("Esc  Close")
	f.view.handleInput("\x1b")
	expect(f.done).toHaveBeenCalledOnce()
})

it("moves the selection with the arrows while the search is open", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK") f.view.handleInput(ch)
	f.view.handleInput("\x1b[B")
	await vi.waitFor(() => expect(f.text()).toContain("› TASK-2"))
	// The field stays open with its query.
	expect(f.text()).toContain("/  TASK")
	f.view.handleInput("\x1b[A")
	await vi.waitFor(() => expect(f.text()).toContain("› TASK-1"))
})

it("offers no action keys while the search is open, since letters go to the field", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain("[a] Approve"))
	f.view.handleInput("/")
	expect(f.text()).not.toContain("[a] Approve")
	expect(f.text()).toContain("Enter  Keep     Esc  Clear")
	f.view.handleInput("a")
	expect(f.text()).toContain("/  a")
	expect(f.answer).not.toHaveBeenCalled()
})

it("says the search covers only the loaded runs while older runs wait", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockResolvedValue({ runs: [waiting, stopped], nextCursor: "older" })
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "nothing") f.view.handleInput(ch)
	expect(f.text()).toContain("0 of 2 loaded runs")
	f.view.handleInput("\r")
	expect(f.text()).toContain('0 of 2 loaded runs match "nothing" · [m] Load older runs')
})

it("shows a search that matches nothing", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "nothing") f.view.handleInput(ch)
	expect(f.text()).toContain("No factory runs match the search.")
	expect(f.text()).toContain("0 of 2 runs")
})

it("moves the selection to the first run that matches the search", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	expect(f.text()).toContain("› TASK-1")
	f.view.handleInput("/")
	for (const ch of "TASK-2") f.view.handleInput(ch)
	expect(f.text()).toContain("› TASK-2")
	expect(f.text()).not.toContain("› TASK-1")
})

it("keeps the selected run when the search still matches it", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	expect(f.text()).toContain("› TASK-1")
	// Shortening the query keeps the selection on the same run.
	for (let i = 0; i < 6; i++) f.view.handleInput("\x7f")
	expect(f.text()).toContain("› TASK-1")
	expect(f.text()).toContain("2 runs")
})

it("does not open the search in the full flow view", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("f")
	f.view.handleInput("/")
	expect(f.text()).not.toContain("task, title, flow, stage or status")
})

it("keeps the search row and the table within the terminal width", async () => {
	const f = fixture(factoryRuns())
	await f.view.refresh()
	for (const width of [1, 4, 25, 55, 95]) {
		expect(f.view.render(width).every((l) => visibleWidth(l) <= width)).toBe(true)
	}
})

it("keeps the query when the list refreshes", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	f.view.handleInput("\r")
	await f.view.refresh()
	expect(f.text()).toContain('1 of 2 runs matches "TASK-1"')
	expect(f.text()).not.toContain("TASK-2")
})

it("keeps the query when older runs are loaded", async () => {
	const f = fixture([waiting])
	f.list.mockResolvedValueOnce({ runs: [waiting], nextCursor: "older" })
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	f.view.handleInput("\r")
	f.list.mockResolvedValueOnce({ runs: [waiting, stopped], nextCursor: "" })
	f.view.handleInput("m")
	await vi.waitFor(() => expect(f.text()).toContain('1 of 2 runs matches "TASK-1"'))
	expect(f.text()).not.toContain("TASK-2")
})

it("opens on the caller's own runs and switches to everyone's", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	expect(f.list).toHaveBeenLastCalledWith(undefined, "mine")
	expect(f.text()).toContain("Mine · 2 runs")
	expect(f.text()).toContain("[s] Show everyone")
	f.view.handleInput("s")
	await vi.waitFor(() => expect(f.list).toHaveBeenLastCalledWith(undefined, "everyone"))
	await vi.waitFor(() => expect(f.text()).toContain("Everyone · 2 runs"))
})

it("shows the other scope's count", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValue(7)
	await f.view.refresh()
	await vi.waitFor(() => expect(f.count).toHaveBeenCalledWith("everyone"))
	expect(f.text()).toContain("7")
})

it("falls back to everyone's runs when the caller is not a person", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockRejectedValueOnce(new NotAPersonError())
	await f.view.refresh()
	await vi.waitFor(() => expect(f.list).toHaveBeenLastCalledWith(undefined, "everyone"))
	expect(f.text()).not.toContain("Mine")
	expect(f.text()).toContain(waiting.task)
})

it("keeps the search when the scope changes", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "TASK-1") f.view.handleInput(ch)
	f.view.handleInput("\r")
	f.view.handleInput("s")
	await vi.waitFor(() => expect(f.list).toHaveBeenLastCalledWith(undefined, "everyone"))
	await vi.waitFor(() => expect(f.text()).toContain('Everyone · 1 of 2 runs matches "TASK-1"'))
})

it("types s into the search instead of switching the scope", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	f.view.handleInput("s")
	expect(f.text()).toContain("/  s")
	expect(f.list).toHaveBeenLastCalledWith(undefined, "mine")
})

it("shows the scope in the status line and the other scope's count on its right", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValue(122)
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain("Mine · 2 runs · 1 needs approval   [s] Show everyone (122)"))
	// The header carries only the views.
	expect(f.text().split("\n")[0]).not.toContain("Mine")
})

it("keeps the other scope in view while older runs wait and runs need approval", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockResolvedValue({ runs: [waiting, stopped], nextCursor: "older" })
	f.count.mockResolvedValue(122)
	await f.view.refresh()
	await vi.waitFor(() =>
		expect(f.text()).toContain(
			"Mine · 2 runs loaded · [m] Load older runs · 1 needs approval   [s] Show everyone (122)",
		),
	)
})

it("keeps the scope key visible on a narrow terminal", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockResolvedValue({ runs: [waiting, stopped], nextCursor: "older" })
	f.count.mockResolvedValue(122)
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text(60)).toContain("[s] Show everyone (122)"))
})

it("cuts the status text before the scope key on a very narrow terminal", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValue(122)
	await f.view.refresh()
	await vi.waitFor(() => expect(f.count).toHaveBeenCalled())
	for (const width of [30, 36, 44]) {
		expect(f.text(width)).toContain("[s] Show everyone (122)")
		expect(f.view.render(width).every((line) => visibleWidth(line) <= width)).toBe(true)
	}
	expect(f.text(36)).toContain("Min...   [s] Show everyone (122)")
	expect(f.text(44)).toContain("Mine · 2 ru...   [s] Show everyone (122)")
})

it("offers the way back to the caller's own runs", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValue(3)
	await f.view.refresh()
	f.view.handleInput("s")
	await vi.waitFor(() => expect(f.text()).toContain("Everyone · 2 runs"))
	expect(f.text()).toContain("[s] Show mine")
})

it("does not switch the scope from the full flow view", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("f")
	f.view.handleInput("s")
	expect(f.list).toHaveBeenLastCalledWith(undefined, "mine")
})

it("neither searches nor switches the scope from the catalog tab", async () => {
	const listFactories = vi.fn<FactoryClient["listFactories"]>(async () => factoryCatalogFixture())
	const f = fixture([waiting, stopped], { listFactories })
	await f.view.refresh()
	f.view.handleInput("\t")
	f.view.handleInput("\t")
	await vi.waitFor(() => expect(listFactories).toHaveBeenCalledOnce())
	f.view.handleInput("/")
	f.view.handleInput("s")
	expect(f.text()).not.toContain("task, title, flow, stage or status")
	expect(f.list.mock.calls.map(([, scope]) => scope)).toEqual(["mine"])
	f.view.handleInput("\t")
	expect(f.text()).toContain("Mine · 2 runs")
})

it("keeps the open search field within the terminal width", async () => {
	const f = fixture(factoryRuns())
	await f.view.refresh()
	f.view.handleInput("/")
	for (const ch of "a long query that keeps going") f.view.handleInput(ch)
	for (const width of [1, 4, 25, 55, 95]) {
		expect(f.view.render(width).every((l) => visibleWidth(l) <= width)).toBe(true)
	}
})

it("shows the scope of the flow view", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("f")
	expect(f.text()).not.toContain("No factory runs.")
})

it("shows the error instead of retrying when everyone's runs are refused too", async () => {
	const f = fixture([waiting, stopped])
	f.list.mockRejectedValue(new NotAPersonError())
	await f.view.refresh()
	expect(f.list.mock.calls.map(([, scope]) => scope)).toEqual(["mine", "everyone"])
	expect(f.text()).toContain("Sign in as a person to list your own work.")
})

it("reads the other scope's count again on each refresh", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValueOnce(1).mockResolvedValueOnce(9)
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain("[s] Show everyone (1)"))
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain("[s] Show everyone (9)"))
})

it("keeps the count it has when reading it again fails", async () => {
	const f = fixture([waiting, stopped])
	f.count.mockResolvedValueOnce(4).mockRejectedValueOnce(new Error("timeout"))
	await f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain("[s] Show everyone (4)"))
	await f.view.refresh()
	await vi.waitFor(() => expect(f.count).toHaveBeenCalledTimes(2))
	expect(f.text()).toContain("[s] Show everyone (4)")
})

it("drops a run read in the previous scope when the scope changes", async () => {
	const f = fixture([waiting, stopped])
	let finishRead: (d: Detail) => void = () => {}
	f.get.mockImplementationOnce(() => new Promise<Detail>((resolve) => (finishRead = resolve)))
	void f.view.refresh()
	await vi.waitFor(() => expect(f.get).toHaveBeenCalledOnce())
	f.list.mockImplementationOnce(() => new Promise(() => {}))
	f.view.handleInput("s")
	finishRead(waiting)
	// Let the finished read run to its end before looking.
	await new Promise((resolve) => setTimeout(resolve, 0))
	expect(f.text()).toContain("Everyone · 0 runs")
	expect(f.text()).toContain("Reading factory runs")
	expect(f.text()).not.toContain(waiting.need)
})

it("removes terminal commands from a pasted query", async () => {
	const f = fixture([waiting, stopped])
	await f.view.refresh()
	f.view.handleInput("/")
	f.view.handleInput("\x1b[200~TASK\x1b]52;c;ZXZpbA==\x07-1\x1b[31m\x1b[201~")
	const open = f.view.render(200).join("\n")
	expect(open).not.toContain("]52;")
	expect(open).not.toContain("\x1b[31m")
	f.view.handleInput("\r")
	const applied = f.view.render(200).join("\n")
	expect(applied).not.toContain("]52;")
	expect(f.text(200)).toContain('1 of 2 runs matches "TASK-1"')
})
