import { isDeepStrictEqual } from "node:util"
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

/** Retain start order and prepared input for later source/result and progress correlation. */
export function trackToolExecutionStart(
	entry: SessionRecord,
	piToolCallId: string,
	acpToolCallId: string,
	args?: unknown,
): void {
	const ordinal = entry.nextToolExecutionOrdinals.get(piToolCallId) ?? 0
	entry.nextToolExecutionOrdinals.set(piToolCallId, ordinal + 1)
	entry.activeToolExecutions.push({ piToolCallId, acpToolCallId, ordinal, args })
}

export type FinishedToolExecution = {
	/** Undefined while more than one same-provider-id invocation could own the end. */
	acpToolCallId: string | undefined
	ordinal: number | undefined
}

/**
 * Resolve an end only when exactly one invocation can own it. Completion order
 * carries no start identity: choosing newest or oldest corrupts one of FIFO/LIFO.
 */
export function finishToolExecution(
	entry: SessionRecord,
	piToolCallId: string,
	fallbackAcpToolCallId: string,
): FinishedToolExecution {
	const matching = entry.activeToolExecutions.filter((execution) => execution.piToolCallId === piToolCallId)
	if (matching.length > 1) return { acpToolCallId: undefined, ordinal: undefined }
	if (matching.length === 0) return { acpToolCallId: fallbackAcpToolCallId, ordinal: undefined }
	const execution = matching[0]
	entry.activeToolExecutions.splice(entry.activeToolExecutions.indexOf(execution), 1)
	return { acpToolCallId: execution.acpToolCallId, ordinal: execution.ordinal }
}

/** A sole invocation is identifiable; overlapping progress needs one unique prepared-args match. */
export function resolveToolExecutionProgress(
	entry: SessionRecord,
	piToolCallId: string,
	args: unknown,
): string | undefined {
	const active = entry.activeToolExecutions.filter((execution) => execution.piToolCallId === piToolCallId)
	if (active.length === 1) return active[0].acpToolCallId
	const matches = active.filter((execution) => isDeepStrictEqual(execution.args, args))
	return matches.length === 1 ? matches[0].acpToolCallId : undefined
}

export function activeAcpToolCallId(entry: SessionRecord, piToolCallId: string): string | undefined {
	return entry.activeToolExecutions.findLast((execution) => execution.piToolCallId === piToolCallId)?.acpToolCallId
}

type TerminalUpdateOptions = {
	/** Background handoffs and nested results have no terminal ToolResultMessage time. */
	resultTimestamp?: boolean
	/** Late holds/links run only after the update has its correlated ACP identity. */
	afterPublish?: (update: ToolCallUpdate) => void
}

/** Publish a known terminal now, or retain an anonymous end until its source result arrives. */
export function publishTerminalToolUpdate(
	entry: SessionRecord,
	piToolCallId: string,
	toolName: string,
	finished: FinishedToolExecution,
	result: unknown,
	isError: boolean,
	makeUpdate: (acpToolCallId: string) => ToolCallUpdate,
	send: SendNotification,
	options: TerminalUpdateOptions = {},
): void {
	const resultTimestamp = options.resultTimestamp ?? true
	if (finished.acpToolCallId === undefined) {
		entry.pendingTerminalToolUpdates.push({
			piToolCallId,
			toolName,
			result,
			isError,
			makeUpdate,
			resultTimestamp,
			afterPublish: options.afterPublish,
		})
		return
	}
	const update = makeUpdate(finished.acpToolCallId)
	send({ sessionId: entry.session.sessionId, update })
	options.afterPublish?.(update)
	if (finished.ordinal === undefined || !resultTimestamp) return
	entry.pendingTerminalToolUpdates.push({
		piToolCallId,
		toolName,
		executionOrdinal: finished.ordinal,
		result,
		isError,
		makeUpdate,
		publishedUpdate: update,
		resultTimestamp,
	})
}

function resultField(result: unknown, field: "content" | "details"): unknown {
	if (result === null || typeof result !== "object") return undefined
	return (result as Record<string, unknown>)[field]
}

/**
 * Select an anonymous end for the invocation at this source ordinal. Content is
 * required; details/full structural equality disambiguate cloned content where
 * possible. Multiple structurally identical ends are interchangeable payloads.
 */
function matchingDeferredResult(entry: SessionRecord, message: ToolResultMessage): number {
	const candidates = entry.pendingTerminalToolUpdates.flatMap((pending, index) =>
		pending.piToolCallId === message.toolCallId &&
		pending.toolName === message.toolName &&
		pending.executionOrdinal === undefined &&
		pending.isError === message.isError &&
		isDeepStrictEqual(resultField(pending.result, "content"), message.content)
			? [index]
			: [],
	)
	if (candidates.length === 0) return -1
	const detailsMatches = candidates.filter((index) =>
		isDeepStrictEqual(resultField(entry.pendingTerminalToolUpdates[index].result, "details"), message.details),
	)
	if (detailsMatches.length === 1) return detailsMatches[0]
	const remaining = detailsMatches.length > 1 ? detailsMatches : candidates
	if (remaining.length === 1) return remaining[0]
	const first = entry.pendingTerminalToolUpdates[remaining[0]]
	return remaining.every((index) => isDeepStrictEqual(entry.pendingTerminalToolUpdates[index].result, first.result))
		? remaining[0]
		: -1
}

/** Pair source order with actual raw-result evidence, then publish terminal content and source time. */
export function publishMatchingTerminalToolUpdate(
	entry: SessionRecord,
	message: ToolResultMessage,
	send: SendNotification,
): void {
	// Unknown ids (including early and post-drain messages) have no reliable ordinal.
	if (!entry.nextToolExecutionOrdinals.has(message.toolCallId)) return
	const sourceOrdinal = entry.nextToolResultOrdinals.get(message.toolCallId) ?? 0
	entry.nextToolResultOrdinals.set(message.toolCallId, sourceOrdinal + 1)

	// A uniquely finished invocation already has identity. Preserve its immediate
	// terminal and metadata-only timestamp behavior without requiring raw equality.
	const immediateIndex = entry.pendingTerminalToolUpdates.findIndex(
		(pending) => pending.piToolCallId === message.toolCallId && pending.executionOrdinal === sourceOrdinal,
	)
	let pendingIndex = immediateIndex
	let execution: SessionRecord["activeToolExecutions"][number] | undefined
	if (pendingIndex < 0) {
		execution = entry.activeToolExecutions.find(
			(candidate) => candidate.piToolCallId === message.toolCallId && candidate.ordinal === sourceOrdinal,
		)
		if (!execution) return
		pendingIndex = matchingDeferredResult(entry, message)
		if (pendingIndex < 0) return
		entry.activeToolExecutions.splice(entry.activeToolExecutions.indexOf(execution), 1)
	}
	const [pending] = entry.pendingTerminalToolUpdates.splice(pendingIndex, 1)
	const acpToolCallId = execution?.acpToolCallId ?? pending.publishedUpdate?.toolCallId
	if (acpToolCallId === undefined) return
	const update = pending.publishedUpdate ?? pending.makeUpdate(acpToolCallId)
	if (pending.publishedUpdate === undefined) {
		send({ sessionId: entry.session.sessionId, update })
		pending.afterPublish?.(update)
	}
	if (execution && !entry.activeToolExecutions.some((candidate) => candidate.piToolCallId === message.toolCallId)) {
		entry.toolCallIdMap.delete(message.toolCallId)
	}
	if (!pending.resultTimestamp) return
	const resultMeta = sourceTimestampMeta({ field: "resultCreatedAt", value: message.timestamp })
	if (resultMeta === undefined) return
	send({
		sessionId: entry.session.sessionId,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: update.toolCallId,
			// Omission preserves the terminal content/status/rawInput/rawOutput and
			// ordinary fields. Compose flat and namespaced metadata without loss.
			_meta: { piToolCallId: pending.piToolCallId, ...update._meta, ...resultMeta },
		},
	})
}

/** Drop unmatched source associations without inventing identities, terminal statuses, or time. */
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
