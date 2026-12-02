import { expect, Key, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runMcpKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { mcpToolResult } from "./support/mcp-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("review a factory approval, cancel it and confirm a decline with a note", async ({ terminal }) => {
	const run = {
		id: "test-run",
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
							{ sort_by: "status" },
						),
						mcpToolResult(
							"get_run",
							{
								// The adapter truncates the text at 12 KiB and retains this structured result.
								content: [{ type: "text", text: "Review the proposal. ".repeat(600) }],
								structuredContent: {
									...run,
									need: "Review the proposal.",
									history: [{ kind: "approval-requested", sentence: "Approval requested." }],
									attempts: [
										{
											stage: run.stage,
											attempt: 1,
											state: run.status,
											state_enum: "FACTORY_STAGE_STATE_WAITING_FOR_APPROVAL",
										},
									],
									allowed_actions: [{ action: "approve" }, { action: "decline", next_stage: "revise" }],
									pending_approval: {
										id: "test-visit",
										stage: run.stage,
										head_sha: "a1b2c3d4",
										checks: { complete: true, items: [{ name: "unit tests", state: "passed" }] },
									},
								},
							},
							{ run_id: run.id },
						),
						mcpToolResult(
							"get_step",
							{
								content: [],
								structuredContent: {
									stage: run.stage,
									attempt: 1,
									state: "waiting-for-approval",
									tries: 1,
									items: [{ name: "Checks", kind: "checks", can_open: true, id: "1", checks: { passed: 0 } }],
								},
							},
							{ run_id: run.id, stage: run.stage, attempt: 1 },
						),
						mcpToolResult(
							"decline_run",
							{
								content: [],
								structuredContent: {
									run_id: run.id,
									answer: {
										decision: "decline",
										answered_by: "reviewer",
										answer_time: "2030-01-02T03:04:05Z",
										note: "fix tests",
									},
								},
							},
							{ run_id: run.id, approval_id: "test-visit", note: "fix tests" },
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
			await waitForText(terminal, "Team_PR-watch", { full: false })
			await waitForText(terminal, "● waiting-for-approval", { full: false })
			trace.step("the selected run shows its configured stage and server status")
			terminal.keyPress("h")
			await waitForText(terminal, "Approval requested.", { full: false })
			terminal.keyEscape()
			await waitForText(terminal, "[c] Checks", { full: false })
			terminal.keyPress("c")
			await waitForText(terminal, "unit tests · passed", { full: false })
			terminal.keyEscape()
			await waitForText(terminal, "[v] Visits", { full: false })
			terminal.keyPress("v")
			await waitForText(terminal, "Passed  0", { full: false })
			await waitForText(terminal, "Content ID  1", { full: false })
			terminal.keyEscape()
			await waitForText(terminal, "[a] Approve", { full: false })
			terminal.keyPress("a")
			await waitForText(terminal, "Approve TASK-7?")
			await waitForText(terminal, "Commit  a1b2c3d4")
			terminal.keyEscape()
			await waitForText(terminal, "↑ ↓  Select", { full: false })
			terminal.keyPress("y")
			await waitForText(terminal, "[a] Approve", { full: false })
			expect(fixture.mcp.eventsOfType("tool_called").map((e) => e.name)).toEqual([
				"list_runs",
				"get_run",
				"get_step",
				"get_run",
			])
			terminal.keyPress("d")
			await waitForText(terminal, "Decline TASK-7?")
			await waitForText(terminal, "unit tests · passed")
			await waitForText(terminal, "Next stage  revise")
			terminal.keyPress("e")
			await waitForText(terminal, "Keep note", { full: false })
			terminal.write("fix tests")
			terminal.keyPress(Key.Enter)
			await waitForText(terminal, "Note  fix tests", { full: false })
			terminal.keyPress("y")
			await waitForText(terminal, "Recorded decline by reviewer", { full: false })
			await waitForText(terminal, "Note: fix tests", { full: false })
			trace.step("the receipt identifies the recorded decision, reviewer, time and note")
			terminal.keyPress("q")
			await waitForText(terminal, PROMPT_READY, { full: false })
			expect(fixture.mcp.eventsOfType("tool_called").map((e) => e.name)).toEqual([
				"list_runs",
				"get_run",
				"get_step",
				"get_run",
				"get_run",
				"decline_run",
				"get_run",
			])
			expect(chatRequests(fixture)).toHaveLength(0)
		},
	)
})
