import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent"
import { StreamDesanitizer } from "../../extensions/pii-redaction/stream-desanitizer.js"
import { vaultForSession } from "../../extensions/pii-redaction/vault.js"
import {
	type ModelAttribution,
	type ModelMeta,
	modelAttributionFrom,
	modelMetaFor,
	spreadModelMeta,
} from "./model-attribution.js"
import type { SessionRecord } from "./session-record.js"
import { sourceTimestampMeta } from "./source-timestamps.js"

type SendNotification = (notification: SessionNotification) => void

/**
 * Source time rides with model attribution, so it is sent only when attribution
 * is: on a text block's first chunk and when attribution changes. One
 * `kimchi.dev` object keeps a correction from dropping the time.
 */
function withSourceTimestamp(modelMeta: ModelMeta | undefined, timestamp: unknown) {
	return modelMeta && sourceTimestampMeta({ meta: modelMeta, field: "sourceTimestamp", value: timestamp })
}
type SessionEvent = Extract<AgentSessionEvent, { type: "message_update" }>
export type NoteTextBlock = (
	messageId: string,
	attribution: ModelAttribution | undefined,
	sourceTimestamp: unknown,
) => void

/** Forward one assistant text/thinking delta using session-level, not prompt-owned, state. */
export function forwardAssistantDelta(
	sessionId: string,
	entry: SessionRecord,
	event: SessionEvent,
	send: SendNotification,
	noteTextBlock?: NoteTextBlock,
): void {
	const ame = event.assistantMessageEvent
	if ((ame.type !== "text_delta" && ame.type !== "thinking_delta") || !ame.delta) return
	let messageId = entry.contentIndexToBlockId.get(ame.contentIndex)
	if (messageId === undefined) {
		messageId = `km.${entry.nextBlockId++}`
		entry.contentIndexToBlockId.set(ame.contentIndex, messageId)
	}
	// Artifact links attach to the turn's last text block id. Thinking ids
	// are never registered: a chunk on one renders as an empty agent message
	// on kind-keyed clients.
	if (ame.type === "text_delta") {
		noteTextBlock?.(
			messageId,
			event.message.role === "assistant" ? modelAttributionFrom(event.message) : undefined,
			event.message.timestamp,
		)
	}
	// Corrections use the final message if responseModel arrives mid-stream.
	const modelMeta =
		event.message.role === "assistant"
			? modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(event.message))
			: undefined
	send({
		sessionId,
		update: {
			sessionUpdate: ame.type === "text_delta" ? "agent_message_chunk" : "agent_thought_chunk",
			content: {
				type: "text",
				// The session file retains provider tokens; only client-facing text is substituted.
				text: pushText(sessionId, entry, ame.contentIndex, ame.delta),
			},
			messageId,
			_meta: ame.type === "text_delta" ? withSourceTimestamp(modelMeta, event.message.timestamp) : modelMeta,
		},
	})
	// Thinking is not restored at message_end and must not be emitted again from that path.
	if (ame.type === "text_delta") {
		const streamed = entry.streamedText.get(ame.contentIndex) ?? ""
		entry.streamedText.set(ame.contentIndex, streamed + ame.delta)
	}
}

/** Apply presentation-side token substitution to one streaming block. */
function pushText(sessionId: string, entry: SessionRecord, contentIndex: number, text: string): string {
	let desanitizer = entry.streamDesanitizers.get(contentIndex)
	if (!desanitizer) {
		const vault = vaultForSession(sessionId)
		if (!vault) return text
		desanitizer = new StreamDesanitizer(vault)
		entry.streamDesanitizers.set(contentIndex, desanitizer)
	}
	return desanitizer.push(text)
}

/** Flush a block's held token tail at block end. */
function flushText(entry: SessionRecord, contentIndex: number): string {
	const desanitizer = entry.streamDesanitizers.get(contentIndex)
	if (!desanitizer) return ""
	entry.streamDesanitizers.delete(contentIndex)
	return desanitizer.flush()
}

/** Drain thinking desanitizer tails without attributing an independent source time to thoughts. */
export function forwardThinkingTails(
	sessionId: string,
	entry: SessionRecord,
	msg: AssistantMessage,
	send: SendNotification,
): void {
	if (!Array.isArray(msg.content)) return
	for (const [index, block] of msg.content.entries()) {
		if (block.type !== "thinking") continue
		const tail = flushText(entry, index)
		if (!tail) continue
		let messageId = entry.contentIndexToBlockId.get(index)
		if (messageId === undefined) {
			messageId = `km.${entry.nextBlockId++}`
			entry.contentIndexToBlockId.set(index, messageId)
		}
		const modelMeta = modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(msg))
		send({
			sessionId,
			update: {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: tail },
				messageId,
				...spreadModelMeta(modelMeta),
			},
		})
	}
	// Dropped final blocks must not leave a desanitizer for the next turn's content indexes.
	for (const index of [...entry.streamDesanitizers.keys()]) flushText(entry, index)
}

/** Emit text retained or restored at message end, preserving its source request-start time and artifact target. */
export function forwardUnsentMessageText(
	sessionId: string,
	entry: SessionRecord,
	msg: AssistantMessage,
	send: SendNotification,
	noteTextBlock?: NoteTextBlock,
): void {
	if (!Array.isArray(msg.content)) return
	msg.content.forEach((block, index) => {
		if (block.type !== "text") return
		const streamed = entry.streamedText.get(index) ?? ""
		const unstreamed = block.text === streamed || (streamed && !block.text.startsWith(streamed))
		// Even an unstreamed-remainder block routes through the desanitizer.
		// Empty emission is suppressed below; a streamed block may retain a token tail.
		const substituted = unstreamed ? "" : pushText(sessionId, entry, index, block.text.slice(streamed.length))
		const emitted = substituted + flushText(entry, index)
		if (!emitted) return
		let messageId = entry.contentIndexToBlockId.get(index)
		if (messageId === undefined) {
			messageId = `km.${entry.nextBlockId++}`
			entry.contentIndexToBlockId.set(index, messageId)
		}
		noteTextBlock?.(messageId, modelAttributionFrom(msg), msg.timestamp)
		const modelMeta = modelMetaFor(entry.emittedModelMeta, messageId, modelAttributionFrom(msg))
		send({
			sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: emitted },
				messageId,
				_meta: withSourceTimestamp(modelMeta, msg.timestamp),
			},
		})
		entry.streamedText.set(index, block.text)
	})
}

/** Land model corrections only for message ids that already carried attribution. */
export function correctEmittedModelMeta(
	sessionId: string,
	entry: SessionRecord,
	msg: AssistantMessage,
	send: SendNotification,
): void {
	const authoritativeAttribution = modelAttributionFrom(msg)
	for (const [contentIndex, blockId] of entry.contentIndexToBlockId) {
		if (!entry.emittedModelMeta.has(blockId)) continue
		const modelMeta = modelMetaFor(entry.emittedModelMeta, blockId, authoritativeAttribution)
		if (modelMeta === undefined) continue
		// Use the same chunk kind as the block: a thinking correction must not
		// render an empty agent message on clients keyed by update kind.
		const blockKind = msg.content[contentIndex]?.type
		send({
			sessionId,
			update: {
				sessionUpdate: blockKind === "thinking" ? "agent_thought_chunk" : "agent_message_chunk",
				content: { type: "text", text: "" },
				messageId: blockId,
				_meta: blockKind === "thinking" ? modelMeta : withSourceTimestamp(modelMeta, msg.timestamp),
			},
		})
	}
}
