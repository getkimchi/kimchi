/**
 * Hosted-memory wire contract (protojson shape) for the three implemented
 * MemoryAPI calls: IngestSession, GetIngestionStatus and
 * LookupFactsForPrompt.
 *
 * The bounds below mirror the deployed protobuf validation at backend commit
 * 028441f84ec (identical to c5fc649be72): <=3 additional prompts, <=1024
 * delivered keys matching ^[0-9a-f]{40}$, <=32 KiB per prompt/turn, and
 * topK in 1..64. Requests are built and validated here so an invalid payload
 * fails before any transport attempt.
 *
 * Pure — no network, no config reads.
 */
import {
	MEMORY_REMOTE_MAX_ADDITIONAL_PROMPTS,
	MEMORY_REMOTE_MAX_DELIVERED_KEYS,
	MEMORY_REMOTE_MAX_TOP_K,
	MEMORY_REMOTE_MAX_TURN_BYTES,
	MEMORY_REMOTE_MIN_TOP_K,
} from "../config.js"

/** Thrown for a malformed request or an unexpected response body. */
export class RemoteProtocolError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "RemoteProtocolError"
	}
}

// --- request -----------------------------------------------------------------

export const REMOTE_INGESTION_STATES = [
	"INGESTION_STATE_UNSPECIFIED",
	"INGESTION_ACCEPTED",
	"INGESTION_RUNNING",
	"INGESTION_COMMITTED",
	"INGESTION_RETRYABLE",
	"INGESTION_TERMINAL",
] as const

export type RemoteIngestionState = (typeof REMOTE_INGESTION_STATES)[number]

export interface RemoteSessionTurn {
	role: string
	text: string
}

export interface RemoteTranscriptCapture {
	turns: RemoteSessionTurn[]
	contentSha256: string
}

export interface RemoteIngestSessionRequest {
	organizationId: string
	ingestionId: string
	/** Omitted for the caller's personal scope. */
	projectId?: string
	sessionId: string
	/** Opaque source position, frozen across retries of one ingestion. */
	sourceCursor?: string
	transcript: RemoteTranscriptCapture
}

export interface RemoteIngestSessionInput {
	organizationId: string
	ingestionId: string
	projectId?: string
	sessionId: string
	sourceCursor?: string
	turns: RemoteSessionTurn[]
	contentSha256: string
}

/**
 * Capture-side payload: the organization is resolved from the gateway
 * credential by the transport and is never supplied by a caller.
 */
export type RemoteIngestSessionPayload = Omit<RemoteIngestSessionInput, "organizationId">

const UTF8 = new TextEncoder()

export function utf8ByteLength(text: string): number {
	return UTF8.encode(text).length
}

function requireNonEmpty(name: string, value: string): void {
	if (typeof value !== "string" || value.length === 0) {
		throw new RemoteProtocolError(`${name} must be a non-empty string`)
	}
}

function requireByteBounded(name: string, value: string, maxBytes: number): void {
	requireNonEmpty(name, value)
	if (utf8ByteLength(value) > maxBytes) {
		throw new RemoteProtocolError(`${name} exceeds ${maxBytes} bytes`)
	}
}

/** Build and validate an IngestSession body. */
export function buildIngestSessionRequest(input: RemoteIngestSessionInput): RemoteIngestSessionRequest {
	requireNonEmpty("organizationId", input.organizationId)
	requireNonEmpty("ingestionId", input.ingestionId)
	requireNonEmpty("sessionId", input.sessionId)
	if (input.projectId !== undefined) requireNonEmpty("projectId", input.projectId)
	if (input.sourceCursor !== undefined && input.sourceCursor.length === 0) {
		throw new RemoteProtocolError("sourceCursor must be omitted rather than empty")
	}
	if (!/^[0-9a-f]{64}$/.test(input.contentSha256)) {
		throw new RemoteProtocolError("contentSha256 must be 64 lowercase hex characters")
	}
	if (input.turns.length === 0) {
		throw new RemoteProtocolError("transcript.turns must not be empty")
	}
	const turns = input.turns.map((turn, index) => {
		requireNonEmpty(`turns[${index}].role`, turn.role)
		requireByteBounded(`turns[${index}].text`, turn.text, MEMORY_REMOTE_MAX_TURN_BYTES)
		return { role: turn.role, text: turn.text }
	})
	return {
		organizationId: input.organizationId,
		ingestionId: input.ingestionId,
		...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
		sessionId: input.sessionId,
		...(input.sourceCursor !== undefined ? { sourceCursor: input.sourceCursor } : {}),
		transcript: { turns, contentSha256: input.contentSha256 },
	}
}

// --- status ------------------------------------------------------------------

export interface RemoteCursorError {
	code: string
	message: string
}

export interface RemoteIngestionStatus {
	ingestionId: string
	state: RemoteIngestionState
	windowsTotal: number
	windowsCommitted: number
	nextSourceCursor?: string
	error?: RemoteCursorError
	updateTime?: string
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RemoteProtocolError(`${what} must be an object`)
	}
	return value as Record<string, unknown>
}

function optionalString(record: Record<string, unknown>, key: string, what: string): string | undefined {
	const value = record[key]
	if (value === undefined || value === null) return undefined
	if (typeof value !== "string") throw new RemoteProtocolError(`${what}.${key} must be a string`)
	return value
}

function nonNegativeInt(record: Record<string, unknown>, key: string, what: string): number {
	const value = record[key]
	if (value === undefined || value === null) return 0
	if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value
	if (typeof value === "string" && /^\d+$/.test(value)) return Number(value)
	throw new RemoteProtocolError(`${what}.${key} must be a non-negative integer`)
}

function decodeIngestionState(value: unknown): RemoteIngestionState {
	if (typeof value === "number") {
		const named = REMOTE_INGESTION_STATES[value]
		if (named === undefined) throw new RemoteProtocolError(`unknown ingestion state ${value}`)
		return named
	}
	if (typeof value === "string" && (REMOTE_INGESTION_STATES as readonly string[]).includes(value)) {
		return value as RemoteIngestionState
	}
	// Absent state is the proto zero value, which is UNSPECIFIED (0).
	if (value === undefined || value === null || value === "") return "INGESTION_STATE_UNSPECIFIED"
	throw new RemoteProtocolError("invalid ingestion state")
}

export function decodeIngestionStatus(raw: unknown): RemoteIngestionStatus {
	const record = asRecord(raw, "ingestion status")
	const ingestionId = optionalString(record, "ingestionId", "ingestion status") ?? ""
	const nextSourceCursor = optionalString(record, "nextSourceCursor", "ingestion status")
	const updateTime = optionalString(record, "updateTime", "ingestion status")
	let error: RemoteCursorError | undefined
	if (record.error !== undefined && record.error !== null) {
		const errorRecord = asRecord(record.error, "ingestion status.error")
		const code = optionalString(errorRecord, "code", "ingestion status.error") ?? ""
		const message = optionalString(errorRecord, "message", "ingestion status.error") ?? ""
		error = { code, message }
	}
	return {
		ingestionId,
		state: decodeIngestionState(record.state),
		windowsTotal: nonNegativeInt(record, "windowsTotal", "ingestion status"),
		windowsCommitted: nonNegativeInt(record, "windowsCommitted", "ingestion status"),
		...(nextSourceCursor ? { nextSourceCursor } : {}),
		...(error ? { error } : {}),
		...(updateTime ? { updateTime } : {}),
	}
}

// --- lookup ------------------------------------------------------------------

export const REMOTE_LOOKUP_MODES = [
	"LOOKUP_MODE_UNSPECIFIED",
	"LOOKUP_MODE_INITIAL_DIGEST",
	"LOOKUP_MODE_TOOL_SEARCH",
	"LOOKUP_MODE_PROGRESSIVE_RECALL",
] as const
export type RemoteLookupMode = (typeof REMOTE_LOOKUP_MODES)[number]

export const REMOTE_RETRIEVAL_SCOPES = [
	"RETRIEVAL_SCOPE_UNSPECIFIED",
	"RETRIEVAL_SCOPE_ALL",
	"RETRIEVAL_SCOPE_CURRENT_WORKING",
	"RETRIEVAL_SCOPE_DURABLE_EVIDENCE",
] as const
export type RemoteRetrievalScope = (typeof REMOTE_RETRIEVAL_SCOPES)[number]

export interface RemoteLookupFactsRequest {
	organizationId: string
	prompt: string
	/** Omitted for personal-only recall. */
	projectId?: string
	topK: number
	mode: RemoteLookupMode
	retrievalScope: RemoteRetrievalScope
	additionalPrompts?: string[]
	deliveredFactKeys?: string[]
}

export interface RemoteLookupFactsInput {
	organizationId: string
	prompt: string
	projectId?: string
	topK: number
	mode: RemoteLookupMode
	retrievalScope: RemoteRetrievalScope
	additionalPrompts?: readonly string[]
	deliveredFactKeys?: readonly string[]
}

/** Lookup payload minus the identity-derived organization. */
export type RemoteLookupFactsPayload = Omit<RemoteLookupFactsInput, "organizationId">

const DELIVERED_KEY_RE = /^[0-9a-f]{40}$/

/** Build and validate a LookupFactsForPrompt body. */
export function buildLookupFactsRequest(input: RemoteLookupFactsInput): RemoteLookupFactsRequest {
	requireNonEmpty("organizationId", input.organizationId)
	requireByteBounded("prompt", input.prompt, MEMORY_REMOTE_MAX_TURN_BYTES)
	if (input.projectId !== undefined) requireNonEmpty("projectId", input.projectId)
	if (!Number.isInteger(input.topK) || input.topK < MEMORY_REMOTE_MIN_TOP_K || input.topK > MEMORY_REMOTE_MAX_TOP_K) {
		throw new RemoteProtocolError(`topK must be an integer in ${MEMORY_REMOTE_MIN_TOP_K}..${MEMORY_REMOTE_MAX_TOP_K}`)
	}
	if (!(REMOTE_LOOKUP_MODES as readonly string[]).includes(input.mode)) {
		throw new RemoteProtocolError(`unknown lookup mode ${input.mode}`)
	}
	if (!(REMOTE_RETRIEVAL_SCOPES as readonly string[]).includes(input.retrievalScope)) {
		throw new RemoteProtocolError(`unknown retrieval scope ${input.retrievalScope}`)
	}
	const additionalPrompts = (input.additionalPrompts ?? []).map((prompt, index) => {
		requireByteBounded(`additionalPrompts[${index}]`, prompt, MEMORY_REMOTE_MAX_TURN_BYTES)
		return prompt
	})
	if (additionalPrompts.length > MEMORY_REMOTE_MAX_ADDITIONAL_PROMPTS) {
		throw new RemoteProtocolError(`additionalPrompts exceeds ${MEMORY_REMOTE_MAX_ADDITIONAL_PROMPTS} entries`)
	}
	const deliveredFactKeys = [...(input.deliveredFactKeys ?? [])]
	if (deliveredFactKeys.length > MEMORY_REMOTE_MAX_DELIVERED_KEYS) {
		throw new RemoteProtocolError(`deliveredFactKeys exceeds ${MEMORY_REMOTE_MAX_DELIVERED_KEYS} entries`)
	}
	for (const key of deliveredFactKeys) {
		if (!DELIVERED_KEY_RE.test(key)) {
			throw new RemoteProtocolError("deliveredFactKeys entries must be 40 lowercase hex characters")
		}
	}
	return {
		organizationId: input.organizationId,
		prompt: input.prompt,
		...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
		topK: input.topK,
		mode: input.mode,
		retrievalScope: input.retrievalScope,
		...(additionalPrompts.length > 0 ? { additionalPrompts } : {}),
		...(deliveredFactKeys.length > 0 ? { deliveredFactKeys } : {}),
	}
}

export interface RemoteFactAttribute {
	key: string
	stringValue?: string
	numberValue?: number
	booleanValue?: boolean
}

/**
 * Presence-correct lifecycle metadata. Every field is optional: legacy rows
 * arrive with no metadata at all, and `false`/`0` are meaningful values that
 * must survive as present rather than being dropped.
 */
export interface RemoteFactMetadata {
	version?: number
	kind?: string
	source?: string
	episode?: string
	validOrder?: number
	validAt?: string
	confidence?: number
	derived?: boolean
	canonical?: boolean
	supportIds?: string[]
	supersedes?: string[]
	normalizedTextHash?: string
	attributes?: RemoteFactAttribute[]
	lane?: string
}

export interface RemoteFact {
	factId: string
	text: string
	sourceScope?: { kind?: string; projectKey?: string }
	createTime?: string
	metadata?: RemoteFactMetadata
}

export interface RemoteScoredFact {
	fact: RemoteFact
	score: number
	/** Safe, evidence-labelled projection. Raw text stays identity. */
	displayText?: string
}

export interface RemoteLookupFactsResponse {
	facts: RemoteScoredFact[]
}

function optionalNumber(record: Record<string, unknown>, key: string, what: string): number | undefined {
	const value = record[key]
	if (value === undefined || value === null) return undefined
	if (typeof value === "number" && Number.isFinite(value)) return value
	throw new RemoteProtocolError(`${what}.${key} must be a finite number`)
}

function optionalInt(record: Record<string, unknown>, key: string, what: string): number | undefined {
	const value = record[key]
	if (value === undefined || value === null) return undefined
	if (typeof value === "number" && Number.isInteger(value)) return value
	// protojson encodes int64 (e.g. validOrder) as a decimal string.
	if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value)
	throw new RemoteProtocolError(`${what}.${key} must be an integer`)
}

function optionalBoolean(record: Record<string, unknown>, key: string, what: string): boolean | undefined {
	const value = record[key]
	if (value === undefined || value === null) return undefined
	if (typeof value === "boolean") return value
	throw new RemoteProtocolError(`${what}.${key} must be a boolean`)
}

function optionalStringArray(record: Record<string, unknown>, key: string, what: string): string[] | undefined {
	const value = record[key]
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new RemoteProtocolError(`${what}.${key} must be an array of strings`)
	}
	return [...(value as string[])]
}

function decodeAttributes(raw: unknown, what: string): RemoteFactAttribute[] | undefined {
	if (raw === undefined || raw === null) return undefined
	if (!Array.isArray(raw)) throw new RemoteProtocolError(`${what} must be an array`)
	return raw.map((entry, index) => {
		const record = asRecord(entry, `${what}[${index}]`)
		const key = optionalString(record, "key", `${what}[${index}]`) ?? ""
		if (!key) throw new RemoteProtocolError(`${what}[${index}].key must be non-empty`)
		return {
			key,
			...(() => {
				const stringValue = optionalString(record, "stringValue", `${what}[${index}]`)
				return stringValue === undefined ? {} : { stringValue }
			})(),
			...(() => {
				const numberValue = optionalNumber(record, "numberValue", `${what}[${index}]`)
				return numberValue === undefined ? {} : { numberValue }
			})(),
			...(() => {
				const booleanValue = optionalBoolean(record, "booleanValue", `${what}[${index}]`)
				return booleanValue === undefined ? {} : { booleanValue }
			})(),
		}
	})
}

function decodeMetadata(raw: unknown, what: string): RemoteFactMetadata | undefined {
	if (raw === undefined || raw === null) return undefined
	const record = asRecord(raw, what)
	const attributes = decodeAttributes(record.attributes, `${what}.attributes`)
	const version = optionalInt(record, "version", what)
	const episode = optionalString(record, "episode", what)
	const validOrder = optionalInt(record, "validOrder", what)
	const validAt = optionalString(record, "validAt", what)
	const confidence = optionalNumber(record, "confidence", what)
	const derived = optionalBoolean(record, "derived", what)
	const canonical = optionalBoolean(record, "canonical", what)
	const supportIds = optionalStringArray(record, "supportIds", what)
	const supersedes = optionalStringArray(record, "supersedes", what)
	const normalizedTextHash = optionalString(record, "normalizedTextHash", what)
	const kind = optionalString(record, "kind", what)
	const source = optionalString(record, "source", what)
	const lane = optionalString(record, "lane", what)
	return {
		...(version === undefined ? {} : { version }),
		...(kind === undefined ? {} : { kind }),
		...(source === undefined ? {} : { source }),
		...(episode === undefined ? {} : { episode }),
		...(validOrder === undefined ? {} : { validOrder }),
		...(validAt === undefined ? {} : { validAt }),
		...(confidence === undefined ? {} : { confidence }),
		...(derived === undefined ? {} : { derived }),
		...(canonical === undefined ? {} : { canonical }),
		...(supportIds === undefined ? {} : { supportIds }),
		...(supersedes === undefined ? {} : { supersedes }),
		...(normalizedTextHash === undefined ? {} : { normalizedTextHash }),
		...(attributes === undefined ? {} : { attributes }),
		...(lane === undefined ? {} : { lane }),
	}
}

function decodeFact(raw: unknown): RemoteFact {
	const record = asRecord(raw, "fact")
	const factId = optionalString(record, "factId", "fact") ?? ""
	const text = optionalString(record, "text", "fact") ?? ""
	if (!factId) throw new RemoteProtocolError("fact.factId must be a non-empty string")
	if (!text) throw new RemoteProtocolError("fact.text must be a non-empty string")
	const createTime = optionalString(record, "createTime", "fact")
	let sourceScope: RemoteFact["sourceScope"]
	if (record.sourceScope !== undefined && record.sourceScope !== null) {
		const scope = asRecord(record.sourceScope, "fact.sourceScope")
		const kind = optionalString(scope, "kind", "fact.sourceScope")
		const projectKey = optionalString(scope, "projectKey", "fact.sourceScope")
		sourceScope = {
			...(kind === undefined ? {} : { kind }),
			...(projectKey === undefined ? {} : { projectKey }),
		}
	}
	const metadata = decodeMetadata(record.metadata, "fact.metadata")
	return {
		factId,
		text,
		...(sourceScope === undefined ? {} : { sourceScope }),
		...(createTime === undefined ? {} : { createTime }),
		...(metadata === undefined ? {} : { metadata }),
	}
}

export function decodeLookupFactsResponse(raw: unknown): RemoteLookupFactsResponse {
	const record = asRecord(raw, "lookup response")
	const facts = record.facts
	if (facts === undefined || facts === null) return { facts: [] }
	if (!Array.isArray(facts)) throw new RemoteProtocolError("lookup response.facts must be an array")
	return {
		facts: facts.map((entry, index) => {
			const scored = asRecord(entry, `facts[${index}]`)
			const score = scored.score
			if (typeof score !== "number" || !Number.isFinite(score)) {
				throw new RemoteProtocolError(`facts[${index}].score must be a finite number`)
			}
			const displayText = optionalString(scored, "displayText", `facts[${index}]`)
			return {
				fact: decodeFact(scored.fact),
				score,
				...(displayText === undefined ? {} : { displayText }),
			}
		}),
	}
}

/** True for a well-formed progressive delivery key. */
export function isDeliveredFactKey(value: string): boolean {
	return DELIVERED_KEY_RE.test(value)
}
