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
	MEMORY_REMOTE_INGEST_RETRY_DELAY_MS,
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

async function withTimeout<T>(
	work: (signal: AbortSignal) => Promise<T>,
	ms: number,
	controller: AbortController = new AbortController(),
): Promise<T> {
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
	/** Aborts the attempt currently on the wire when the scheduler disposes. */
	private activeAttempt: AbortController | undefined
	private readonly options: Required<
		Pick<IngestSchedulerOptions, "maxAttempts" | "maxPending" | "attemptTimeoutMs" | "retryDelayMs">
	> &
		IngestSchedulerOptions

	constructor(options: IngestSchedulerOptions) {
		// Apply the bounds AFTER the spread: an explicitly present `undefined`
		// (e.g. `maxAttempts: config.maxAttempts` with no value) would otherwise
		// overwrite the default — `maxPending: undefined` disables the queue cap,
		// and `maxAttempts: undefined` skips every delivery attempt.
		const { maxAttempts, maxPending, attemptTimeoutMs, retryDelayMs, ...rest } = options
		this.options = {
			...rest,
			maxAttempts: maxAttempts ?? MEMORY_REMOTE_INGEST_MAX_ATTEMPTS,
			maxPending: maxPending ?? MEMORY_REMOTE_INGEST_MAX_PENDING,
			attemptTimeoutMs: attemptTimeoutMs ?? MEMORY_REMOTE_INGEST_ATTEMPT_TIMEOUT_MS,
			retryDelayMs: retryDelayMs ?? MEMORY_REMOTE_INGEST_RETRY_DELAY_MS,
		}
	}

	/** False when paused, disposed, or the bounded queue is full. */
	enqueue(job: RemoteIngestJob): boolean {
		if (this.disposed) return false
		if (this.queue.length >= this.options.maxPending) return false
		this.queue.push(job)
		this.records.set(job.ingestionId, { ingestionId: job.ingestionId, state: "queued", attempts: 0 })
		this.scheduleDrain()
		return true
	}

	pause(): void {
		this.paused = true
	}

	resume(): void {
		this.paused = false
		this.scheduleDrain()
	}

	/** Stops delivery and drops unsent bodies. Accepted IDs stay for status. */
	dispose(): void {
		this.disposed = true
		// Abort the attempt on the wire: a late success must not flip a record
		// to accepted or emit status/telemetry from a torn-down runtime.
		this.activeAttempt?.abort()
		this.activeAttempt = undefined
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

	/**
	 * Queue one drain behind the current work. The chain must stay
	 * rejection-safe: a rejected drain would otherwise make every later
	 * `.then` skip and stop all delivery for the process.
	 */
	private scheduleDrain(): void {
		this.chain = this.chain
			.then(() => this.drain())
			.catch((err: unknown) => {
				console.error("[memory] remote ingest drain failed:", err instanceof Error ? err.message : err)
			})
	}

	/** Callbacks are telemetry/test hooks; their failure must not stop delivery. */
	private notify(callback: (() => void) | undefined): void {
		try {
			callback?.()
		} catch (err) {
			console.error("[memory] remote ingest callback failed:", err instanceof Error ? err.message : err)
		}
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
				const controller = new AbortController()
				this.activeAttempt = controller
				let retryable = false
				try {
					await withTimeout(
						(signal) => this.options.gateway.ingestSession(job.request, { signal }),
						this.options.attemptTimeoutMs,
						controller,
					)
					accepted = true
				} catch (err) {
					record.lastError = err instanceof Error ? err.message : String(err)
					retryable = isRetryableRemoteError(err)
				} finally {
					if (this.activeAttempt === controller) this.activeAttempt = undefined
				}
				// Disposal during the await owns the outcome: drop this span instead
				// of committing a late acceptance into the retired runtime.
				if (this.disposed) return
				if (accepted) break
				if (!retryable) break
				if (attempt < this.options.maxAttempts) await sleep(this.options.retryDelayMs * attempt)
			}
			this.queue.shift()
			if (accepted) {
				record.state = "accepted"
				record.lastError = undefined
				this.notify(() => this.options.onAccepted?.(job.ingestionId))
			} else {
				record.state = "failed"
				this.notify(() => this.options.onFailed?.(job.ingestionId, record.lastError ?? "delivery failed"))
			}
		}
	}
}
