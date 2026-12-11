import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import { CAPABILITIES_KEY, kimchiDevMetaOf } from "./capabilities.js"
import type { SessionRecord } from "./session-record.js"
import { sourceTimestampMeta, sourceTimestampPayload } from "./source-timestamps.js"

type SendNotification = (notification: SessionNotification) => void

function kimchiDevPayloadOf(meta: Record<string, unknown> | null | undefined): object {
	const payload = meta?.[CAPABILITIES_KEY]
	return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {}
}

/** Buffer one consumed queue projection until Pi emits its source user message. */
export function bufferUserSourceEcho(
	entry: SessionRecord,
	sourceText: string,
	notifications: SessionNotification[],
): void {
	entry.pendingUserSourceEchoes.push({ sourceText, notifications })
}

/** Resolve only the queue entry whose original source text matches exactly. */
export function publishMatchingUserSourceEcho(
	entry: SessionRecord,
	message: UserMessage,
	send: SendNotification,
): void {
	const sourceText = userMessageText(message.content)
	const index = entry.pendingUserSourceEchoes.findIndex((pending) => pending.sourceText === sourceText)
	if (index < 0) return
	const [pending] = entry.pendingUserSourceEchoes.splice(index, 1)
	for (const notification of pending.notifications) {
		const rootMeta = notification.update._meta
		const timestamp = sourceTimestampPayload("sourceTimestamp", message.timestamp)
		send({
			...notification,
			update: {
				...notification.update,
				_meta:
					timestamp === undefined
						? rootMeta
						: {
								...rootMeta,
								...kimchiDevMetaOf({ ...kimchiDevPayloadOf(rootMeta), ...timestamp }),
							},
			},
		})
	}
}

/** Start a fresh run; result-time associations never cross a run boundary. */
export function beginLiveToolRun(entry: SessionRecord): void {
	entry.pendingToolResultTimes.clear()
}

/**
 * Record a started invocation's ACP row. Pi emits ToolResultMessages in start
 * order (sequential and parallel execution alike), so the head of a provider
 * id's queue owns that id's next source result. A second invocation starting
 * while one with the same provider id is still open makes every such entry
 * ambiguous: completion order carries no start identity, so none gets a time.
 */
export function trackToolExecutionStart(entry: SessionRecord, piToolCallId: string, acpToolCallId: string): void {
	const queue = entry.pendingToolResultTimes.get(piToolCallId) ?? []
	const overlapping = queue.some((pending) => !pending.ended)
	if (overlapping) for (const pending of queue) pending.ambiguous = true
	queue.push({ acpToolCallId, ended: false, stamp: false, ambiguous: overlapping })
	entry.pendingToolResultTimes.set(piToolCallId, queue)
}

/**
 * Close the open invocation for this provider id. `stamp` is false for results
 * without a terminal ToolResultMessage time of their own (background handoffs,
 * nested calls). Ambiguous entries never receive a time, whichever one ends.
 */
export function markToolExecutionEnd(entry: SessionRecord, piToolCallId: string, stamp: boolean): void {
	const open = entry.pendingToolResultTimes.get(piToolCallId)?.find((pending) => !pending.ended)
	if (!open) return
	open.ended = true
	open.stamp = stamp && !open.ambiguous
}

/** Patch the already-published terminal row with its source ToolResultMessage time. */
export function publishToolResultTimestamp(
	entry: SessionRecord,
	message: ToolResultMessage,
	send: SendNotification,
): void {
	const queue = entry.pendingToolResultTimes.get(message.toolCallId)
	const pending = queue?.shift()
	if (queue?.length === 0) entry.pendingToolResultTimes.delete(message.toolCallId)
	if (!pending?.ended || !pending.stamp) return
	const resultMeta = sourceTimestampMeta({ field: "resultCreatedAt", value: message.timestamp })
	if (resultMeta === undefined) return
	send({
		sessionId: entry.session.sessionId,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: pending.acpToolCallId,
			// Omission preserves the terminal content/status/rawInput/rawOutput.
			_meta: { piToolCallId: message.toolCallId, ...resultMeta },
		},
	})
}

/** Drop unmatched result-time associations and release buffered user echoes without a time. */
export function drainPendingLiveSourceBuffers(entry: SessionRecord, send: SendNotification): void {
	entry.pendingToolResultTimes.clear()
	const userEchoes = entry.pendingUserSourceEchoes.splice(0)
	for (const pending of userEchoes) {
		for (const notification of pending.notifications) send(notification)
	}
}

/** Closed records must never leak pending work into a same-id replacement. */
export function clearPendingLiveSourceBuffers(entry: SessionRecord): void {
	entry.pendingToolResultTimes.clear()
	entry.pendingUserSourceEchoes.length = 0
}

// UserMessage.content is `string | (TextContent | ImageContent)[]` per pi-ai
// types. Replay only surfaces text — Zed has no UX surface for historical
// image attachments, and the prompt capabilities advertise image: false so a
// future replay path that emits historical images would also need to flip
// that flag.
export function userMessageText(content: unknown): string {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	const parts: string[] = []
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text
			if (typeof text === "string") parts.push(text)
		}
	}
	return parts.join("")
}
