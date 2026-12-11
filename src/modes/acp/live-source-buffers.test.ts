import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import {
	bufferUserSourceEcho,
	drainPendingLiveSourceBuffers,
	markToolExecutionEnd,
	publishMatchingUserSourceEcho,
	publishToolResultTimestamp,
	trackToolExecutionStart,
} from "./live-source-buffers.js"
import { createProjectionSessionRecord, type SessionRecord } from "./session-record.js"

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

function resultPatches(sends: SessionNotification[]): { toolCallId: string; meta: unknown }[] {
	return sends.flatMap((notification) =>
		notification.update.sessionUpdate === "tool_call_update"
			? [{ toolCallId: notification.update.toolCallId, meta: notification.update._meta }]
			: [],
	)
}

function resultMeta(piToolCallId: string, timestamp: number): Record<string, unknown> {
	return { piToolCallId, "kimchi.dev": { resultCreatedAt: new Date(timestamp).toISOString() } }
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
			piToolCallId: "tool-call-ref",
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
						piToolCallId: "tool-call-ref",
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

describe("live tool result timestamps", () => {
	function publish(record: SessionRecord, message: ToolResultMessage, sends: SessionNotification[]): void {
		publishToolResultTimestamp(record, message, (notification) => sends.push(notification))
	}

	it("patches each sequential repeated-id row with its own result time", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		markToolExecutionEnd(record, "dup", true)
		publish(record, sourceResult("dup", "first", 10), sends)
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		markToolExecutionEnd(record, "dup", true)
		publish(record, sourceResult("dup", "second", 20), sends)

		expect(resultPatches(sends)).toEqual([
			{ toolCallId: "kt.bash.0", meta: resultMeta("dup", 10) },
			{ toolCallId: "kt.bash.1", meta: resultMeta("dup", 20) },
		])
		expect(record.pendingToolResultTimes.size).toBe(0)
	})

	it("pairs parallel results with their start-order rows regardless of completion order", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "a", "kt.bash.0")
		trackToolExecutionStart(record, "b", "kt.bash.1")
		markToolExecutionEnd(record, "b", true)
		markToolExecutionEnd(record, "a", true)
		publish(record, sourceResult("a", "a", 10), sends)
		publish(record, sourceResult("b", "b", 20), sends)

		expect(resultPatches(sends)).toEqual([
			{ toolCallId: "kt.bash.0", meta: resultMeta("a", 10) },
			{ toolCallId: "kt.bash.1", meta: resultMeta("b", 20) },
		])
	})

	it("omits result times for overlapping invocations that share a provider id", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		markToolExecutionEnd(record, "dup", true)
		markToolExecutionEnd(record, "dup", true)
		publish(record, sourceResult("dup", "first", 10), sends)
		publish(record, sourceResult("dup", "second", 20), sends)

		expect(sends).toEqual([])
		expect(record.pendingToolResultTimes.size).toBe(0)
	})

	it("consumes timeless results without patching their rows", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "handoff", "kt.bash.0")
		markToolExecutionEnd(record, "handoff", false)
		publish(record, sourceResult("handoff", "running", 10), sends)
		trackToolExecutionStart(record, "invalid", "kt.bash.1")
		markToolExecutionEnd(record, "invalid", true)
		publish(record, sourceResult("invalid", "done", Number.NaN), sends)

		expect(sends).toEqual([])
		expect(record.pendingToolResultTimes.size).toBe(0)
	})

	it("ignores unknown results and drops pending associations at a drain", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		publish(record, sourceResult("unknown", "early", 10), sends)
		trackToolExecutionStart(record, "orphan", "kt.bash.0")
		markToolExecutionEnd(record, "orphan", true)
		drainPendingLiveSourceBuffers(record, (notification) => sends.push(notification))
		publish(record, sourceResult("orphan", "late", 20), sends)

		expect(sends).toEqual([])
		expect(record.pendingToolResultTimes.size).toBe(0)
	})
})
