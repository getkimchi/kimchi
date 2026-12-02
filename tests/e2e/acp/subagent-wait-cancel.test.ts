// ACP integration: session/cancel while get_subagent_result waits on a
// running background agent. The tool marks the result with the TUI-only
// details.waitCancelled flag. A client that negotiated nothing must see the
// legacy rawOutput shape, both live and when the session is loaded again.

import { readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import type * as acp from "@agentclientprotocol/sdk"
import type { PromptResponse } from "@agentclientprotocol/sdk/unstable"
import { afterEach, describe, expect, it } from "vitest"
import type { FakeResponseRequest } from "../tui/support/fake-openai-server.js"
import { type AcpFixture, PROMPT_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, waitForSessionUpdate } from "./support/scenarios.js"

const PARENT_REQUEST = "Start a background agent and wait for its result."
const CHILD_TASK = "Investigate the slow fixture and report back."

type ToolCall = Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" }>
type ToolCallUpdate = Extract<acp.SessionUpdate, { sessionUpdate: "tool_call_update" }>

function messagesOf(request: FakeResponseRequest): Array<{ role?: unknown }> {
	const body = request.body
	if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) return []
	return body.messages
}

// The tools check keeps the title namer away from the parent scripts. The
// request text keeps the child's own turns away from them.
function isParentTurn(request: FakeResponseRequest): boolean {
	const body = request.body
	return !!body && typeof body === "object" && "tools" in body && JSON.stringify(body).includes(PARENT_REQUEST)
}

const hasToolResult = (request: FakeResponseRequest) => messagesOf(request).some((m) => m.role === "tool")

// Match on the input, not the display title, which may change.
function isWaitCall(update: acp.SessionUpdate): update is ToolCall {
	if (update.sessionUpdate !== "tool_call") return false
	const input = update.rawInput
	return !!input && typeof input === "object" && "agent_id" in input && "wait" in input && input.wait === true
}

function waitCallId(fixture: AcpFixture, startIndex = 0): string {
	const call = fixture.client.sessionUpdates
		.slice(startIndex)
		.map(({ update }) => update)
		.find(isWaitCall)
	if (!call) throw new Error("no get_subagent_result tool call was sent")
	return call.toolCallId
}

function waitRawOutput(fixture: AcpFixture, startIndex = 0): ToolCallUpdate["rawOutput"] {
	const toolCallId = waitCallId(fixture, startIndex)
	const updates = fixture.client.sessionUpdates.slice(startIndex).map(({ update }) => update)
	const match = updates.find(
		(update): update is ToolCallUpdate =>
			update.sessionUpdate === "tool_call_update" && update.toolCallId === toolCallId && !!update.rawOutput,
	)
	if (!match) throw new Error(`no get_subagent_result rawOutput: ${JSON.stringify(updates)}`)
	return match.rawOutput
}

// The stored tool result, so the replay check cannot pass when there was nothing to strip.
function storedWaitDetails(homeDir: string, sessionId: string): Record<string, unknown> | undefined {
	const sessionsDir = join(homeDir, ".config", "kimchi", "harness", "sessions")
	const file = readdirSync(sessionsDir, { recursive: true, encoding: "utf8" }).find((name) =>
		name.endsWith(`_${sessionId}.jsonl`),
	)
	if (!file) throw new Error(`no session file for ${sessionId} under ${sessionsDir}`)
	for (const line of readFileSync(join(sessionsDir, file), "utf8").split("\n")) {
		if (!line.trim()) continue
		const entry = JSON.parse(line)
		const message = entry?.type === "message" ? entry.message : undefined
		if (message?.role === "toolResult" && message.toolName === "get_subagent_result") return message.details
	}
	throw new Error(`no stored get_subagent_result result in ${file}`)
}

describe("ACP integration: cancelled get_subagent_result wait", () => {
	const fixtures: AcpFixture[] = []
	const directories: string[] = []

	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.stop()
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
	})

	it(
		"keeps waitCancelled out of rawOutput live and on a cold replay",
		async () => {
			const first = await startAcpFixture({
				artifactName: "subagent-wait-cancel",
				keepDirsOnStop: true,
				responses: [
					{
						match: (req) => isParentTurn(req) && !hasToolResult(req),
						toolCalls: [
							{
								function: {
									name: "Agent",
									arguments: JSON.stringify({
										prompt: CHILD_TASK,
										description: "slow investigation",
										subagent_type: "general-purpose",
										run_in_background: true,
									}),
								},
							},
						],
					},
					{
						match: (req) => isParentTurn(req) && hasToolResult(req),
						toolCalls: [
							{
								function: {
									name: "get_subagent_result",
									arguments: JSON.stringify({ agent_id: "__AGENT_ID__", wait: true }),
								},
							},
						],
					},
					// The child stalls until the harness closes the connection, so it
					// is still running when the wait is cancelled.
					{
						forSubagent: true,
						match: (req) => JSON.stringify(req.body ?? {}).includes(CHILD_TASK),
						thinking: ["looking"],
						stallAfterThinking: true,
					},
				],
			})
			fixtures.push(first)
			directories.push(first.homeDir, first.workDir)

			const sessionId = await newSession(first, first.workDir)
			const promptPromise: Promise<PromptResponse> = first.conn.request("session/prompt", {
				sessionId,
				prompt: [{ type: "text", text: PARENT_REQUEST }],
			})
			// If a wait below times out, report that error, not a later rejection from stop().
			promptPromise.catch(() => {})

			// Cancel only once the wait tool is executing, so the real abort path runs.
			await waitForSessionUpdate(first, sessionId, isWaitCall)
			const toolCallId = waitCallId(first)
			await waitForSessionUpdate(
				first,
				sessionId,
				(u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === toolCallId && u.status === "in_progress",
			)
			await first.conn.notify("session/cancel", { sessionId })
			expect((await promptPromise).stopReason).toBe("cancelled")

			const live = waitRawOutput(first)
			expect(JSON.stringify(live)).toContain("Wait cancelled")
			expect(live?.details).toMatchObject({ status: "running", description: "slow investigation" })
			expect(live?.details).toHaveProperty("agentId")
			expect(live?.details).not.toHaveProperty("waitCancelled")

			await first.stop()
			fixtures.splice(fixtures.indexOf(first), 1)
			expect(storedWaitDetails(first.homeDir, sessionId)).toHaveProperty("waitCancelled", true)

			// A fresh process, so the replay does not depend on the still-running child.
			const second = await startAcpFixture({
				artifactName: "subagent-wait-cancel-replay",
				homeDirOverride: first.homeDir,
				workDirOverride: first.workDir,
				responses: [],
			})
			fixtures.push(second)
			await second.conn.request("session/load", { sessionId, cwd: second.workDir, mcpServers: [] })
			const replay = waitRawOutput(second)
			expect(replay?.details).not.toHaveProperty("waitCancelled")
			expect(replay?.details).toEqual(live?.details)
		},
		PROMPT_TIMEOUT_MS + 40_000,
	)
})
