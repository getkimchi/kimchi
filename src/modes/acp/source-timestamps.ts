import { CAPABILITIES_KEY, type KimchiDevMeta, kimchiDevMetaOf } from "./capabilities.js"

/**
 * Kimchi's own-design, no-spec-track vendor fields. The v2 Session Resume Replay RFD
 * (https://agentclientprotocol.com/rfds/v2/session-resume-replay) defines replay/resume
 * ordering and chunks, and Metadata Patches
 * (https://agentclientprotocol.com/rfds/v2/meta-patches) defines metadata updates;
 * neither standardizes per-message or per-tool-result source timestamps.
 */
export type SourceTimestampField = "sourceTimestamp" | "resultCreatedAt"
export type SourceTimestampMeta = Partial<Record<SourceTimestampField, string>>

/** Convert a recorded epoch-millisecond value without substituting a receipt time. */
export function sourceTimestampIso(value: unknown): string | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined
	const date = new Date(value)
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

type SourceTimestampParams<T extends object> = {
	meta?: KimchiDevMeta<T>
	field: SourceTimestampField
	value: unknown
}

/** Add one sourced time to an update's vendor metadata, retaining model attribution. */
export function sourceTimestampMeta<T extends object>(
	params: SourceTimestampParams<T> & { meta: KimchiDevMeta<T> },
): { _meta: KimchiDevMeta<T & SourceTimestampMeta> }
export function sourceTimestampMeta(params: SourceTimestampParams<never> & { meta?: undefined }): {
	_meta?: KimchiDevMeta<SourceTimestampMeta>
}
export function sourceTimestampMeta<T extends object>(
	params: SourceTimestampParams<T>,
): { _meta?: KimchiDevMeta<Partial<T> & SourceTimestampMeta> }
export function sourceTimestampMeta<T extends object>(
	params: SourceTimestampParams<T>,
): { _meta?: KimchiDevMeta<Partial<T> & SourceTimestampMeta> } {
	const iso = sourceTimestampIso(params.value)
	if (iso === undefined) return params.meta === undefined ? {} : { _meta: params.meta }
	return {
		_meta: kimchiDevMetaOf({ ...params.meta?.[CAPABILITIES_KEY], [params.field]: iso }),
	}
}
