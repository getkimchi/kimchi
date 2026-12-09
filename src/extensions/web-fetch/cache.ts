/**
 * Session-scoped in-memory cache for web_fetch results.
 *
 * Keyed by URL, format, and egress policy. Entries expire after a configurable
 * TTL (default 15 minutes). The cache is cleared on session shutdown.
 */

import type { EgressPolicy } from "./egress/policy.js"

/** Default TTL in milliseconds (15 minutes). */
const DEFAULT_TTL_MS = 15 * 60 * 1000

/** Default maximum number of cache entries before eviction kicks in. */
export const MAX_ENTRIES = 100

export interface CacheEntry {
	/** The fully rendered tool output (metadata header + content body). */
	output: string
	/** Timestamp when the entry was stored (Date.now()). */
	storedAt: number
}

export interface CacheOptions {
	ttlMs?: number
	maxEntries?: number
}

export class Cache {
	private readonly store = new Map<string, CacheEntry>()
	private readonly ttlMs: number
	private readonly maxEntries: number

	constructor(options?: CacheOptions) {
		this.ttlMs = options?.ttlMs ?? DEFAULT_TTL_MS
		this.maxEntries = options?.maxEntries ?? MAX_ENTRIES
	}

	static key(url: string, format: string, policy: EgressPolicy): string {
		return `${url}::${format}::${policy.allowPrivateNetworks ? "private-networks" : "public-only"}`
	}

	/**
	 * Look up a cached result. Returns the output string on hit, or `undefined`
	 * on miss or expiry. Expired entries are evicted on access.
	 */
	get(url: string, format: string, policy: EgressPolicy): string | undefined {
		const key = Cache.key(url, format, policy)
		const entry = this.store.get(key)
		if (!entry) return undefined

		if (Date.now() - entry.storedAt > this.ttlMs) {
			this.store.delete(key)
			return undefined
		}

		return entry.output
	}

	/** Store a result in the cache. Evicts the oldest entry when at capacity. */
	set(url: string, format: string, policy: EgressPolicy, output: string): void {
		const key = Cache.key(url, format, policy)

		// Evict oldest entry if at capacity (skip if we're overwriting an existing key)
		if (this.store.size >= this.maxEntries && !this.store.has(key)) {
			let oldestKey: string | undefined
			let oldestTime = Number.POSITIVE_INFINITY
			for (const [k, v] of this.store) {
				if (v.storedAt < oldestTime) {
					oldestTime = v.storedAt
					oldestKey = k
				}
			}
			if (oldestKey) this.store.delete(oldestKey)
		}

		this.store.set(key, { output, storedAt: Date.now() })
	}

	/** Clear all cached entries. Called on session shutdown. */
	clear(): void {
		this.store.clear()
	}

	/** Number of entries currently in the cache. */
	get size(): number {
		return this.store.size
	}
}

// ---------------------------------------------------------------------------
// Default singleton — keeps the same module-level API for consumers.
// ---------------------------------------------------------------------------

const defaultCache = new Cache()

export function cacheGet(url: string, format: string, policy: EgressPolicy): string | undefined {
	return defaultCache.get(url, format, policy)
}

export function cacheSet(url: string, format: string, policy: EgressPolicy, output: string): void {
	defaultCache.set(url, format, policy, output)
}

export function cacheClear(): void {
	defaultCache.clear()
}

export function cacheSize(): number {
	return defaultCache.size
}
