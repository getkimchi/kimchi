import { CAPABILITIES_KEY, type KimchiDevMeta } from "./capabilities.js"

/**
 * Kimchi's own-design, no-spec-track vendor fields. The v2 Session Resume Replay RFD
 * (https://agentclientprotocol.com/rfds/v2/session-resume-replay) defines replay/resume
 * ordering and chunks, and Metadata Patches
 * (https://agentclientprotocol.com/rfds/v2/meta-patches) defines metadata updates;
 * neither standardizes per-message or per-tool-result source timestamps.
 */
export type ReplayTimestampField = "sourceTimestamp" | "resultCreatedAt"
export type ReplayTimestampMeta = Partial<Record<ReplayTimestampField, string>>

/** Convert a recorded epoch-millisecond value without substituting a receipt time. */
export function replayTimestampIso(value: unknown): string | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined
	const date = new Date(value)
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** Add one sourced time while retaining existing vendor metadata such as model attribution. */
export function composeReplayTimestampMeta<T extends object>(
	existing: KimchiDevMeta<T>,
	field: ReplayTimestampField,
	value: unknown,
): KimchiDevMeta<T & ReplayTimestampMeta>
export function composeReplayTimestampMeta(
	existing: undefined,
	field: ReplayTimestampField,
	value: unknown,
): KimchiDevMeta<ReplayTimestampMeta> | undefined
export function composeReplayTimestampMeta<T extends object>(
	existing: KimchiDevMeta<T> | undefined,
	field: ReplayTimestampField,
	value: unknown,
): KimchiDevMeta<Partial<T> & ReplayTimestampMeta> | undefined
export function composeReplayTimestampMeta<T extends object>(
	existing: KimchiDevMeta<T> | undefined,
	field: ReplayTimestampField,
	value: unknown,
): KimchiDevMeta<Partial<T> & ReplayTimestampMeta> | undefined {
	const iso = replayTimestampIso(value)
	if (iso === undefined) return existing
	return {
		[CAPABILITIES_KEY]: { ...existing?.[CAPABILITIES_KEY], [field]: iso },
	}
}

export function spreadReplayTimestampMeta<T extends object>(
	meta: KimchiDevMeta<T> | undefined,
): { _meta?: KimchiDevMeta<T> } {
	return meta === undefined ? {} : { _meta: meta }
}
