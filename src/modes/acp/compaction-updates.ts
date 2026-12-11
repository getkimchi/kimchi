import { randomUUID } from "node:crypto"
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AgentSessionEvent, CompactionEntry, SessionEntry } from "@earendil-works/pi-coding-agent"
import type { SessionRecord } from "./session-record.js"

/** Metadata-only transcript rows backing native ACP compaction replay. */
export const ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE = "acp-compaction-lifecycle"

type NativeCompactionStatus = "in_progress" | "completed" | "failed" | "cancelled"

type CompactionLifecycleData = {
	v: 1
	compactionId: string
	status: NativeCompactionStatus
	/** Pi's persisted compaction entry, when the operation committed one. */
	compactionEntryId?: string
	/** Fallback for a successful event whose saved entry cannot be located. */
	summary?: string
	error?: string
}

export interface CompactionUpdateHost {
	send(params: SessionNotification): void
	displayText(sessionId: string, text: string): string
}

function isCompactionLifecycleData(data: unknown): data is CompactionLifecycleData {
	if (!data || typeof data !== "object") return false
	const candidate = data as Partial<CompactionLifecycleData>
	return (
		candidate.v === 1 &&
		typeof candidate.compactionId === "string" &&
		(candidate.status === "in_progress" ||
			candidate.status === "completed" ||
			candidate.status === "failed" ||
			candidate.status === "cancelled") &&
		(candidate.compactionEntryId === undefined || typeof candidate.compactionEntryId === "string") &&
		(candidate.summary === undefined || typeof candidate.summary === "string") &&
		(candidate.error === undefined || typeof candidate.error === "string")
	)
}

function sendLifecycleUpdate(
	host: CompactionUpdateHost,
	sessionId: string,
	data: CompactionLifecycleData,
	summary?: string,
): void {
	if (data.status === "completed" && summary) {
		host.send({
			sessionId,
			update: {
				sessionUpdate: "compaction_summary_chunk",
				compactionId: data.compactionId,
				content: { type: "text", text: host.displayText(sessionId, summary) },
			},
		})
	}
	host.send({
		sessionId,
		update: {
			sessionUpdate: "compaction_update",
			compactionId: data.compactionId,
			status: data.status,
			...(data.status === "failed" && data.error ? { error: data.error } : {}),
		},
	})
}

function persistLifecycle(record: SessionRecord, data: CompactionLifecycleData): void {
	record.session.sessionManager.appendCustomEntry(ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE, data)
}

function startCompaction(sessionId: string, record: SessionRecord, host: CompactionUpdateHost): string {
	const existing = record.activeCompactionId
	if (existing) return existing
	const data: CompactionLifecycleData = {
		v: 1,
		compactionId: `kc.${randomUUID()}`,
		status: "in_progress",
	}
	// Persist before the first wire emission so replay can reproduce this exact entity.
	persistLifecycle(record, data)
	record.activeCompactionId = data.compactionId
	sendLifecycleUpdate(host, sessionId, data)
	return data.compactionId
}

export function emitNativeCompactionStart(sessionId: string, record: SessionRecord, host: CompactionUpdateHost): void {
	startCompaction(sessionId, record, host)
}

export function emitNativeCompactionEnd(
	sessionId: string,
	record: SessionRecord,
	event: Extract<AgentSessionEvent, { type: "compaction_end" }>,
	host: CompactionUpdateHost,
): void {
	const compactionId = startCompaction(sessionId, record, host)
	record.activeCompactionId = undefined
	const succeeded = event.result !== undefined && !event.aborted
	const status: NativeCompactionStatus = succeeded ? "completed" : event.aborted ? "cancelled" : "failed"
	let compactionEntry: CompactionEntry | undefined
	if (succeeded && event.result) {
		compactionEntry = record.session.sessionManager
			.getBranch()
			.findLast(
				(entry): entry is CompactionEntry =>
					entry.type === "compaction" &&
					entry.summary === event.result?.summary &&
					entry.firstKeptEntryId === event.result?.firstKeptEntryId,
			)
	}
	const data: CompactionLifecycleData = {
		v: 1,
		compactionId,
		status,
		...(compactionEntry ? { compactionEntryId: compactionEntry.id } : {}),
		...(succeeded && event.result && !compactionEntry ? { summary: event.result.summary } : {}),
		...(status === "failed" && event.errorMessage ? { error: event.errorMessage } : {}),
	}
	// The terminal fact is durable before either its summary chunk or status lands.
	persistLifecycle(record, data)
	sendLifecycleUpdate(host, sessionId, data, succeeded ? event.result?.summary : undefined)
}

function legacyCompactionId(entry: CompactionEntry): string {
	return `kc.${entry.id}`
}

function replayCompaction(
	sessionId: string,
	entry: CompactionEntry,
	data: CompactionLifecycleData,
	host: CompactionUpdateHost,
): void {
	sendLifecycleUpdate(host, sessionId, data, entry.summary)
}

function hasTerminalLifecycle(entries: SessionEntry[], compactionId: string): boolean {
	return entries.some(
		(entry) =>
			entry.type === "custom" &&
			entry.customType === ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE &&
			isCompactionLifecycleData(entry.data) &&
			entry.data.compactionId === compactionId &&
			entry.data.status !== "in_progress",
	)
}

/** Pi commits its compaction entry directly after the lifecycle start row. */
function adjacentCommittedCompaction(entries: SessionEntry[], start: SessionEntry): CompactionEntry | undefined {
	const next = entries[entries.indexOf(start) + 1]
	return next?.type === "compaction" ? next : undefined
}

/**
 * Replay one native compaction lifecycle row, or a legacy compaction entry that
 * predates lifecycle metadata. Returns whether the transcript entry was consumed.
 */
export function replayNativeCompactionEntry(
	sessionId: string,
	entry: SessionEntry,
	entries: SessionEntry[],
	host: CompactionUpdateHost,
	activeCompactionId?: string,
): boolean {
	if (entry.type === "custom" && entry.customType === ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE) {
		if (!isCompactionLifecycleData(entry.data)) return true
		const data = entry.data
		if (data.status === "in_progress") {
			sendLifecycleUpdate(host, sessionId, data)
			if (hasTerminalLifecycle(entries, data.compactionId)) return true
			const committed = adjacentCommittedCompaction(entries, entry)
			if (committed) {
				// Crash after Pi committed but before the terminal lifecycle row:
				// recover completion under the original ID, not a second legacy entity.
				replayCompaction(sessionId, committed, { ...data, status: "completed" }, host)
			} else if (data.compactionId !== activeCompactionId) {
				// No live owner and no committed result means the process stopped mid-compaction.
				sendLifecycleUpdate(host, sessionId, { ...data, status: "cancelled" })
			}
		} else if (data.status === "completed") {
			const compacted = data.compactionEntryId
				? entries.find(
						(candidate): candidate is CompactionEntry =>
							candidate.type === "compaction" && candidate.id === data.compactionEntryId,
					)
				: undefined
			if (compacted) replayCompaction(sessionId, compacted, data, host)
			else sendLifecycleUpdate(host, sessionId, data, data.summary)
		} else {
			sendLifecycleUpdate(host, sessionId, data)
		}
		return true
	}
	if (entry.type !== "compaction") return false
	// New transcripts replay through their lifecycle rows; do not duplicate the entity.
	const linked = entries.some((candidate) => {
		if (
			candidate.type !== "custom" ||
			candidate.customType !== ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE ||
			!isCompactionLifecycleData(candidate.data)
		) {
			return false
		}
		if (candidate.data.compactionEntryId === entry.id) return true
		return (
			candidate.data.status === "in_progress" &&
			!hasTerminalLifecycle(entries, candidate.data.compactionId) &&
			adjacentCommittedCompaction(entries, candidate) === entry
		)
	})
	if (!linked) {
		replayCompaction(sessionId, entry, { v: 1, compactionId: legacyCompactionId(entry), status: "completed" }, host)
	}
	return true
}
