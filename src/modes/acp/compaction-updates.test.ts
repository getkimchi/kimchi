import type { ClientCapabilities, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { AgentSessionEvent, CompactionEntry, SessionEntry } from "@earendil-works/pi-coding-agent"
import { describe, expect, it } from "vitest"
import { getClientSupportsCompaction } from "./capabilities.js"
import {
	ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE,
	buildCompactionReplayIndex,
	type CompactionUpdateHost,
	emitNativeCompactionEnd,
	emitNativeCompactionStart,
	replayNativeCompactionEntry,
} from "./compaction-updates.js"
import type { SessionRecord } from "./session-record.js"

function recordingHost(): CompactionUpdateHost & { updates: SessionNotification[] } {
	const updates: SessionNotification[] = []
	return {
		updates,
		send: (params) => updates.push(params),
		displayText: (_sessionId, text) => `display:${text}`,
	}
}

function compactionEntry(summary = "retained summary"): CompactionEntry {
	return {
		type: "compaction",
		id: "compaction-entry-1",
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary,
		firstKeptEntryId: "kept-entry-1",
		tokensBefore: 1000,
	}
}

function fakeRecord(initialEntries: SessionEntry[] = []): SessionRecord {
	const branch = [...initialEntries]
	let nextEntryId = 0
	return {
		session: {
			sessionManager: {
				getBranch: () => branch,
				appendCustomEntry: (customType: string, data: unknown) => {
					const id = `custom-${nextEntryId++}`
					branch.push({
						type: "custom",
						id,
						parentId: branch.at(-1)?.id ?? null,
						timestamp: "2026-01-01T00:00:00.000Z",
						customType,
						data,
					})
					return id
				},
			},
		},
	} as unknown as SessionRecord
}

function compactionEnd(
	overrides: Partial<Extract<AgentSessionEvent, { type: "compaction_end" }>> = {},
): Extract<AgentSessionEvent, { type: "compaction_end" }> {
	return {
		type: "compaction_end",
		reason: "manual",
		result: {
			summary: "retained summary",
			firstKeptEntryId: "kept-entry-1",
			tokensBefore: 1000,
		},
		aborted: false,
		willRetry: false,
		...overrides,
	}
}

function replay(entries: SessionEntry[], host: CompactionUpdateHost): void {
	const index = buildCompactionReplayIndex(entries)
	for (const entry of entries) replayNativeCompactionEntry("session-1", entry, index, host)
}

describe("native ACP compaction updates", () => {
	it("emits a stable lifecycle and summary, then replays the identical entity", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionStart("session-1", record, live)
		const inProgress = live.updates[0]
		expect(inProgress.update).toMatchObject({ sessionUpdate: "compaction_update", status: "in_progress" })
		const compactionId = (inProgress.update as { compactionId: string }).compactionId

		// Pi appends the real compaction entry between the start and end events.
		const branch = record.session.sessionManager.getBranch()
		branch.push(compactionEntry())
		emitNativeCompactionEnd("session-1", record, compactionEnd(), live)

		expect(live.updates.slice(1)).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "compaction_summary_chunk",
					compactionId,
					content: { type: "text", text: "display:retained summary" },
				},
			},
			{
				sessionId: "session-1",
				update: { sessionUpdate: "compaction_update", compactionId, status: "completed" },
			},
		])
		expect(record.activeCompactionId).toBeUndefined()
		expect(branch.map((entry) => entry.type)).toEqual(["custom", "compaction", "custom"])
		expect(
			branch.every((entry) => entry.type !== "custom" || entry.customType === ACP_COMPACTION_LIFECYCLE_ENTRY_TYPE),
		).toBe(true)

		const replayed = recordingHost()
		replay(branch, replayed)
		expect(replayed.updates).toEqual(live.updates)
	})

	it("maps aborts and failures to terminal statuses without summary content", () => {
		for (const test of [
			{ aborted: true, status: "cancelled", errorMessage: undefined },
			{ aborted: false, status: "failed", errorMessage: "Compaction failed: boom" },
		] as const) {
			const record = fakeRecord()
			const host = recordingHost()
			emitNativeCompactionEnd(
				"session-1",
				record,
				compactionEnd({ result: undefined, aborted: test.aborted, errorMessage: test.errorMessage }),
				host,
			)
			expect(host.updates.map((notification) => notification.update)).toEqual([
				expect.objectContaining({ sessionUpdate: "compaction_update", status: "in_progress" }),
				expect.objectContaining({
					sessionUpdate: "compaction_update",
					status: test.status,
					...(test.errorMessage ? { error: test.errorMessage } : {}),
				}),
			])
			expect(
				host.updates.some((notification) => notification.update.sessionUpdate === "compaction_summary_chunk"),
			).toBe(false)
		}
	})

	it("replays pre-native compaction entries with a deterministic ID", () => {
		const entry = compactionEntry("legacy summary")
		const host = recordingHost()
		replay([entry], host)
		expect(host.updates.map((notification) => notification.update)).toEqual([
			{
				sessionUpdate: "compaction_summary_chunk",
				compactionId: "kc.compaction-entry-1",
				content: { type: "text", text: "display:legacy summary" },
			},
			{ sessionUpdate: "compaction_update", compactionId: "kc.compaction-entry-1", status: "completed" },
		])
	})

	it("closes an orphaned in-progress entity as cancelled after a pre-commit crash", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionStart("session-1", record, live)
		const branch = record.session.sessionManager.getBranch()
		const compactionId = record.activeCompactionId

		const replayed = recordingHost()
		replay(branch, replayed)
		expect(replayed.updates.map((notification) => notification.update)).toEqual([
			{ sessionUpdate: "compaction_update", compactionId, status: "in_progress" },
			{ sessionUpdate: "compaction_update", compactionId, status: "cancelled" },
		])
	})

	it("recovers an orphaned start from an adjacent committed compaction without duplicating it", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionStart("session-1", record, live)
		const branch = record.session.sessionManager.getBranch()
		const compactionId = record.activeCompactionId
		branch.push(compactionEntry("summary committed before crash"))

		const replayed = recordingHost()
		replay(branch, replayed)
		expect(replayed.updates.map((notification) => notification.update)).toEqual([
			{ sessionUpdate: "compaction_update", compactionId, status: "in_progress" },
			{
				sessionUpdate: "compaction_summary_chunk",
				compactionId,
				content: { type: "text", text: "display:summary committed before crash" },
			},
			{ sessionUpdate: "compaction_update", compactionId, status: "completed" },
		])
	})

	it("keeps a genuinely active compaction in progress during live-session replay", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionStart("session-1", record, live)
		const replayed = recordingHost()
		const compactionId = record.activeCompactionId
		const branch = record.session.sessionManager.getBranch()
		const index = buildCompactionReplayIndex(branch)
		for (const entry of branch) {
			replayNativeCompactionEntry("session-1", entry, index, replayed, compactionId)
		}
		expect(replayed.updates.map((notification) => notification.update)).toEqual([
			{ sessionUpdate: "compaction_update", compactionId, status: "in_progress" },
		])
	})

	it("does not rescan the branch while replaying compaction rows", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionStart("session-1", record, live)
		const branch = record.session.sessionManager.getBranch()
		branch.push(compactionEntry())
		emitNativeCompactionEnd("session-1", record, compactionEnd(), live)
		for (const method of ["some", "find", "indexOf"] as const) {
			Object.defineProperty(branch, method, {
				value: () => {
					throw new Error(`unexpected branch rescan via ${method}`)
				},
			})
		}
		const replayed = recordingHost()
		replay(branch, replayed)
		expect(replayed.updates).toEqual(live.updates)
	})

	it("uses the persisted summary fallback when no compaction entry can be found", () => {
		const record = fakeRecord()
		const live = recordingHost()
		emitNativeCompactionEnd("session-1", record, compactionEnd(), live)
		const replayed = recordingHost()
		replay(record.session.sessionManager.getBranch(), replayed)
		expect(replayed.updates).toEqual(live.updates)
	})
})

describe("getClientSupportsCompaction", () => {
	it("accepts only the ACP session.compaction object opt-in", () => {
		expect(getClientSupportsCompaction({ session: { compaction: {} } } as ClientCapabilities)).toBe(true)
		expect(getClientSupportsCompaction({ session: {} } as ClientCapabilities)).toBe(false)
		expect(getClientSupportsCompaction({ session: { compaction: null } } as unknown as ClientCapabilities)).toBe(false)
		expect(getClientSupportsCompaction({ session: null } as unknown as ClientCapabilities)).toBe(false)
		expect(getClientSupportsCompaction({} as ClientCapabilities)).toBe(false)
		expect(getClientSupportsCompaction(undefined)).toBe(false)
	})
})
