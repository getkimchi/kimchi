import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import {
	bufferUserSourceEcho,
	finishToolExecution,
	publishMatchingTerminalToolUpdate,
	publishMatchingUserSourceEcho,
	publishTerminalToolUpdate,
	trackToolExecutionStart,
} from "./live-source-buffers.js"
import { createProjectionSessionRecord, type SessionRecord } from "./session-record.js"

type ToolCallUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>

function liveRecord(id = "live-source-buffers"): SessionRecord {
	return createProjectionSessionRecord(asSession(new BaseFakeAgentSession(id)), "/tmp", "parent")
}

function userEcho(text: string, meta?: Record<string, unknown>): SessionNotification {
	return {
		sessionId: "live-source-buffers",
		update: {
			sessionUpdate: "user_message_chunk",
			content: { type: "text", text },
			_meta: meta,
		},
	}
}

function userMessage(text: string, timestamp: number): UserMessage {
	return { role: "user", content: text, timestamp }
}

function terminalUpdate(toolCallId: string, text: string): ToolCallUpdate {
	return {
		sessionUpdate: "tool_call_update",
		toolCallId,
		status: "completed",
		content: [{ type: "content", content: { type: "text", text } }],
		_meta: { piToolCallId: "dup", preserved: true },
	}
}

function sourceResult(toolCallId: string, text: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text }],
		details: {},
		isError: false,
		timestamp,
	}
}

describe("publishMatchingUserSourceEcho", () => {
	it("preserves sibling root metadata and existing Kimchi vendor fields", () => {
		const record = liveRecord()
		const sent: SessionNotification[] = []
		const original = userEcho("queued", {
			"example.com/echo": { retained: true },
			extensionKey: "root-value",
			"kimchi.dev": { modelId: "provider/model", requestedModelId: "provider/requested", custom: 42 },
		})
		bufferUserSourceEcho(record, "queued", [original])

		publishMatchingUserSourceEcho(record, userMessage("queued", 0), (notification) => sent.push(notification))

		expect(sent).toEqual([
			{
				...original,
				update: {
					...original.update,
					_meta: {
						"example.com/echo": { retained: true },
						extensionKey: "root-value",
						"kimchi.dev": {
							modelId: "provider/model",
							requestedModelId: "provider/requested",
							custom: 42,
							sourceTimestamp: "1970-01-01T00:00:00.000Z",
						},
					},
				},
			},
		])
	})

	it("does not create an empty Kimchi namespace for an invalid source time", () => {
		const record = liveRecord()
		const sent: SessionNotification[] = []
		const original = userEcho("queued", { "example.com/echo": { retained: true } })
		bufferUserSourceEcho(record, "queued", [original])

		publishMatchingUserSourceEcho(record, userMessage("queued", Number.NaN), (notification) => sent.push(notification))

		expect(sent).toEqual([original])
		expect(sent[0]?.update._meta).not.toHaveProperty("kimchi.dev")
	})
})

describe("live tool source correlation", () => {
	it("marks overlapping repeated provider ids as ambiguous and emits no invented result times", () => {
		const record = liveRecord()
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")

		const sends: SessionNotification[] = []
		for (const [acpToolCallId, text] of [
			["kt.bash.1", "second terminal"],
			["kt.bash.0", "first terminal"],
		] as const) {
			const finished = finishToolExecution(record, "dup", "fallback")
			expect(finished).toEqual({ acpToolCallId, ordinal: undefined })
			publishTerminalToolUpdate(record, "dup", finished.ordinal, terminalUpdate(acpToolCallId, text), (notification) =>
				sends.push(notification),
			)
		}
		expect(sends.map((notification) => notification.update)).toMatchObject([
			{ toolCallId: "kt.bash.1", status: "completed" },
			{ toolCallId: "kt.bash.0", status: "completed" },
		])

		sends.length = 0
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "first result", 101), (notification) =>
			sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "second result", 202), (notification) =>
			sends.push(notification),
		)

		expect(sends).toEqual([])
		expect(record.nextToolResultOrdinals.get("dup")).toBe(2)
	})

	it("retains ordinals, immediate completion order, and result times for sequential repeated ids", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		for (const [ordinal, text] of [
			[0, "first"],
			[1, "second"],
		] as const) {
			const acpToolCallId = `kt.bash.${ordinal}`
			trackToolExecutionStart(record, "dup", acpToolCallId)
			const finished = finishToolExecution(record, "dup", "fallback")
			expect(finished).toEqual({ acpToolCallId, ordinal })
			publishTerminalToolUpdate(record, "dup", finished.ordinal, terminalUpdate(acpToolCallId, text), (notification) =>
				sends.push(notification),
			)
		}
		expect(sends.map((notification) => notification.update)).toMatchObject([
			{ toolCallId: "kt.bash.0", content: [{ content: { text: "first" } }] },
			{ toolCallId: "kt.bash.1", content: [{ content: { text: "second" } }] },
		])

		sends.length = 0
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "first result", 10), (notification) =>
			sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "second result", 20), (notification) =>
			sends.push(notification),
		)

		expect(sends.map((notification) => notification.update)).toEqual([
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "kt.bash.0",
				_meta: {
					piToolCallId: "dup",
					preserved: true,
					"kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.010Z" },
				},
			},
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "kt.bash.1",
				_meta: {
					piToolCallId: "dup",
					preserved: true,
					"kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.020Z" },
				},
			},
		])
	})

	it("keeps distinct provider ids independently matched", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		for (const [piToolCallId, acpToolCallId] of [
			["first", "kt.bash.0"],
			["second", "kt.bash.1"],
		] as const) {
			trackToolExecutionStart(record, piToolCallId, acpToolCallId)
			const finished = finishToolExecution(record, piToolCallId, "fallback")
			publishTerminalToolUpdate(
				record,
				piToolCallId,
				finished.ordinal,
				terminalUpdate(acpToolCallId, piToolCallId),
				(notification) => sends.push(notification),
			)
		}
		sends.length = 0

		publishMatchingTerminalToolUpdate(record, sourceResult("second", "second result", 20), (notification) =>
			sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(record, sourceResult("first", "first result", 10), (notification) =>
			sends.push(notification),
		)

		expect(sends.map((notification) => notification.update)).toMatchObject([
			{ toolCallId: "kt.bash.1", _meta: { "kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.020Z" } } },
			{ toolCallId: "kt.bash.0", _meta: { "kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.010Z" } } },
		])
	})

	it("skips a matched result patch when its source timestamp is invalid", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		const finished = finishToolExecution(record, "dup", "fallback")
		publishTerminalToolUpdate(record, "dup", finished.ordinal, terminalUpdate("kt.bash.0", "done"), (notification) =>
			sends.push(notification),
		)
		sends.length = 0

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "done", Number.NaN), (notification) =>
			sends.push(notification),
		)

		expect(sends).toEqual([])
		expect(record.pendingTerminalToolUpdates).toEqual([])
	})
})
