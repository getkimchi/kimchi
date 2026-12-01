import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runMcpKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { mcpToolResult } from "./support/mcp-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("inspect a waiting factory run and cancel an approval", async ({ terminal }) => {
	const run = {
		id: "test-run-7",
		task: "TASK-7",
		factory: "testOrg",
		flow: "ship",
		stage: "Team_PR-watch",
		status: "waiting-for-approval",
		status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
	}
	await runMcpKimchiSession(
		terminal,
		{
			artifactName: "factories-panel",
			responses: [],
			mcp: {
				serverName: "factory",
				directTools: false,
				lifecycle: "eager",
				behavior: {
					catalogTools: ["list_runs", "get_run", "get_step", "approve_run", "decline_run", "restart_run"].map(
						(name) => ({
							name,
							inputSchema: { type: "object" },
							annotations: { readOnlyHint: ["list_runs", "get_run", "get_step"].includes(name) },
						}),
					),
					tools: [
						mcpToolResult(
							"list_runs",
							{ content: [{ type: "text", text: "One run." }], structuredContent: { runs: [run] } },
							{},
						),
						mcpToolResult(
							"get_run",
							{
								content: [{ type: "text", text: "Review the proposal." }],
								structuredContent: {
									...run,
									need: "Review the proposal.",
									actions: ["approve", "decline"],
									approval: { ref: "test-visit", attempt: 2, head: "a1b2c3d4" },
								},
							},
							{ run_id: run.id },
						),
					],
				},
			},
		},
		async (fixture, trace) => {
			await fixture.mcp.waitForEvent("tools_listed")
			terminal.submit("/factories")
			await fixture.mcp.waitForEvent("tool_called", { where: { name: "list_runs" } })
			await fixture.mcp.waitForEvent("tool_called", { where: { name: "get_run" } })
			await waitForText(terminal, "Stage  Team_PR-watch", { full: false })
			await waitForText(terminal, "Status  ● waiting-for-approval", { full: false })
			trace.step("the selected run shows its configured stage and server status")
			terminal.keyPress("a")
			await waitForText(terminal, "Approve TASK-7?")
			await waitForText(terminal, "Commit a1b2c3d4")
			terminal.keyEscape()
			await waitForText(terminal, "↑ ↓  Select", { full: false })
			terminal.keyPress("y")
			await waitForText(terminal, "[a] Approve", { full: false })
			terminal.keyPress("q")
			await waitForText(terminal, PROMPT_READY, { full: false })
			expect(fixture.mcp.eventsOfType("tool_called").map((e) => e.name)).toEqual(["list_runs", "get_run", "get_run"])
			expect(chatRequests(fixture)).toHaveLength(0)
		},
	)
})
