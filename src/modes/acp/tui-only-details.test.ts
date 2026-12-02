import type { AgentContext, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { asSession } from "./__mocks__/fake-agent-session.js"
import { RecordingFakeAgentSession } from "./__mocks__/recording-agent-session.js"
import { ReplayFakeSession } from "./__mocks__/replay-agent-session.js"
import { KimchiAcpAgent } from "./server.js"

// TUI-only `details` fields must not change rawOutput for a client that
// negotiated nothing, live or on replay.

function recordingConn(): { conn: AgentContext; updates: SessionNotification[] } {
	const updates: SessionNotification[] = []
	const conn = {
		notify: async (method: string, params: unknown) => {
			if (method === "session/update") updates.push(params as SessionNotification)
		},
		request: async () => ({}),
	} as unknown as AgentContext
	return { conn, updates }
}

const ARGS = { agent_id: "agent-1", wait: true }
const DETAILS = {
	agentId: "agent-1",
	displayName: "Worker",
	description: "long task",
	status: "running",
	toolUses: 0,
	bodyText: "Wait cancelled.",
	waitCancelled: true,
}
const RESULT = { content: [{ type: "text", text: "Agent: agent-1\nWait cancelled." }], details: DETAILS }

type RawOutput = { details?: Record<string, unknown> }

function finalRawOutput(updates: SessionNotification[]): RawOutput | undefined {
	const final = updates
		.map(({ update }) => update)
		.filter((u) => u.sessionUpdate === "tool_call_update" && !!(u as { rawOutput?: unknown }).rawOutput)
		.at(-1) as { rawOutput?: RawOutput } | undefined
	return final?.rawOutput
}

function rawOutputDetails(updates: SessionNotification[]): Record<string, unknown> | undefined {
	return finalRawOutput(updates)?.details
}

async function liveRawOutput(
	toolName: string,
	result: { content: unknown[]; details?: Record<string, unknown> },
): Promise<RawOutput | undefined> {
	const fake = new RecordingFakeAgentSession("live-session")
	const { conn, updates } = recordingConn()
	const agent = new KimchiAcpAgent(conn, {
		extensionFactories: [],
		agentDir: "/tmp/fake-agent-dir",
		sessionFactory: async () => asSession(fake),
	})
	await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
	const { sessionId } = await agent.newSession({ cwd: "/tmp", mcpServers: [] })
	const message = {
		role: "assistant",
		content: [{ type: "toolCall", id: "tc-1", name: toolName, arguments: ARGS }],
		api: "test",
		provider: "test",
		model: "test-model",
		stopReason: "toolUse",
		timestamp: Date.now(),
	}
	fake.prompt = async () => {
		fake.emit({ type: "agent_start" } as AgentSessionEvent)
		fake.emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName, args: ARGS } as AgentSessionEvent)
		fake.emit({
			type: "tool_execution_end",
			toolCallId: "tc-1",
			toolName,
			result,
			isError: false,
		} as AgentSessionEvent)
		fake.emit({ type: "message_end", message } as unknown as AgentSessionEvent)
		fake.emit({ type: "agent_end", messages: [], willRetry: false } as unknown as AgentSessionEvent)
		fake.emit({ type: "agent_settled" } as AgentSessionEvent)
	}
	await agent.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] })
	return finalRawOutput(updates)
}

async function liveRawOutputDetails(
	toolName: string,
	result: { content: unknown[]; details?: Record<string, unknown> },
): Promise<Record<string, unknown> | undefined> {
	return (await liveRawOutput(toolName, result))?.details
}

describe("TUI-only details on the ACP wire", () => {
	it("live: unnegotiated client does not see details.waitCancelled in rawOutput", async () => {
		const details = await liveRawOutputDetails("get_subagent_result", RESULT)
		expect(details).toMatchObject({ agentId: "agent-1", status: "running" })
		expect(details).not.toHaveProperty("waitCancelled")
	})

	it("another tool keeps a waitCancelled details field", async () => {
		const details = await liveRawOutputDetails("other_tool", { content: RESULT.content, details: DETAILS })
		expect(details).toHaveProperty("waitCancelled", true)
	})

	it("codemode still drops contextReduction", async () => {
		const details = await liveRawOutputDetails("codemode", {
			content: RESULT.content,
			details: { ok: true, contextReduction: { saved: 1 } },
		})
		expect(details).toEqual({ ok: true })
	})

	it("keeps details that have no hidden key, including an empty object", async () => {
		const empty = await liveRawOutputDetails("get_subagent_result", { content: RESULT.content, details: {} })
		expect(empty).toEqual({})
		const plain = await liveRawOutputDetails("codemode", { content: RESULT.content, details: { ok: true } })
		expect(plain).toEqual({ ok: true })
	})

	it("drops details entirely when only a hidden field was in it", async () => {
		const rawOutput = await liveRawOutput("get_subagent_result", {
			content: RESULT.content,
			details: { waitCancelled: true },
		})
		expect(rawOutput).toBeDefined()
		expect(rawOutput).not.toHaveProperty("details")
	})

	it("replay: unnegotiated client does not see details.waitCancelled in rawOutput", async () => {
		const loaded = new ReplayFakeSession("replay-session")
		loaded.entries = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-02T00:00:00Z",
				message: { role: "user", content: "wait for it", timestamp: 0 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-12-02T00:00:01Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-wait", name: "get_subagent_result", arguments: ARGS }],
					api: "test",
					provider: "test",
					model: "test-model",
					stopReason: "toolUse",
					timestamp: 0,
				},
			},
			{
				type: "message",
				id: "tr1",
				parentId: "a1",
				timestamp: "2026-12-02T00:00:02Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-wait",
					toolName: "get_subagent_result",
					content: RESULT.content,
					details: DETAILS,
					isError: false,
					timestamp: 0,
				},
			},
		]
		const { conn, updates } = recordingConn()
		const agent = new KimchiAcpAgent(conn, {
			extensionFactories: [],
			agentDir: "/tmp/fake-agent-dir",
			sessionFactory: async () => asSession(new RecordingFakeAgentSession("unused")),
			sessionLoader: async () => asSession(loaded),
		})
		await agent.initialize({ protocolVersion: 1, clientCapabilities: {} })
		await agent.loadSession({ sessionId: loaded.sessionId, cwd: "/tmp", mcpServers: [] })

		const details = rawOutputDetails(updates)
		expect(details).toMatchObject({ agentId: "agent-1", status: "running" })
		expect(details).not.toHaveProperty("waitCancelled")
	})
})
