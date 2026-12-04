// Cloudflare 520-522 (origin failures) are transient for the
// Cloudflare-fronted gateway, alongside 524 (origin timeout).
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504, 520, 521, 522, 524])

/**
 * Whether a gateway HTTP status is retryable (rate limit, origin failures,
 * Cloudflare 5xx family incl. 524). Callers that surface errors use this to
 * distinguish "retry later" from "will never succeed" — see the memory
 * capture worker's poison classification.
 */
export function isRetryableStatus(status: number): boolean {
	return RETRYABLE_STATUSES.has(status)
}
// Default retry budget for kimchi backend calls when the caller passes no retry
// option. Deliberately independent of config's RETRY_DEFAULTS, which seeds
// pi's chat retry policy — a different concern with a much smaller budget.
const DEFAULT_MAX_RETRIES = 10
const BASE_DELAY_MS = 1_000
const MAX_DELAY_MS = 60_000
const BACKOFF_FACTOR = 2

export interface RateLimitedInfo {
	/** The 429 status (only 429 is reported; 5xx retries are not). */
	status: number
	/** The delay this client will sleep before retrying, jitter included. */
	delayMs: number
	/** Server-requested wait from Retry-After, or null when the header is absent. */
	retryAfterMs: number | null
}

export interface FetchWithRetryOptions {
	timeoutMs?: number
	/** Retries after the initial attempt. */
	retry?: { maxRetries?: number }
	signal?: AbortSignal
	fetchImpl?: typeof globalThis.fetch
	/**
	 * Opt-in: adds uniform jitter in [0, min(retryAfterMs, cap)) on top of a
	 * Retry-After floor so clients given the same header do not wake together.
	 * Applies only to responses that carry a Retry-After header; a 429 without
	 * one keeps the plain computed backoff. Unset keeps the legacy behaviour
	 * byte-for-byte.
	 */
	retryAfterJitterMs?: number
	/** Opt-in: called on each 429 before the retry sleep, with the delay chosen. */
	onRateLimited?: (info: RateLimitedInfo) => void
}

/**
 * Exponential backoff with full jitter.
 * delay = min(BASE * FACTOR^(attempt-1), MAX) * random()
 * Floor of 100ms to avoid busy-loops.
 */
export function computeRetryDelayMs(attempt: number, random: () => number = Math.random): number {
	const planned = Math.min(BASE_DELAY_MS * BACKOFF_FACTOR ** (attempt - 1), MAX_DELAY_MS)
	return Math.max(planned * random(), 100)
}

function isRetryableResponse(response: Response): boolean {
	return RETRYABLE_STATUSES.has(response.status)
}

export function parseRetryAfterHeader(value: string | null): number | null {
	if (!value) return null
	const seconds = Number(value)
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
	const dateMs = Date.parse(value)
	if (!Number.isNaN(dateMs)) return Math.max(dateMs - Date.now(), 0)
	return null
}

export function parseRetryAfterMs(response: Response): number | null {
	return parseRetryAfterHeader(response.headers.get("retry-after"))
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason)
			return
		}
		const timer = setTimeout(resolve, ms)
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer)
				reject(signal.reason)
			},
			{ once: true },
		)
	})
}

export async function fetchWithRetry(
	url: string,
	init?: RequestInit,
	options?: FetchWithRetryOptions,
): Promise<Response> {
	const fetchFn = options?.fetchImpl ?? globalThis.fetch
	const timeoutMs = options?.timeoutMs ?? 30_000
	const maxRetries = Math.max(options?.retry?.maxRetries ?? DEFAULT_MAX_RETRIES, 0)
	const maxAttempts = maxRetries + 1

	let lastError: unknown

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const ctrl = new AbortController()
		const timer = setTimeout(() => ctrl.abort(), timeoutMs)
		const signal = options?.signal ? AbortSignal.any([ctrl.signal, options.signal]) : ctrl.signal

		try {
			const response = await fetchFn(url, { ...init, signal })
			clearTimeout(timer)

			if (!isRetryableResponse(response) || attempt === maxAttempts) {
				return response
			}

			// Drain body so the connection can be reused
			await response.body?.cancel().catch(() => {})

			lastError = new Error(`HTTP ${response.status}`)

			const retryAfterMs = parseRetryAfterMs(response)
			const computedDelay = computeRetryDelayMs(attempt)
			let delay = retryAfterMs !== null ? Math.max(computedDelay, retryAfterMs) : computedDelay
			if (retryAfterMs !== null && options?.retryAfterJitterMs !== undefined && options.retryAfterJitterMs > 0) {
				const spread = Math.min(retryAfterMs, options.retryAfterJitterMs)
				delay += Math.random() * spread
			}
			if (response.status === 429) {
				options?.onRateLimited?.({ status: 429, delayMs: delay, retryAfterMs })
			}
			await abortableDelay(delay, options?.signal)
		} catch (error) {
			clearTimeout(timer)

			// If caller aborted, don't retry
			if (options?.signal?.aborted) throw error

			if (attempt === maxAttempts) throw error

			lastError = error

			const delay = computeRetryDelayMs(attempt)
			await abortableDelay(delay, options?.signal)
		}
	}

	throw lastError
}

/** Reads at most `limit` bytes, keeping status and headers; abort or an oversized body stops the stream. */
export async function boundedResponse(
	response: Response,
	limit: number,
	signal: AbortSignal,
	message: string,
): Promise<Response> {
	const reader = response.body?.getReader()
	if (!reader) return response
	let abort: (() => void) | undefined
	const aborted = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason)
		signal.addEventListener("abort", abort, { once: true })
	})
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			signal.throwIfAborted()
			const chunk = await Promise.race([reader.read(), aborted])
			if (chunk.done) break
			size += chunk.value.byteLength
			if (size > limit) throw new Error(message)
			chunks.push(chunk.value)
		}
		return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers })
	} finally {
		if (abort) signal.removeEventListener("abort", abort)
		void reader.cancel().catch(() => {})
	}
}
