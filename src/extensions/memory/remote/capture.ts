/**
 * Remote capture: turn the CURRENT session's post-activation span into
 * bounded, strictly-redacted ingest requests.
 *
 * Product rules encoded here:
 * - Activation is a watermark. Everything already in the transcript at
 *   activation (including a loaded/replayed history) is a non-ingest
 *   baseline; only messages projected after it are eligible.
 * - Handed-off fingerprints are remembered for the process lifetime, so a
 *   compaction re-projection cannot re-upload what was already sent.
 * - Project and personal scopes never merge — the scope is part of both the
 *   fingerprint and the transmitted project id.
 * - Redaction is injected and must be fail-closed: a throw aborts the span
 *   before anything reaches the scheduler.
 */

import { createHash } from "node:crypto"
import type { SessionEntry } from "@earendil-works/pi-coding-agent"
import { extractMessages } from "../capture.js"
import {
	boundUtf8Text,
	captureMessageFingerprint,
	takeIncrementalSpan,
	transcriptContentHash,
} from "../capture-spans.js"
import { captureIncrementalMessages, MEMORY_REMOTE_MAX_TURN_BYTES } from "../config.js"
import type { RemoteIngestSessionPayload, RemoteSessionTurn } from "./protocol.js"

/** The narrow scheduler surface capture needs (the real one is RAM-only). */
export interface RemoteIngestSink {
	enqueue(job: { ingestionId: string; request: RemoteIngestSessionPayload }): boolean
}

export type RemoteCaptureOutcome = "idle" | "deferred" | "queued" | "inactive"

export interface RemoteCaptureOptions {
	sessionId: string
	/** "personal" or a project scope id; part of every fingerprint. */
	scope: string
	/** Omitted for personal scope. */
	projectId?: string
	scheduler: RemoteIngestSink
	/** Strict redactor; must throw on scanner/policy failure. */
	redact: (text: string) => Promise<string>
	increment?: number
	/** Opaque cursor prefix generator; defaults to the entry watermark. */
	cursor?: (watermark: number) => string
}

export interface RemoteCaptureState {
	/** Entry index that activation (or the last hand-off) consumed. */
	watermark: number | undefined
	/** Fingerprints already handed to the scheduler this process. */
	handedOff: Set<string>
}

const HANDED_OFF_CAP = 2048

function remember(state: RemoteCaptureState, fingerprint: string): void {
	state.handedOff.add(fingerprint)
	if (state.handedOff.size > HANDED_OFF_CAP) {
		const oldest = state.handedOff.values().next().value
		if (oldest !== undefined) state.handedOff.delete(oldest)
	}
}

export class RemoteCapture {
	private readonly options: RemoteCaptureOptions
	private readonly state: RemoteCaptureState
	private readonly increment: number

	constructor(
		options: RemoteCaptureOptions,
		state: RemoteCaptureState = { watermark: undefined, handedOff: new Set() },
	) {
		this.options = options
		this.state = state
		this.increment = options.increment ?? captureIncrementalMessages()
	}

	/**
	 * Watermark the current transcript as "already existed". Called at the
	 * session's first agent start and after an explicit reset; never sends.
	 */
	activate(entries: readonly SessionEntry[]): void {
		this.state.watermark = entries.length
	}

	/** True once a watermark exists for this runtime. */
	get active(): boolean {
		return this.state.watermark !== undefined
	}

	get handedOffCount(): number {
		return this.state.handedOff.size
	}

	/**
	 * Re-watermark after compaction or resume. Handed-off fingerprints are
	 * retained so the restructured projection cannot re-upload old spans.
	 */
	rebase(entries: readonly SessionEntry[]): void {
		this.state.watermark = entries.length
	}

	/**
	 * Project the new span and hand it to the scheduler.
	 * `force` captures the shutdown tail regardless of the increment.
	 */
	async capture(entries: readonly SessionEntry[], options: { force?: boolean } = {}): Promise<RemoteCaptureOutcome> {
		if (this.state.watermark === undefined) return "inactive"
		const span = takeIncrementalSpan(entries.length, this.state.watermark)
		const slice = entries.slice(span.start, span.end)
		// Position = absolute index in the entry projection. Remembering it with
		// the fingerprint scopes replay suppression to the same slot: a new turn
		// that repeats earlier text (a later "yes") gets a different position and
		// is still captured, while the same slot reappearing after a compaction
		// re-projection is not re-uploaded.
		const projected = extractMessages(slice)
			.filter((message) => message.content.trim().length > 0)
			.map((message, index) => ({ message, position: span.start + index }))
		const fresh = projected.filter(
			({ message, position }) =>
				!this.state.handedOff.has(captureMessageFingerprint(message, this.options.scope, position)),
		)
		if (fresh.length === 0) {
			// Nothing new: consume the span so later events do not rescan it.
			this.state.watermark = span.nextMark
			return "idle"
		}
		if (!options.force && fresh.length < this.increment) return "idle"

		const turns = await this.shapeTurns(fresh.map(({ message }) => message))
		if (turns.length === 0) {
			this.state.watermark = span.nextMark
			return "idle"
		}
		const contentSha256 = transcriptContentHash(turns.map((turn) => ({ role: turn.role, content: turn.text })))
		const cursor = this.options.cursor?.(span.nextMark) ?? `v1:${this.options.scope}:${span.nextMark}`
		const ingestionId = createHash("sha256")
			.update(`${this.options.scope}\u0000${this.options.sessionId}\u0000${cursor}\u0000${contentSha256}`)
			.digest("hex")
			.slice(0, 32)
		const request: RemoteIngestSessionPayload = {
			ingestionId,
			...(this.options.projectId === undefined ? {} : { projectId: this.options.projectId }),
			sessionId: this.options.sessionId,
			sourceCursor: cursor,
			turns,
			contentSha256,
		}
		if (!this.options.scheduler.enqueue({ ingestionId, request })) return "deferred"

		this.state.watermark = span.nextMark
		for (const { message, position } of fresh) {
			remember(this.state, captureMessageFingerprint(message, this.options.scope, position))
		}
		return "queued"
	}

	/**
	 * Strictly redact each turn, then bound it to the server's byte limit.
	 * A redactor failure propagates — the caller must not enqueue anything.
	 */
	private async shapeTurns(messages: ReadonlyArray<{ role: string; content: string }>): Promise<RemoteSessionTurn[]> {
		const turns: RemoteSessionTurn[] = []
		for (const message of messages) {
			const redacted = await this.options.redact(message.content)
			const bounded = boundUtf8Text(redacted, MEMORY_REMOTE_MAX_TURN_BYTES).trim()
			if (!bounded) continue
			turns.push({ role: message.role, text: bounded })
		}
		return turns
	}
}
