import { describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { type Detail, factoryClient, setupMessage } from "./client.js"

import { shortTime } from "./results.js"

const answerTime = "2030-01-02T03:04:05Z"
const row = {
	id: "run-1",
	task: "TEST-7",
	factory: "testOrg",
	flow: "ship",
	update_time: "2030-01-02T02:03:04Z",
	stage: "Team_PR-watch",
	status: "paused-for-audit",
	status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
}
const selected: Detail = {
	...row,
	need: "Review this attempt.",
	work_stages: ["One", "Two"],
	stage_progress: [{ stage: row.stage, state: "awaiting-input", state_enum: "FACTORY_STAGE_STATE_AWAITING_INPUT" }],
	allowed_actions: [{ action: "approve" }, { action: "decline", next_stage: "Plan_it" }],
	pending_approval: { id: "visit-2", stage: row.stage },
}
function reply(structuredContent: unknown) {
	return { content: [], details: { mcpResult: { structuredContent } } }
}
describe("factory client", () => {
	it("shows the run and its known actions when the server adds an action", async () => {
		const call = vi
			.fn()
			.mockResolvedValue(reply({ ...selected, allowed_actions: [...selected.allowed_actions, { action: "pause" }] }))
		expect(await factoryClient(call, createCommandContext()).get(selected.id)).toEqual(selected)
	})
	it("routes reads to the configured server and preserves unknown enums and configured stage names", async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce(reply({ runs: [row] }))
			.mockResolvedValueOnce(reply(selected))
		const client = factoryClient(execute, createCommandContext())
		expect((await client.list()).runs[0]).toEqual(row)
		expect(await client.get(row.id)).toEqual(selected)
		expect(execute.mock.calls.map((call) => call.slice(1))).toEqual([
			["factory", "list_runs", { sort_by: "status" }],
			["factory", "get_run", { run_id: row.id }],
		])
	})
	it("reports an omitted list page without replaying the read", async () => {
		const execute = vi
			.fn()
			.mockResolvedValue({ content: [], details: { outputGuard: { truncated: true }, mcpResult: { omitted: true } } })
		await expect(factoryClient(execute, createCommandContext()).list()).rejects.toThrow("output limit")
		expect(execute).toHaveBeenCalledOnce()
	})
	it("requests only the exact visit summary and keeps the decision identity separate from public text", async () => {
		const visit = { stage: "review", attempt: 2, state: "done" }
		const decision = { decision: "approve", answered_by: "reviewer" }
		const wire = {
			...visit,
			tries: 2,
			summary: "Approved by a person.",
			items: [{ kind: "decision", name: "Approval", decision, preview: "private opening" }],
		}
		const execute = vi.fn().mockResolvedValue(reply(wire))
		const result = await factoryClient(execute, createCommandContext()).step(row.id, visit)
		expect(execute.mock.calls[0].slice(1)).toEqual([
			"factory",
			"get_step",
			{ run_id: row.id, stage: "review", attempt: 2 },
		])
		expect(result.items[0].decision).toEqual(decision)
		expect(result.items[0]).not.toHaveProperty("preview")
		expect(result).not.toHaveProperty("summary")
	})
	it.each([
		"approve",
		"decline",
		"restart",
	] as const)("sends %s once and displays only what was recorded", async (choice) => {
		const receipt =
			choice === "restart"
				? { run_id: row.id, successor_run_id: "new-id", already_restarted: false }
				: {
						run_id: row.id,
						answer: {
							decision: choice,
							answered_by: "reviewer",
							answer_time: "2030-01-02T03:04:05Z",
							note: "recorded note",
						},
					}
		const execute = vi.fn().mockResolvedValue(reply(receipt))
		const result = await factoryClient(execute, createCommandContext()).answer(choice, selected, "entered note")
		expect(result).toBe(
			choice === "restart"
				? "Restarted as new-id."
				: `Recorded ${choice} by reviewer · ${shortTime(answerTime)}. Note: recorded note`,
		)
		expect(execute.mock.calls.map((call) => call.slice(1))).toEqual([
			[
				"factory",
				`${choice}_run`,
				{ run_id: row.id, note: "entered note", ...(choice === "restart" ? {} : { approval_id: "visit-2" }) },
			],
		])
	})
	it("shows an existing successor and refuses unrelated or incomplete receipts", async () => {
		const good = { run_id: row.id, successor_run_id: "new-id", already_restarted: true }
		const execute = vi
			.fn()
			.mockResolvedValueOnce(reply(good))
			.mockResolvedValueOnce(reply({ ...good, run_id: "other" }))
			.mockResolvedValueOnce(
				reply({ run_id: row.id, answer: { decision: "approve", answered_by: "reviewer", answer_time: "now" } }),
			)
			.mockResolvedValueOnce(reply({ message: "Submitted" }))
		const client = factoryClient(execute, createCommandContext())
		expect(await client.answer("restart", selected)).toBe("Already restarted as new-id.")
		expect(execute.mock.calls[0].at(-1)).toEqual({ run_id: row.id })
		await expect(client.answer("restart", selected)).rejects.toThrow("verify its successor")
		await expect(client.answer("decline", selected)).rejects.toThrow("verify its recorded answer")
		await expect(client.answer("approve", selected)).rejects.toThrow("unreadable result")
	})
	it("keeps the backend refusal and the harness policy explanation", async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce({
				content: [],
				details: {
					error: "tool_error",
					mcpResult: { isError: true, structuredContent: { message: "testOrg budget exceeded." } },
				},
			})
			.mockResolvedValueOnce({
				content: [{ type: "text", text: "This call is unavailable in plan mode." }],
				details: { error: "plan_mode_mcp_blocked" },
			})
		const client = factoryClient(execute, createCommandContext())
		await expect(client.answer("decline", selected)).rejects.toThrow("testOrg budget exceeded.")
		await expect(client.answer("restart", selected)).rejects.toThrow("unavailable in plan mode")
		expect(execute).toHaveBeenCalledTimes(2)
	})
	it("fails closed on missing servers, malformed data, output limits and missing approval evidence", async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce(undefined)
			.mockResolvedValueOnce({ content: [], details: { error: "server_not_found" } })
			.mockResolvedValueOnce(reply({ runs: [{ stage: "plan" }] }))
			.mockResolvedValueOnce({ content: [], details: { outputGuard: {} } })
		const client = factoryClient(execute, createCommandContext())
		await expect(client.list()).rejects.toThrow(setupMessage)
		await expect(client.list()).rejects.toThrow(setupMessage)
		await expect(client.list()).rejects.toThrow("unreadable result")
		await expect(client.answer("decline", selected)).rejects.toThrow("output limit")
		await expect(client.answer("approve", { ...selected, pending_approval: undefined })).rejects.toThrow(
			"Read the current approval",
		)
		expect(execute).toHaveBeenCalledTimes(4)
	})
})

it("uses guarded structured approval evidence and keeps omissions and policy refusals closed", async () => {
	const guarded = { ...reply(selected), details: { ...reply(selected).details, outputGuard: { truncated: true } } }
	const execute = vi
		.fn()
		.mockResolvedValueOnce(guarded)
		.mockResolvedValueOnce({
			content: [],
			details: { ...guarded.details, mcpResult: { omitted: true, structuredContent: selected } },
		})
		.mockResolvedValueOnce({
			content: [{ type: "text", text: "Action blocked." }],
			details: { ...guarded.details, error: "blocked" },
		})
	const client = factoryClient(execute, createCommandContext())
	expect((await client.get(row.id)).pending_approval?.id).toBe("visit-2")
	await expect(client.get(row.id)).rejects.toThrow("output limit")
	await expect(client.get(row.id)).rejects.toThrow("Action blocked.")
})
it("requests a single status-sorted list page", async () => {
	const execute = vi.fn().mockResolvedValue(reply({ runs: [row], next_cursor: "next" }))
	await factoryClient(execute, createCommandContext()).list()
	expect(execute.mock.calls.map((c) => c.at(-1))).toEqual([{ sort_by: "status" }])
})

it("marks an old answer as already recorded with its original time", async () => {
	const execute = vi.fn().mockResolvedValue(
		reply({
			run_id: row.id,
			already_recorded: true,
			answer: { decision: "approve", answered_by: "reviewer", answer_time: answerTime },
		}),
	)
	expect(await factoryClient(execute, createCommandContext()).answer("approve", selected)).toBe(
		`Already recorded approve by reviewer · ${shortTime(answerTime)}.`,
	)
})
