/**
 * Process-wide in-flight limiter with a shared cooldown.
 *
 * `acquire()` resolves with a release function once a slot is free and no
 * cooldown is active. `pause(ms)` blocks NEW acquires for `ms` (already
 * granted slots are untouched) so that one 429 pauses every queued caller
 * instead of letting each retry into the same window. Total applied pause
 * is capped by `maxPauseMs` per `resetPauseBudget()` window, so a long
 * rate-limit storm cannot stall a drain past its inactivity watchdog.
 */
export interface ConcurrencyLimiterOptions {
	/** Maximum slots held at once; values below 1 are clamped to 1. */
	maxInFlight: number
	/** Total cooldown time that `pause` may apply until `resetPauseBudget`. */
	maxPauseMs: number
	/** Injectable clock for tests. */
	now?: () => number
}

export interface ConcurrencyLimiterStats {
	/** Acquires that had to queue behind a full limit or an active pause. */
	queuedAcquires: number
	/** Cooldown milliseconds actually applied (after budget clipping). */
	pausedMs: number
}

export interface ConcurrencyLimiter {
	acquire(signal?: AbortSignal): Promise<() => void>
	pause(durationMs: number): void
	resetPauseBudget(): void
	stats(): ConcurrencyLimiterStats
}

interface Waiter {
	grant: () => void
}

export function createConcurrencyLimiter(options: ConcurrencyLimiterOptions): ConcurrencyLimiter {
	const maxInFlight = Math.max(1, Math.floor(options.maxInFlight))
	const now = options.now ?? Date.now
	let active = 0
	let pausedUntil = 0
	let pauseBudgetLeft = Math.max(0, options.maxPauseMs)
	let timer: ReturnType<typeof setTimeout> | undefined
	const waiters: Waiter[] = []
	const counters: ConcurrencyLimiterStats = { queuedAcquires: 0, pausedMs: 0 }

	function pump(): void {
		if (timer !== undefined) {
			clearTimeout(timer)
			timer = undefined
		}
		const waitMs = pausedUntil - now()
		if (waitMs > 0) {
			if (waiters.length > 0) timer = setTimeout(pump, waitMs)
			return
		}
		while (active < maxInFlight && waiters.length > 0) {
			const next = waiters.shift()
			if (next === undefined) break
			active += 1
			next.grant()
		}
	}

	return {
		acquire(signal?: AbortSignal): Promise<() => void> {
			if (signal?.aborted) return Promise.reject(signal.reason)
			return new Promise<() => void>((resolve, reject) => {
				const waiter: Waiter = {
					grant: () => {
						signal?.removeEventListener("abort", onAbort)
						let released = false
						resolve(() => {
							if (released) return
							released = true
							active -= 1
							pump()
						})
					},
				}
				const onAbort = (): void => {
					const index = waiters.indexOf(waiter)
					if (index >= 0) waiters.splice(index, 1)
					reject(signal?.reason)
				}
				const queued = active >= maxInFlight || pausedUntil > now() || waiters.length > 0
				if (queued) counters.queuedAcquires += 1
				waiters.push(waiter)
				signal?.addEventListener("abort", onAbort, { once: true })
				pump()
			})
		},
		pause(durationMs: number): void {
			const current = now()
			// Overlapping pauses do not stack: only the extension beyond the active
			// pause's end is new cooldown, and only that extension is charged.
			const extension = Math.max(0, current + Math.max(durationMs, 0) - Math.max(pausedUntil, current))
			const applied = Math.min(extension, pauseBudgetLeft)
			if (applied <= 0) return
			pauseBudgetLeft -= applied
			counters.pausedMs += applied
			pausedUntil = Math.max(pausedUntil, current) + applied
			pump()
		},
		resetPauseBudget(): void {
			pauseBudgetLeft = Math.max(0, options.maxPauseMs)
		},
		stats(): ConcurrencyLimiterStats {
			return { ...counters }
		},
	}
}
