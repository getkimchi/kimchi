/**
 * Pure helpers shared by the Local and Remote capture lanes: incremental
 * boundary bookkeeping, message fingerprints, and UTF-8-bounded turn text
 * shaping.
 *
 * These deliberately contain no I/O. Local's queue/hash-ledger behaviour
 * stays in capture.ts; Remote uses these helpers to decide which NEW span to
 * hand off and to make retries byte-identical.
 */
import { createHash } from "node:crypto"

export interface CaptureSpanMessage {
	role: string
	content: string
}

export interface IncrementalSpan {
	start: number
	end: number
	/** Mark to store after a successful hand-off. */
	nextMark: number
}

/**
 * Non-overlapping span from a runtime-local mark. `total` indexes the full
 * projection, never a dedupe-filtered subset — filtering first would shift
 * the boundary and silently skip fresh messages later.
 */
export function takeIncrementalSpan(total: number, mark: number): IncrementalSpan {
	const start = Math.max(0, Math.min(mark, total))
	return { start, end: total, nextMark: total }
}

/**
 * Stable fingerprint for one captured message at its projection position.
 * The scope keeps lanes apart; the position keeps a genuinely new message
 * that repeats earlier text (a later "yes") distinct from the same message
 * reappearing in a re-projected span.
 */
export function captureMessageFingerprint(message: CaptureSpanMessage, scope: string, position: number): string {
	return createHash("sha256")
		.update(`${scope}\u0000${position}\u0000${message.role}\u0000${message.content}`)
		.digest("hex")
}

const TRANSCRIPT_HASH_DOMAIN = "kimchi-memory/transcript-sha256/v1"

function writeU64(hash: ReturnType<typeof createHash>, value: number): void {
	const buffer = Buffer.alloc(8)
	buffer.writeBigUInt64BE(BigInt(value))
	hash.update(buffer)
}

function writeBytes(hash: ReturnType<typeof createHash>, value: Buffer): void {
	writeU64(hash, value.length)
	hash.update(value)
}

function writeString(hash: ReturnType<typeof createHash>, value: string): void {
	writeBytes(hash, Buffer.from(value, "utf8"))
}

/**
 * The server's canonical transcript hash: a domain string, the turn count,
 * then length-prefixed role/text bytes. Must match
 * `services/kimchi-memory/internal/services/ingestion/transcriptHash`
 * byte-for-byte — a JSON hash is rejected as a mismatch.
 */
export function transcriptContentHash(turns: readonly CaptureSpanMessage[]): string {
	const hash = createHash("sha256")
	writeString(hash, TRANSCRIPT_HASH_DOMAIN)
	writeU64(hash, turns.length)
	for (const turn of turns) {
		writeString(hash, turn.role)
		writeString(hash, turn.content)
	}
	return hash.digest("hex")
}

const ELISION_MARKER = "…[elided]…"
const UTF8 = new TextEncoder()

/** UTF-8 byte length, matching protobuf `string.max_bytes`. */
export function utf8Length(text: string): number {
	return UTF8.encode(text).length
}

/**
 * Bound a string to `maxBytes` UTF-8 bytes, keeping its head and tail (a
 * tool receipt's column list and final verdict both matter) with an explicit
 * elision marker. Deterministic, so retries hash the same bytes.
 */
export function boundUtf8Text(text: string, maxBytes: number): string {
	if (utf8Length(text) <= maxBytes) return text
	const markerBytes = utf8Length(ELISION_MARKER)
	const budget = Math.max(0, maxBytes - markerBytes)
	const headBudget = Math.floor(budget * 0.7)
	const tailBudget = budget - headBudget
	return `${sliceUtf8(text, 0, headBudget)}${ELISION_MARKER}${sliceUtf8End(text, tailBudget)}`
}

/** Take the longest prefix whose UTF-8 encoding fits `maxBytes`. */
function sliceUtf8(text: string, startChars: number, maxBytes: number): string {
	let bytes = 0
	let result = ""
	for (const char of text.slice(startChars)) {
		const size = utf8Length(char)
		if (bytes + size > maxBytes) break
		bytes += size
		result += char
	}
	return result
}

/** Take the longest suffix whose UTF-8 encoding fits `maxBytes`. */
function sliceUtf8End(text: string, maxBytes: number): string {
	const chars = [...text]
	let bytes = 0
	let index = chars.length
	while (index > 0) {
		const size = utf8Length(chars[index - 1] as string)
		if (bytes + size > maxBytes) break
		bytes += size
		index -= 1
	}
	return chars.slice(index).join("")
}
