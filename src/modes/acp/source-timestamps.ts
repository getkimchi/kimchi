import { CAPABILITIES_KEY, type KimchiDevMeta, kimchiDevMetaOf } from "./capabilities.js"

/**
 * Kimchi's own-design, no-spec-track vendor fields. The v2 Session Resume Replay RFD
 * (https://agentclientprotocol.com/rfds/v2/session-resume-replay) defines replay/resume
 * ordering and chunks, and Metadata Patches
 * (https://agentclientprotocol.com/rfds/v2/meta-patches) defines metadata updates;
 * neither standardizes per-message or per-tool-result source timestamps.
 */
export type SourceTimestampField = "sourceTimestamp" | "resultCreatedAt"
export type SourceTimestampMeta<F extends SourceTimestampField = SourceTimestampField> = Partial<Record<F, string>>

/** Convert a recorded epoch-millisecond value without substituting a receipt time. */
export function sourceTimestampIso(value: unknown): string | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined
	const date = new Date(value)
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

type SourceTimestampParams<T extends object, F extends SourceTimestampField> = {
	meta?: KimchiDevMeta<T>
	field: F
	value: unknown
}

/** Compose the value placed inside kimchi.dev, never an outer `_meta` object. */
export function sourceTimestampPayload<F extends SourceTimestampField>(
	field: F,
	value: unknown,
): SourceTimestampMeta<F> | undefined {
	const iso = sourceTimestampIso(value)
	if (iso === undefined) return undefined
	const payload: SourceTimestampMeta<F> = {}
	payload[field] = iso
	return payload
}

/** Compose one sourced time with existing namespace metadata, or return undefined if neither exists. */
export function sourceTimestampMeta<T extends object, F extends SourceTimestampField>(
	params: SourceTimestampParams<T, F> & { meta: KimchiDevMeta<T> },
): KimchiDevMeta<T & SourceTimestampMeta<F>>
export function sourceTimestampMeta<F extends SourceTimestampField>(
	params: SourceTimestampParams<never, F> & { meta?: undefined },
): KimchiDevMeta<SourceTimestampMeta<F>> | undefined
export function sourceTimestampMeta<T extends object, F extends SourceTimestampField>(
	params: SourceTimestampParams<T, F>,
): KimchiDevMeta<Partial<T> & SourceTimestampMeta<F>> | undefined
export function sourceTimestampMeta<T extends object, F extends SourceTimestampField>(
	params: SourceTimestampParams<T, F>,
): KimchiDevMeta<Partial<T> & SourceTimestampMeta<F>> | undefined {
	const payload = sourceTimestampPayload(params.field, params.value)
	if (payload === undefined) return params.meta
	const existing: Partial<T> = params.meta?.[CAPABILITIES_KEY] ?? {}
	return kimchiDevMetaOf({ ...existing, ...payload })
}
