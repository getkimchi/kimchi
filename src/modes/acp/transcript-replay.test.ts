import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import { describe, expect, it } from "vitest"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import { createProjectionSessionRecord, type SessionRecord } from "./session-record.js"
import { replayTranscript, stripAnsi, type TranscriptReplayHost } from "./transcript-replay.js"

describe("stripAnsi", () => {
	it("returns unchanged text when no ANSI escapes are present", () => {
		expect(stripAnsi("plain text")).toBe("plain text")
	})
	it("removes CSI sequences (color, dim, reset) without touching surrounding text", () => {
		expect(stripAnsi("\x1b[2mfoo\x1b[22m bar")).toBe("foo bar")
		expect(stripAnsi("\x1b[31mred\x1b[0m and \x1b[1mbold\x1b[0m")).toBe("red and bold")
	})
	it("leaves a stray ESC byte (no full sequence) untouched", () => {
		// Conservative scrub: only `\x1b[…<letter>` is dropped. A bare ESC
		// without a CSI body isn't styling and shouldn't be mangled.
		expect(stripAnsi("plain\x1bbody")).toBe("plain\x1bbody")
	})
})

function replayHost(record: SessionRecord, notifications: SessionNotification[]): TranscriptReplayHost {
	return {
		rootRecord: (sessionId) => (sessionId === record.session.sessionId ? record : undefined),
		send: (notification) => notifications.push(notification),
		allocateAcpToolCallId: (_record, _piToolCallId, toolName) => `kt.${toolName}.0`,
		displayText: (_sessionId, text) => text,
		displayArgs: (_sessionId, _toolName, args) => args,
		displayContent: <T>(_sessionId: string, content: T[] | undefined) => content,
		displayOptionalRecord: (_sessionId, value) => value,
		userMessageText: (content) => (typeof content === "string" ? content : ""),
		toolResultContent: () => [],
		wireSafeToolResult: (_toolName, result) =>
			result !== null && typeof result === "object" ? { ...result } : undefined,
		clientOptedIntoMcpOAuthTurn: () => false,
		presentToolCall: <T extends SessionUpdate>(_toolName: string, update: T) => update,
		agentContent: (_sessionId, _toolName, _piToolCallId, content) => content,
		stripAnsi,
	}
}

describe("background handoff replay", () => {
	it("omits the handoff timestamp when there is no persisted settle or live process hold", () => {
		const session = new BaseFakeAgentSession("unheld-handoff")
		const entries = [
			{
				type: "message",
				id: "assistant-1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00.000Z",
				message: {
					role: "assistant",
					provider: "test",
					model: "model",
					timestamp: 1,
					content: [{ type: "toolCall", id: "tc-handoff", name: "bash", arguments: { command: "sleep 900" } }],
				},
			},
			{
				type: "message",
				id: "result-1",
				parentId: "assistant-1",
				timestamp: "2024-01-01T00:00:01.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-handoff",
					toolName: "bash",
					content: [{ type: "text", text: "Command handed off; still running in the background." }],
					details: { handle: "h-gone", handoff: true, exited: false, exitCode: null },
					isError: false,
					timestamp: 1_700_000_000_123,
				},
			},
		]
		session.sessionManager.getBranch = () => entries as never
		const record = createProjectionSessionRecord(asSession(session), "/tmp", "parent", "replay")
		const notifications: SessionNotification[] = []

		replayTranscript(asSession(session), record, replayHost(record, notifications))

		const terminal = notifications.find(
			(notification) =>
				notification.update.sessionUpdate === "tool_call_update" && notification.update.status === "completed",
		)
		expect(terminal?.update).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "kt.bash.0",
			status: "completed",
			_meta: { piToolCallId: "tc-handoff" },
			rawOutput: { details: { handle: "h-gone", exitCode: null } },
		})
		expect(terminal?.update._meta?.["kimchi.dev"]).toBeUndefined()
		expect(record.heldBackgroundToolCalls).toHaveLength(0)
	})
})
