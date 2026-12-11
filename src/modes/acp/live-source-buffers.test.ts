import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import {
	bufferUserSourceEcho,
	drainPendingLiveSourceBuffers,
	finishToolExecution,
	publishMatchingTerminalToolUpdate,
	publishMatchingUserSourceEcho,
	publishTerminalToolUpdate,
	resolveToolExecutionProgress,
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

function publishedToolUpdates(sends: SessionNotification[]): ToolCallUpdate[] {
	return sends.flatMap((notification) =>
		notification.update.sessionUpdate === "tool_call_update" ? [notification.update] : [],
	)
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

describe("live tool source correlation", () => {
	function end(
		record: SessionRecord,
		piToolCallId: string,
		text: string,
		sends: SessionNotification[],
		afterPublish?: (update: ToolCallUpdate) => void,
		options: { details?: unknown; extra?: Record<string, unknown>; terminalText?: string; toolName?: string } = {},
	): void {
		const finished = finishToolExecution(record, piToolCallId, "fallback")
		publishTerminalToolUpdate(
			record,
			piToolCallId,
			options.toolName ?? "bash",
			finished,
			{ content: [{ type: "text", text }], details: options.details ?? {}, ...options.extra },
			false,
			(acpToolCallId) => terminalUpdate(acpToolCallId, options.terminalText ?? text),
			(notification) => sends.push(notification),
			{ afterPublish },
		)
	}

	it("retains immediate completion and result times for sequential repeated ids", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		for (const [ordinal, text] of [
			[0, "first"],
			[1, "second"],
		] as const) {
			trackToolExecutionStart(record, "dup", `kt.bash.${ordinal}`, { command: text })
			end(record, "dup", text, sends)
		}
		expect(sends.map((notification) => notification.update)).toMatchObject([
			{ toolCallId: "kt.bash.0", content: [{ content: { text: "first" } }] },
			{ toolCallId: "kt.bash.1", content: [{ content: { text: "second" } }] },
		])

		sends.length = 0
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "first", 10), (notification) =>
			sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "second", 20), (notification) =>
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

	it.each([
		{ order: "FIFO", completion: ["first", "second"] },
		{ order: "LIFO", completion: ["second", "first"] },
	] as const)("defers overlapping $order ends, then correlates raw results in assistant source order", ({
		completion,
	}) => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0", { command: "first" })
		trackToolExecutionStart(record, "dup", "kt.bash.1", { command: "second" })
		for (const text of completion) end(record, "dup", text, sends)
		expect(sends).toEqual([])

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "first", 101), (notification) =>
			sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "second", 202), (notification) =>
			sends.push(notification),
		)

		expect(sends.map((notification) => notification.update)).toMatchObject([
			{ toolCallId: "kt.bash.0", status: "completed", content: [{ content: { text: "first" } }] },
			{ toolCallId: "kt.bash.0", _meta: { "kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.101Z" } } },
			{ toolCallId: "kt.bash.1", status: "completed", content: [{ content: { text: "second" } }] },
			{ toolCallId: "kt.bash.1", _meta: { "kimchi.dev": { resultCreatedAt: "1970-01-01T00:00:00.202Z" } } },
		])
		expect(record.activeToolExecutions).toEqual([])
		expect(record.pendingTerminalToolUpdates).toEqual([])
	})

	it("accepts structurally cloned identical results without using object identity", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		end(record, "dup", "same", sends)
		end(record, "dup", "same", sends)
		const first = sourceResult("dup", "same", 10)
		const second = sourceResult("dup", "same", 20)

		publishMatchingTerminalToolUpdate(record, structuredClone(first), (notification) => sends.push(notification))
		publishMatchingTerminalToolUpdate(record, structuredClone(second), (notification) => sends.push(notification))

		expect(publishedToolUpdates(sends).map((update) => update.toolCallId)).toEqual([
			"kt.bash.0",
			"kt.bash.0",
			"kt.bash.1",
			"kt.bash.1",
		])
	})

	it("uses unique source details for cloned content without relabeling the other raw result", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		end(record, "dup", "same", sends, undefined, { details: { token: "B" }, terminalText: "second" })
		end(record, "dup", "same", sends, undefined, { details: { token: "A" }, terminalText: "first" })

		publishMatchingTerminalToolUpdate(
			record,
			{ ...sourceResult("dup", "same", 10), details: { token: "A" } },
			(notification) => sends.push(notification),
		)
		publishMatchingTerminalToolUpdate(
			record,
			{ ...sourceResult("dup", "same", 20), details: { token: "B" } },
			(notification) => sends.push(notification),
		)

		expect(publishedToolUpdates(sends).filter((update) => update.status === "completed")).toMatchObject([
			{ toolCallId: "kt.bash.0", content: [{ content: { text: "first" } }] },
			{ toolCallId: "kt.bash.1", content: [{ content: { text: "second" } }] },
		])
	})

	it("leaves conflicting raw results pending when source fields cannot identify one", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		end(record, "dup", "same", sends, undefined, { extra: { private: "A" } })
		end(record, "dup", "same", sends, undefined, { extra: { private: "B" } })

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "same", 10), (notification) =>
			sends.push(notification),
		)
		expect(sends).toEqual([])
		expect(record.pendingTerminalToolUpdates).toHaveLength(2)
	})

	it("does not relabel a mismatched payload using source order alone, and drains it safely", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		end(record, "dup", "raw result", sends)

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "different source", 10), (notification) =>
			sends.push(notification),
		)
		expect(sends).toEqual([])
		expect(record.pendingTerminalToolUpdates).toHaveLength(1)
		drainPendingLiveSourceBuffers(record, (notification) => sends.push(notification))
		expect(sends).toEqual([])
		expect(record.pendingTerminalToolUpdates).toEqual([])
		expect(record.activeToolExecutions).toEqual([])
	})

	it("runs a deferred handoff action only with the correlated row", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		const published: string[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		trackToolExecutionStart(record, "dup", "kt.bash.1")
		end(record, "dup", "second", sends, (update) => published.push(update.toolCallId))
		end(record, "dup", "first", sends, (update) => published.push(update.toolCallId))
		expect(published).toEqual([])

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "first", 10), (notification) =>
			sends.push(notification),
		)
		expect(published).toEqual(["kt.bash.0"])
		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "second", 20), (notification) =>
			sends.push(notification),
		)
		expect(published).toEqual(["kt.bash.0", "kt.bash.1"])
		expect(publishedToolUpdates(sends).filter((update) => update.status === "completed")).toHaveLength(2)
	})

	it("routes progress by unique prepared args and suppresses indistinguishable input", () => {
		const record = liveRecord()
		trackToolExecutionStart(record, "dup", "kt.bash.0", { command: "first" })
		trackToolExecutionStart(record, "dup", "kt.bash.1", { command: "second" })
		expect(resolveToolExecutionProgress(record, "dup", { command: "first" })).toBe("kt.bash.0")
		expect(resolveToolExecutionProgress(record, "dup", { command: "second" })).toBe("kt.bash.1")
		expect(resolveToolExecutionProgress(record, "dup", { command: "missing" })).toBeUndefined()
		expect(resolveToolExecutionProgress(record, "other", {})).toBeUndefined()

		const identical = liveRecord()
		trackToolExecutionStart(identical, "dup", "kt.bash.0", { command: "same" })
		trackToolExecutionStart(identical, "dup", "kt.bash.1", { command: "same" })
		expect(resolveToolExecutionProgress(identical, "dup", { command: "same" })).toBeUndefined()
	})

	it("keeps parent and native-child source cursors and results isolated", () => {
		const parent = liveRecord("parent")
		const child = liveRecord("child")
		const sends: SessionNotification[] = []
		trackToolExecutionStart(parent, "dup", "kt.parent.0")
		trackToolExecutionStart(child, "dup", "kt.child.0")
		end(parent, "dup", "parent", sends)
		end(child, "dup", "child", sends)
		sends.length = 0

		publishMatchingTerminalToolUpdate(child, sourceResult("dup", "child", 20), (notification) =>
			sends.push(notification),
		)
		expect(
			sends.map((notification) => [notification.sessionId, publishedToolUpdates([notification])[0]?.toolCallId]),
		).toEqual([["child", "kt.child.0"]])
		expect(parent.pendingTerminalToolUpdates).toHaveLength(1)
	})

	it("skips a matched result patch when its source timestamp is invalid", () => {
		const record = liveRecord()
		const sends: SessionNotification[] = []
		trackToolExecutionStart(record, "dup", "kt.bash.0")
		end(record, "dup", "done", sends)
		sends.length = 0

		publishMatchingTerminalToolUpdate(record, sourceResult("dup", "done", Number.NaN), (notification) =>
			sends.push(notification),
		)
		expect(sends).toEqual([])
		expect(record.pendingTerminalToolUpdates).toEqual([])
	})
})
