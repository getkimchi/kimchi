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
	if (data.status === "completed" && summary !== undefined) {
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

function reportLifecycleFailure(sessionId: string, operation: string, error: unknown): void {
	const message = error instanceof Error ? error.message : String(error)
	console.warn(`[acp-compaction] ${operation} failed for ${sessionId}; native replay may be incomplete: ${message}`)
}

function persistLifecycle(record: SessionRecord, sessionId: string, data: CompactionLifecycleData): boolean {
	try {
		record.session.sessionManager.appendCustomEntry(ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE, data)
		return true
	} catch (error) {
		reportLifecycleFailure(sessionId, `persisting ${data.status} lifecycle`, error)
		return false
	}
}

function trySendLifecycleUpdate(
	host: CompactionUpdateHost,
	sessionId: string,
	data: CompactionLifecycleData,
	summary?: string,
): void {
	try {
		sendLifecycleUpdate(host, sessionId, data, summary)
	} catch (error) {
		reportLifecycleFailure(sessionId, `sending ${data.status} lifecycle`, error)
	}
}

function startCompaction(sessionId: string, record: SessionRecord, host: CompactionUpdateHost): string | undefined {
	const existing = record.activeCompactionId
	if (existing) return existing
	const data: CompactionLifecycleData = {
		v: 1,
		compactionId: `kc.${randomUUID()}`,
		status: "in_progress",
	}
	// Persist before the first wire emission so replay can reproduce this exact entity.
	// Native reporting must never escape Pi's pre-try compaction_start listener.
	if (!persistLifecycle(record, sessionId, data)) return undefined
	record.activeCompactionId = data.compactionId
	trySendLifecycleUpdate(host, sessionId, data)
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
	if (!compactionId) return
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
	// Attempt durable replay first, but never strand the already-announced live
	// entity or the underlying compaction when native reporting fails.
	persistLifecycle(record, sessionId, data)
	trySendLifecycleUpdate(host, sessionId, data, succeeded ? event.result?.summary : undefined)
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

export interface CompactionReplayIndex {
	compactionEntries: ReadonlyMap<string, CompactionEntry>
	terminalCompactionIds: ReadonlySet<string>
	committedByStartId: ReadonlyMap<string, CompactionEntry>
	linkedCompactionEntryIds: ReadonlySet<string>
}

/** Build all compaction identity and lifecycle lookups in one branch pass. */
export function buildCompactionReplayIndex(entries: SessionEntry[]): CompactionReplayIndex {
	const compactionEntries = new Map<string, CompactionEntry>()
	const terminalCompactionIds = new Set<string>()
	const committedByStartId = new Map<string, CompactionEntry>()
	const linkedCompactionEntryIds = new Set<string>()
	const starts: Array<{ compactionId: string; index: number }> = []
	for (const [index, entry] of entries.entries()) {
		if (entry.type === "compaction") {
			compactionEntries.set(entry.id, entry)
			continue
		}
		if (
			entry.type !== "custom" ||
			entry.customType !== ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE ||
			!isCompactionLifecycleData(entry.data)
		) {
			continue
		}
		const data = entry.data
		if (data.status === "in_progress") {
			starts.push({ compactionId: data.compactionId, index })
		} else {
			terminalCompactionIds.add(data.compactionId)
			if (data.compactionEntryId) linkedCompactionEntryIds.add(data.compactionEntryId)
		}
	}
	for (const start of starts) {
		if (terminalCompactionIds.has(start.compactionId)) continue
		const committed = entries[start.index + 1]
		if (committed?.type !== "compaction") continue
		committedByStartId.set(start.compactionId, committed)
		linkedCompactionEntryIds.add(committed.id)
	}
	return { compactionEntries, terminalCompactionIds, committedByStartId, linkedCompactionEntryIds }
}

/**
 * Replay one native compaction lifecycle row, or a legacy compaction entry that
 * predates lifecycle metadata. Returns whether the transcript entry was consumed.
 */
export function replayNativeCompactionEntry(
	sessionId: string,
	entry: SessionEntry,
	index: CompactionReplayIndex,
	host: CompactionUpdateHost,
	activeCompactionId?: string,
): boolean {
	if (entry.type === "custom" && entry.customType === ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE) {
		if (!isCompactionLifecycleData(entry.data)) return true
		const data = entry.data
		if (data.status === "in_progress") {
			sendLifecycleUpdate(host, sessionId, data)
			if (index.terminalCompactionIds.has(data.compactionId)) return true
			const committed = index.committedByStartId.get(data.compactionId)
			if (committed) {
				// Crash after Pi committed but before the terminal lifecycle row:
				// recover completion under the original ID, not a second legacy entity.
				replayCompaction(sessionId, committed, { ...data, status: "completed" }, host)
			} else if (data.compactionId !== activeCompactionId) {
				// No live owner and no committed result means the process stopped mid-compaction.
				sendLifecycleUpdate(host, sessionId, { ...data, status: "cancelled" })
			}
		} else if (data.status === "completed") {
			const compacted = data.compactionEntryId ? index.compactionEntries.get(data.compactionEntryId) : undefined
			if (compacted) replayCompaction(sessionId, compacted, data, host)
			else sendLifecycleUpdate(host, sessionId, data, data.summary)
		} else {
			sendLifecycleUpdate(host, sessionId, data)
		}
		return true
	}
	if (entry.type !== "compaction") return false
	// New transcripts replay through their lifecycle rows; do not duplicate the entity.
	if (!index.linkedCompactionEntryIds.has(entry.id)) {
		replayCompaction(sessionId, entry, { v: 1, compactionId: legacyCompactionId(entry), status: "completed" }, host)
	}
	return true
}
