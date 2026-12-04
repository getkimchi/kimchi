import { expect, Key, test } from "@microsoft/tui-test"
import { viewText, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runMcpKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { mcpToolResult } from "./support/mcp-fixture.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("switch factory workflows in place, review an approval and confirm a decline with a note", async ({
	terminal,
}) => {
	const run = {
		id: "test-run",
		task: "TASK-7",
		factory: "testOrg",
		flow: "ship",
		stage: "Team_PR-watch",
		status: "waiting-for-approval",
		status_enum: "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL",
	}
	const other = {
		...run,
		id: "index-run",
		task: "TASK-3",
		flow: "index",
		stage: "scan",
		status: "running",
		status_enum: "FACTORY_RUN_STATUS_RUNNING",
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
							{ content: [], structuredContent: { runs: [run, other] } },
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
									work_stages: ["outline", run.stage, "publish"],
									stage_progress: [
										{ stage: "outline", state: "done", state_enum: "FACTORY_STAGE_STATE_DONE" },
										{ stage: run.stage, state: run.status, state_enum: "FACTORY_STAGE_STATE_WAITING_FOR_APPROVAL" },
										{ stage: "publish", state: "not-reached", state_enum: "FACTORY_STAGE_STATE_NOT_REACHED" },
										{ stage: "handoff", state: "not-reached", state_enum: "FACTORY_STAGE_STATE_NOT_REACHED" },
									],
									history: [{ kind: "approval-requested", sentence: "Approval requested." }],
									attempts: [
										{ stage: "outline", attempt: 1, state: "done", state_enum: "FACTORY_STAGE_STATE_DONE" },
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
							"get_run",
							{
								content: [],
								structuredContent: {
									...other,
									need: "",
									allowed_actions: [],
									work_stages: ["scan", "upload"],
									stage_progress: [{ stage: "scan", state: "running" }],
								},
							},
							{ run_id: other.id },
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
			await waitForText(terminal, "→  Full flow", { full: false })
			terminal.keyRight()
			await waitForText(terminal, "Current · Waiting for approval", { full: false })
			expect(viewText(terminal)).toContain("1 of 3 completed")
			expect(viewText(terminal)).toContain("◇ handoff")
			terminal.keyPress("j")
			await waitForText(terminal, "Current · Running", { full: false })
			expect(viewText(terminal)).toContain("index  /  TASK-3")
			expect(viewText(terminal)).toContain("upload")
			expect(viewText(terminal)).not.toContain("Team_PR-watch")
			terminal.keyPress("k")
			await waitForText(terminal, "Current · Waiting for approval", { full: false })
			terminal.keyLeft()
			await waitForText(terminal, "[h] History", { full: false })
			trace.step("full flow stays open across two run switches and returns to the selected run")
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
				"get_run",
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
				"get_run",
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
