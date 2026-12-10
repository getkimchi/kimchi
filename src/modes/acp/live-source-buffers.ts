import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk/unstable"
import type { ToolResultMessage, UserMessage } from "@earendil-works/pi-ai"
import { CAPABILITIES_KEY, kimchiDevMetaOf } from "./capabilities.js"
import type { SessionRecord } from "./session-record.js"
import { sourceTimestampMeta, sourceTimestampPayload } from "./source-timestamps.js"

type SendNotification = (notification: SessionNotification) => void
type ToolCallUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>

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
	const index = entry.pendingUserSourceEchoes.findIndex(
		(pending) => pending.sourceText === userMessageText(message.content),
	)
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

/** Start a fresh assistant-result ordinal namespace; old unmatched work cannot cross a run boundary. */
export function beginLiveToolRun(entry: SessionRecord): void {
	entry.activeToolExecutions.length = 0
	entry.nextToolExecutionOrdinals.clear()
	entry.nextToolResultOrdinals.clear()
	entry.pendingTerminalToolUpdates.length = 0
}

export function hasActiveToolExecution(entry: SessionRecord, piToolCallId: string): boolean {
	return entry.activeToolExecutions.some((execution) => execution.piToolCallId === piToolCallId)
}

/** Retain an ordinal only while no overlapping same-id execution makes its identity ambiguous. */
export function trackToolExecutionStart(entry: SessionRecord, piToolCallId: string, acpToolCallId: string): void {
	const ordinal = entry.nextToolExecutionOrdinals.get(piToolCallId) ?? 0
	entry.nextToolExecutionOrdinals.set(piToolCallId, ordinal + 1)
	const overlapping = entry.activeToolExecutions.filter((execution) => execution.piToolCallId === piToolCallId)
	for (const execution of overlapping) execution.ordinal = undefined
	entry.activeToolExecutions.push({
		piToolCallId,
		acpToolCallId,
		ordinal: overlapping.length === 0 ? ordinal : undefined,
	})
}

/** Preserve terminal ID/content mapping; an overlapping ordinal never claims execution identity. */
export function finishToolExecution(
	entry: SessionRecord,
	piToolCallId: string,
	fallbackAcpToolCallId: string,
): { acpToolCallId: string; ordinal: number | undefined } {
	const index = entry.activeToolExecutions.findLastIndex((execution) => execution.piToolCallId === piToolCallId)
	if (index < 0) return { acpToolCallId: fallbackAcpToolCallId, ordinal: undefined }
	const [execution] = entry.activeToolExecutions.splice(index, 1)
	return { acpToolCallId: execution.acpToolCallId, ordinal: execution.ordinal }
}

export function activeAcpToolCallId(entry: SessionRecord, piToolCallId: string): string | undefined {
	return entry.activeToolExecutions.findLast((execution) => execution.piToolCallId === piToolCallId)?.acpToolCallId
}

/** Emit finality in execution-end order, retaining only the later source-time association. */
export function publishTerminalToolUpdate(
	entry: SessionRecord,
	piToolCallId: string,
	executionOrdinal: number | undefined,
	update: ToolCallUpdate,
	send: SendNotification,
): void {
	send({ sessionId: entry.session.sessionId, update })
	if (executionOrdinal === undefined) return
	entry.pendingTerminalToolUpdates.push({ piToolCallId, executionOrdinal, update })
}

/** Pair a source result with the invocation at the same per-provider-id start ordinal. */
export function publishMatchingTerminalToolUpdate(
	entry: SessionRecord,
	message: ToolResultMessage,
	send: SendNotification,
): void {
	// Unknown ids (including early and post-drain messages) have no reliable ordinal.
	if (!entry.nextToolExecutionOrdinals.has(message.toolCallId)) return
	const sourceOrdinal = entry.nextToolResultOrdinals.get(message.toolCallId) ?? 0
	entry.nextToolResultOrdinals.set(message.toolCallId, sourceOrdinal + 1)
	const index = entry.pendingTerminalToolUpdates.findIndex(
		(pending) => pending.piToolCallId === message.toolCallId && pending.executionOrdinal === sourceOrdinal,
	)
	if (index < 0) return
	const [pending] = entry.pendingTerminalToolUpdates.splice(index, 1)
	const resultMeta = sourceTimestampMeta({ field: "resultCreatedAt", value: message.timestamp })
	if (resultMeta === undefined) return
	send({
		sessionId: entry.session.sessionId,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: pending.update.toolCallId,
			// Omission preserves the terminal content/status/rawInput/rawOutput and
			// ordinary fields. Compose flat and namespaced metadata without loss.
			_meta: { piToolCallId: pending.piToolCallId, ...pending.update._meta, ...resultMeta },
		},
	})
}

/** Drop unmatched source associations without repeating terminal statuses or inventing time. */
export function drainPendingLiveSourceBuffers(entry: SessionRecord, send: SendNotification): void {
	entry.pendingTerminalToolUpdates.length = 0
	entry.activeToolExecutions.length = 0
	entry.nextToolExecutionOrdinals.clear()
	entry.nextToolResultOrdinals.clear()
	const userEchoes = entry.pendingUserSourceEchoes.splice(0)
	for (const pending of userEchoes) {
		for (const notification of pending.notifications) send(notification)
	}
}

/** Closed records must never leak pending work into a same-id replacement. */
export function clearPendingLiveSourceBuffers(entry: SessionRecord): void {
	entry.pendingTerminalToolUpdates.length = 0
	entry.activeToolExecutions.length = 0
	entry.nextToolExecutionOrdinals.clear()
	entry.nextToolResultOrdinals.clear()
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
