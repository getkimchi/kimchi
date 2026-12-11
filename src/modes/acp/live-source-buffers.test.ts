import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { UserMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "vitest"
import { asSession, BaseFakeAgentSession } from "./__mocks__/fake-agent-session.js"
import { bufferUserSourceEcho, publishMatchingUserSourceEcho } from "./live-source-buffers.js"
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
