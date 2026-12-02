import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, expect, it, vi } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import type { Action, Detail, FactoryClient, Run } from "./client.js"
import { FactoriesPanel } from "./panel.js"

const waiting: Detail = {
	id: "test-run-1",
	task: "TASK-1",
	factory: "testOrg",
	flow: "ship",
	stage: "Team_PR-watch",
	status: "waiting-for-person",
	status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_PERSON",
	need: "Review the proposed change.",
	allowed_actions: [
		{ action: "approve", next_stage: "merge" },
		{ action: "decline", next_stage: "revise" },
	],
	pending_approval: {
		id: "visit-2",
		stage: "Team_PR-watch",
		head_sha: "a1b2c3d4",
		merge_request_uri: "https://example.test/requests/2",
		checks: { complete: true, items: [{ name: "unit", state: "passed" }] },
	},
	stage_progress: [{ stage: "Plan_it", state: "done", state_enum: "FACTORY_STAGE_STATE_DONE" }],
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
	stop: { stage: "verify", attempt: 2, reason: "Stage failed.", explanation: "I stopped after the unit check failed." },
}

function fixture(rows: Detail[] = [stopped, waiting]) {
	const list = vi.fn(async (_cursor?: string): Promise<{ runs: Run[]; next_cursor?: string }> => ({ runs: rows }))
	const get = vi.fn(async (id: string) => {
		const row = rows.find((r) => r.id === id)
		if (!row) throw new Error("Run not found")
		return row
	})
	const step = vi.fn<FactoryClient["step"]>()
	const answer = vi.fn(async (_choice: Action, _run: Detail, _note?: string) => "Recorded by the reviewer.")
	const screen = { requestRender: vi.fn(), terminal: { rows: 40 } }
	const done = vi.fn()
	const view = new FactoriesPanel(screen, testTheme, { list, get, step, answer }, done)
	const text = (width = 95) => stripVTControlCharacters(view.render(width).join("\n"))
	return { list, get, step, answer, screen, view, text, done }
}
afterEach(() => vi.useRealTimers())

it("shows the approval subject, bound checks, and configured stage progress", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	for (const text of [
		"Request  https://example.test/requests/2",
		"Commit a1b2c3d4",
		"complete · 1 recorded",
		"unit · passed",
		"Plan_it  ·  done",
	]) {
		expect(f.text()).toContain(text)
	}
	for (const [checks, label] of [
		[undefined, "No checks were recorded"],
		[{ complete: true, items: [] }, "complete · 0 recorded"],
		[{ complete: false, items: [] }, "incomplete · 0 recorded"],
	] as const) {
		f.get.mockResolvedValueOnce({
			...waiting,
			pending_approval: { id: "visit-2", stage: waiting.stage, checks: checks && { ...checks, items: [] } },
		})
		await f.view.refresh()
		expect(f.text()).toContain(label)
	}
})

it("keeps the flow from the list when detail contains only visited attempts", async () => {
	const row = {
		...waiting,
		stage_progress: [{ stage: "publish", state: "not-reached", state_enum: "FACTORY_STAGE_STATE_NOT_REACHED" }],
	}
	const f = fixture([row])
	f.get.mockResolvedValue({ ...waiting, stage_progress: [] })
	await f.view.refresh()
	expect(f.text()).toContain("publish  ·  not-reached")
	f.view.handleInput("a")
	await vi.waitFor(() => expect(f.text()).toContain("Approve TASK-1?"))
	expect(f.text()).not.toContain("publish  ·  not-reached")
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

it("shows the successor and missing authored reason, and only offers actions from the server", async () => {
	const row = {
		...stopped,
		allowed_actions: [],
		stop: { stage: "", reason: "Future pause." },
		successor_run_id: "new-run",
	}
	const f = fixture([row])
	await f.view.refresh()
	expect(f.text()).toContain("Cause  Future pause.")
	expect(f.text()).toContain("No explanation was recorded.")
	expect(f.text()).toContain("Successor run  new-run")
	expect(f.text()).not.toContain("[r]")
	f.view.handleInput("r")
	f.view.handleInput("y")
	expect(f.answer).not.toHaveBeenCalled()
})

it("keeps stage and status separate and sorts and colours by the enum", async () => {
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
		status: "ended-needing-a-person",
		status_enum: "FACTORY_RUN_STATUS_ENDED_NEEDING_A_PERSON",
	}
	const f = fixture([running, unknown, succeeded, stopped, handoff, waiting])
	await f.view.refresh()
	expect(f.text()).toMatch(/Issue +Flow +Stage +Status/)
	expect(f.text()).toContain("Stage  Team_PR-watch     Status  ● waiting-for-person")
	expect(f.text().indexOf("TASK-1")).toBeLessThan(f.text().indexOf("TASK-2"))
	const rendered = f.view.render(95).join("\n")
	for (const [color, status] of [
		["dim", unknown.status],
		["error", waiting.status],
		["error", handoff.status],
		["error", stopped.status],
		["warning", running.status],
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
	expect(f.text()).toContain("Stopped at verify · attempt 2")
	expect(f.text()).toContain("Cause  Stage failed.")
	expect(f.text()).toContain("Author’s words  “I stopped after the unit check failed.”")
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
	expect(f.text()).toContain(row.id)
	expect(f.text()).toContain(action === "restart" ? "from the beginning" : "Commit a1b2c3d4")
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
	await vi.waitFor(() => expect(f.text()).toContain("Commit bbbb2222"))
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

it("shows the first page while the next page is still loading", async () => {
	const f = fixture()
	let next!: (page: { runs: Run[] }) => void
	f.list.mockResolvedValueOnce({ runs: [stopped], next_cursor: "next" }).mockReturnValueOnce(
		new Promise((resolve) => {
			next = resolve
		}),
	)
	const loading = f.view.refresh()
	await vi.waitFor(() => expect(f.text()).toContain(stopped.task))
	next({ runs: [waiting, stopped] })
	await loading
	expect(f.text()).toContain("2 runs")
	expect(f.text()).toContain(`› ${stopped.task}`)
	expect(f.text().indexOf(waiting.task)).toBeLessThan(f.text().indexOf(stopped.task))
})
it("stops a repeated cursor and rejects mismatched detail without offering an action", async () => {
	const f = fixture()
	f.list.mockResolvedValue({ runs: [waiting], next_cursor: "again" })
	await f.view.refresh()
	expect(f.text()).toContain("repeated a page cursor")
	f.list.mockResolvedValue({ runs: [waiting] })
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
		has_files: true,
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
	expect(before).toContain("Original definition files available")
	expect(before).toContain("Restart of  parent")
	expect(before).toContain("Answered by  reviewer")
	expect(before.indexOf("Decision recorded")).toBeLessThan(before.indexOf("Run admitted."))
	expect(f.step).not.toHaveBeenCalled()
	f.view.handleInput("v")
	await vi.waitFor(() => expect(f.text()).toContain("Total  0"))
	expect(f.text()).toContain("Complete  false")
	expect(f.step.mock.calls).toEqual([[row.id, attempts[0]]])
	for (const key of ["a", "d", "r", "y"]) f.view.handleInput(key)
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("\x1b[C")
	await vi.waitFor(() => expect(f.text()).toContain("No result items were recorded."))
	f.view.handleInput("\x1b")
	expect(f.text()).toContain("[v] Visit results")
	expect(f.done).not.toHaveBeenCalled()
})
