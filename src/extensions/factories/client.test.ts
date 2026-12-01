import { describe, expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { type Detail, factoryClient, setupMessage } from "./client.js"

const row = {
	id: "run-1",
	task: "TEST-7",
	factory: "testOrg",
	flow: "ship",
	stage: "Team_PR-watch",
	status: "paused-for-audit",
	status_enum: "FACTORY_RUN_STATUS_PAUSED_FOR_AUDIT",
}
const selected: Detail = {
	...row,
	need: "Review this attempt.",
	actions: ["approve", "decline"],
	approval: { ref: "visit-2", attempt: 2 },
}
function reply(structuredContent: unknown) {
	return { content: [], details: { mcpResult: { structuredContent } } }
}
describe("factory client", () => {
	it("shows the run and its known actions when the server adds an action", async () => {
		const call = vi.fn().mockResolvedValue(reply({ ...selected, actions: ["approve", "pause", "decline"] }))
		expect(await factoryClient(call, createCommandContext()).get(selected.id)).toEqual(selected)
	})
	it("routes reads to the configured server and preserves unknown enums and configured stage names", async () => {
		const execute = vi
			.fn()
			.mockResolvedValueOnce(reply({ runs: [row] }))
			.mockResolvedValueOnce(reply(selected))
		const client = factoryClient(execute, createCommandContext())
		expect((await client.list("next")).runs[0]).toEqual(row)
		expect(await client.get(row.id)).toEqual(selected)
		expect(execute.mock.calls.map((call) => call.slice(1))).toEqual([
			["factory", "list_runs", { cursor: "next" }],
			["factory", "get_run", { run_id: row.id }],
		])
	})
	it.each([
		"approve",
		"decline",
		"restart",
	] as const)("sends %s once with only its required arguments", async (choice) => {
		const execute = vi.fn().mockResolvedValue(reply({ message: "Request received." }))
		await factoryClient(execute, createCommandContext()).answer(choice, selected)
		expect(execute).toHaveBeenCalledTimes(1)
		expect(execute.mock.calls[0].slice(1)).toEqual([
			"factory",
			`${choice}_run`,
			{ run_id: row.id, ...(choice === "restart" ? {} : { approval: "visit-2" }) },
		])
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
		await expect(client.list()).rejects.toThrow("output limit")
		expect(() => client.answer("approve", { ...selected, approval: undefined })).toThrow("Read the current approval")
		expect(execute).toHaveBeenCalledTimes(4)
	})
})
