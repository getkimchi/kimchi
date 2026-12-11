import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { UserMessage } from "@earendil-works/pi-ai"
import { CAPABILITIES_KEY, kimchiDevMetaOf } from "./capabilities.js"
import type { SessionRecord } from "./session-record.js"
import { sourceTimestampPayload } from "./source-timestamps.js"

type SendNotification = (notification: SessionNotification) => void

type Meta = Record<string, unknown> | null | undefined

function kimchiDevPayloadOf(meta: Meta): object {
	const payload = meta?.[CAPABILITIES_KEY]
	return payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload : {}
}

/** Add the source time inside `kimchi.dev`, keeping sibling root keys and existing vendor fields. */
function withSourceTimestamp(meta: Meta, timestamp: object): Record<string, unknown> {
	return { ...meta, ...kimchiDevMetaOf({ ...kimchiDevPayloadOf(meta), ...timestamp }) }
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
	const timestamp = sourceTimestampPayload("sourceTimestamp", message.timestamp)
	for (const notification of pending.notifications) {
		if (timestamp === undefined) {
			send(notification)
			continue
		}
		const _meta = withSourceTimestamp(notification.update._meta, timestamp)
		send({ ...notification, update: { ...notification.update, _meta } })
	}
}

/** Release buffered user echoes whose source message never arrived, without a time. */
export function drainPendingLiveSourceBuffers(entry: SessionRecord, send: SendNotification): void {
	const userEchoes = entry.pendingUserSourceEchoes.splice(0)
	for (const pending of userEchoes) {
		for (const notification of pending.notifications) send(notification)
	}
}

/** Closed records must never leak pending work into a same-id replacement. */
export function clearPendingLiveSourceBuffers(entry: SessionRecord): void {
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
