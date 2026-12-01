import { stripVTControlCharacters } from "node:util"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, expect, it, vi } from "vitest"
import { testTheme } from "../__mocks__/theme.js"
import type { Action, Detail, Run } from "./client.js"
import { FactoriesPanel } from "./panel.js"

const waiting: Detail = {
	id: "test-run-1",
	task: "TASK-1",
	factory: "testOrg",
	flow: "ship",
	stage: "Team_PR-watch",
	status: "waiting-for-approval",
	status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
	need: "Review the proposed change.",
	actions: ["approve", "decline"],
	approval: { ref: "visit-2", attempt: 2, head: "a1b2c3d4" },
}
const stopped: Detail = {
	...waiting,
	id: "test-run-2",
	task: "TASK-2",
	status: "failed",
	status_enum: "FACTORY_RUN_STATUS_FAILED",
	stage: "review",
	approval: undefined,
	actions: ["restart"],
	need: "Review the stopped run.",
	stop: "No reason was recorded.",
}

function fixture(rows: Detail[] = [stopped, waiting]) {
	const list = vi.fn(async (_cursor?: string): Promise<{ runs: Run[]; next_cursor?: string }> => ({ runs: rows }))
	const get = vi.fn(async (id: string) => {
		const row = rows.find((r) => r.id === id)
		if (!row) throw new Error("Run not found")
		return row
	})
	const answer = vi.fn(async (_choice: Action, _run: Detail) => ({ message: "Answer sent." }))
	const screen = { requestRender: vi.fn(), terminal: { rows: 40 } }
	const done = vi.fn()
	const view = new FactoriesPanel(screen, testTheme, { list, get, answer }, done)
	const text = (width = 95) => stripVTControlCharacters(view.render(width).join("\n"))
	return { list, get, answer, screen, view, text, done }
}
afterEach(() => vi.useRealTimers())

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
	const f = fixture([running, unknown, succeeded, stopped, waiting])
	await f.view.refresh()
	expect(f.text()).toMatch(/Issue +Flow +Stage +Status/)
	expect(f.text()).toContain("Stage  Team_PR-watch     Status  ● waiting-for-approval")
	expect(f.text().indexOf("TASK-1")).toBeLessThan(f.text().indexOf("TASK-2"))
	const rendered = f.view.render(95).join("\n")
	for (const [color, status] of [
		["dim", unknown.status],
		["error", waiting.status],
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
	expect(f.text()).toContain("No reason was recorded.")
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
	expect(f.answer.mock.calls).toEqual([[action, row]])
	await vi.waitFor(() => expect(f.text()).toContain("Answer sent."))
})

it("shows the fresh attempt and sends only the reference that was confirmed", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	const fresh = { ...waiting, approval: { ref: "new-visit", attempt: 3, head: "bbbb2222" } }
	f.get.mockResolvedValueOnce(fresh)
	f.view.handleInput("a")
	f.view.handleInput("y")
	await vi.waitFor(() => expect(f.text()).toContain("Commit bbbb2222"))
	expect(f.text()).not.toContain("a1b2c3d4")
	expect(f.answer).not.toHaveBeenCalled()
	f.view.handleInput("y")
	expect(f.answer.mock.calls).toEqual([["approve", fresh]])
})

it("withdraws a stale action when a fresh read fails or stops offering it", async () => {
	for (const failed of [false, true]) {
		const f = fixture([waiting])
		await f.view.refresh()
		if (failed) f.get.mockRejectedValueOnce(new Error("Run is unavailable."))
		else f.get.mockResolvedValueOnce({ ...waiting, actions: [], approval: undefined })
		f.view.handleInput("d")
		await vi.waitFor(() => expect(f.text()).toContain(failed ? "Run is unavailable." : "no longer available"))
		f.view.handleInput("y")
		expect(f.answer).not.toHaveBeenCalled()
	}
})

it("closes during a send without resubmitting or reading the closed panel", async () => {
	const f = fixture([waiting])
	await f.view.refresh()
	let finish!: (value: { message: string }) => void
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
	finish({ message: "Answer sent." })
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
