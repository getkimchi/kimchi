/**
 * Bounded in-memory ingest delivery for Remote capture.
 *
 * There is NO client outbox: Remote durability starts at the server's 202.
 * This scheduler therefore only holds a small, bounded queue of unsent spans
 * in RAM, retries retryable failures a fixed number of times, and releases
 * each redacted body as soon as the server accepts it. A process exit can
 * lose everything still queued — status wording must say so and never claim
 * facts were saved.
 */
import {
	MEMORY_REMOTE_INGEST_ATTEMPT_TIMEOUT_MS,
	MEMORY_REMOTE_INGEST_MAX_ATTEMPTS,
	MEMORY_REMOTE_INGEST_MAX_PENDING,
} from "../config.js"
import { isRetryableRemoteError, type RemoteMemoryGateway } from "./gateway.js"
import type { RemoteIngestSessionPayload } from "./protocol.js"

export type RemoteIngestState = "queued" | "retrying" | "accepted" | "failed"

export interface RemoteIngestJob {
	ingestionId: string
	request: RemoteIngestSessionPayload
}

export interface RemoteIngestRecord {
	ingestionId: string
	state: RemoteIngestState
	attempts: number
	lastError?: string
}

export interface RemoteIngestSummary {
	/** Spans waiting for their first transport attempt. */
	queued: number
	/** Spans between retry attempts. */
	retrying: number
	/** Spans the server accepted (202). Not facts committed. */
	accepted: number
	/** Spans that exhausted their bounded attempts. */
	failed: number
	records: RemoteIngestRecord[]
}

export interface IngestSchedulerOptions {
	gateway: Pick<RemoteMemoryGateway, "ingestSession">
	maxAttempts?: number
	maxPending?: number
	attemptTimeoutMs?: number
	/** Selection/generation gate; false pauses delivery but keeps the queue. */
	isActive?: () => boolean
	/** Called once per definite 202 (tests and telemetry). */
	onAccepted?: (ingestionId: string) => void
	onFailed?: (ingestionId: string, error: string) => void
	/** Delay between retry attempts. Tests pass 0. */
	retryDelayMs?: number
}

function sleep(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve()
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		timer.unref?.()
	})
}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), ms)
	timer.unref?.()
	try {
		return await work(controller.signal)
	} finally {
		clearTimeout(timer)
	}
}

export class InMemoryIngestScheduler {
	private readonly queue: RemoteIngestJob[] = []
	private readonly records = new Map<string, RemoteIngestRecord>()
	private chain: Promise<void> = Promise.resolve()
	private disposed = false
	private paused = false
	private readonly options: Required<
		Pick<IngestSchedulerOptions, "maxAttempts" | "maxPending" | "attemptTimeoutMs" | "retryDelayMs">
	> &
		IngestSchedulerOptions

	constructor(options: IngestSchedulerOptions) {
		this.options = {
			maxAttempts: options.maxAttempts ?? MEMORY_REMOTE_INGEST_MAX_ATTEMPTS,
			maxPending: options.maxPending ?? MEMORY_REMOTE_INGEST_MAX_PENDING,
			attemptTimeoutMs: options.attemptTimeoutMs ?? MEMORY_REMOTE_INGEST_ATTEMPT_TIMEOUT_MS,
			retryDelayMs: options.retryDelayMs ?? 0,
			...options,
		}
	}

	/** False when paused, disposed, or the bounded queue is full. */
	enqueue(job: RemoteIngestJob): boolean {
		if (this.disposed) return false
		if (this.queue.length >= this.options.maxPending) return false
		this.queue.push(job)
		this.records.set(job.ingestionId, { ingestionId: job.ingestionId, state: "queued", attempts: 0 })
		this.chain = this.chain.then(() => this.drain())
		return true
	}

	pause(): void {
		this.paused = true
	}

	resume(): void {
		this.paused = false
		this.chain = this.chain.then(() => this.drain())
	}

	/** Stops delivery and drops unsent bodies. Accepted IDs stay for status. */
	dispose(): void {
		this.disposed = true
		this.queue.length = 0
		for (const record of this.records.values()) {
			if (record.state === "queued" || record.state === "retrying") record.state = "failed"
		}
	}

	view(): RemoteIngestSummary {
		const records = [...this.records.values()]
		return {
			queued: records.filter((record) => record.state === "queued").length,
			retrying: records.filter((record) => record.state === "retrying").length,
			accepted: records.filter((record) => record.state === "accepted").length,
			failed: records.filter((record) => record.state === "failed").length,
			records,
		}
	}

	/** Ingestion ids the server accepted in this process (status refresh). */
	acceptedIngestionIds(): string[] {
		return [...this.records.values()]
			.filter((record) => record.state === "accepted")
			.map((record) => record.ingestionId)
	}

	/** Await all current work — tests and shutdown. */
	async settled(): Promise<void> {
		await this.chain
	}

	private isActive(): boolean {
		if (this.disposed || this.paused) return false
		return this.options.isActive ? this.options.isActive() : true
	}

	private async drain(): Promise<void> {
		while (this.queue.length > 0 && this.isActive()) {
			const job = this.queue[0] as RemoteIngestJob
			const record = this.records.get(job.ingestionId)
			if (!record) {
				this.queue.shift()
				continue
			}
			let accepted = false
			for (let attempt = 1; attempt <= this.options.maxAttempts; attempt += 1) {
				if (!this.isActive()) return
				record.attempts = attempt
				record.state = attempt === 1 ? "queued" : "retrying"
				try {
					await withTimeout(
						(signal) => this.options.gateway.ingestSession(job.request, { signal }),
						this.options.attemptTimeoutMs,
					)
					accepted = true
					break
				} catch (err) {
					record.lastError = err instanceof Error ? err.message : String(err)
					if (!isRetryableRemoteError(err)) break
					if (attempt < this.options.maxAttempts) await sleep(this.options.retryDelayMs * attempt)
				}
			}
			this.queue.shift()
			if (accepted) {
				record.state = "accepted"
				record.lastError = undefined
				this.options.onAccepted?.(job.ingestionId)
			} else {
				record.state = "failed"
				this.options.onFailed?.(job.ingestionId, record.lastError ?? "delivery failed")
			}
		}
	}
}
