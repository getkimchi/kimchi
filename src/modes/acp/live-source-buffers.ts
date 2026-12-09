import type { SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import type { KimchiDevMeta } from "./capabilities.js"
import { replayTimestampMeta } from "./replay-timestamps.js"
import type { SessionRecord } from "./session-record.js"

type SendNotification = (notification: SessionNotification) => void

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
	const index = entry.pendingUserSourceEchoes.findIndex(
		(pending) => pending.sourceText === userMessageText(message.content),
	)
	if (index < 0) return
	const [pending] = entry.pendingUserSourceEchoes.splice(index, 1)
	for (const notification of pending.notifications) {
		send({
			...notification,
			update: {
				...notification.update,
				...replayTimestampMeta({
					meta: (notification.update._meta ?? undefined) as KimchiDevMeta<Record<string, unknown>> | undefined,
					field: "sourceTimestamp",
					value: message.timestamp,
				}),
			},
		})
	}
}

/** Pair a terminal presentation with the first remaining source result for its provider id. */
export function publishMatchingTerminalToolUpdate(
	entry: SessionRecord,
	message: ToolResultMessage,
	send: SendNotification,
): void {
	if (message.role !== "toolResult") return
	const index = entry.pendingTerminalToolUpdates.findIndex((pending) => pending.piToolCallId === message.toolCallId)
	if (index < 0) return
	const [pending] = entry.pendingTerminalToolUpdates.splice(index, 1)
	const resultMeta = replayTimestampMeta({ field: "resultCreatedAt", value: message.timestamp })
	send({
		sessionId: entry.session.sessionId,
		update: {
			...pending.update,
			// Tool metadata (piToolCallId, bash-control targets) is flat;
			// compose the namespaced timestamp without replacing either side.
			_meta: { piToolCallId: pending.piToolCallId, ...pending.update._meta, ...resultMeta._meta },
		},
	})
}

/** A late child announcement folds its link into a not-yet-emitted terminal Agent result. */
export function addPendingTerminalAgentLink(
	entry: SessionRecord,
	toolCallId: string,
	content: ToolCallContent[] | undefined,
): boolean {
	const pending = entry.pendingTerminalToolUpdates.find(
		(candidate) => candidate.update.sessionUpdate === "tool_call_update" && candidate.update.toolCallId === toolCallId,
	)
	if (pending?.update.sessionUpdate !== "tool_call_update") return false
	pending.update = { ...pending.update, content }
	return true
}

/** Emit every unmatched presentation once, without inventing source time. */
export function drainPendingLiveSourceBuffers(entry: SessionRecord, send: SendNotification): void {
	const terminalUpdates = entry.pendingTerminalToolUpdates.splice(0)
	const userEchoes = entry.pendingUserSourceEchoes.splice(0)
	for (const pending of terminalUpdates) {
		send({ sessionId: entry.session.sessionId, update: pending.update })
	}
	for (const pending of userEchoes) {
		for (const notification of pending.notifications) send(notification)
	}
}

/** Closed records must never leak pending work into a same-id replacement. */
export function clearPendingLiveSourceBuffers(entry: SessionRecord): void {
	entry.pendingTerminalToolUpdates.length = 0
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
