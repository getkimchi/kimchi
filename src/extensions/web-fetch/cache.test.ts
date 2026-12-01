import { describe, expect, it, vi } from "vitest"
import { Cache, MAX_ENTRIES } from "./cache.js"
import type { EgressPolicy } from "./egress/policy.js"

const PUBLIC_ONLY: EgressPolicy = { allowPrivateNetworks: false }
const PRIVATE_NETWORKS: EgressPolicy = { allowPrivateNetworks: true }

describe("Cache.key", () => {
	it("combines URL and format with :: separator", () => {
		expect(Cache.key("https://example.com/", "markdown", PUBLIC_ONLY)).toBe(
			"https://example.com/::markdown::public-only",
		)
	})

	it("produces different keys for different formats", () => {
		const md = Cache.key("https://example.com/", "markdown", PUBLIC_ONLY)
		const txt = Cache.key("https://example.com/", "text", PUBLIC_ONLY)
		const html = Cache.key("https://example.com/", "html", PUBLIC_ONLY)
		expect(md).not.toBe(txt)
		expect(md).not.toBe(html)
		expect(txt).not.toBe(html)
	})

	it("produces different keys for different URLs", () => {
		const a = Cache.key("https://a.com/", "markdown", PUBLIC_ONLY)
		const b = Cache.key("https://b.com/", "markdown", PUBLIC_ONLY)
		expect(a).not.toBe(b)
	})
})

describe("get / set", () => {
	it("returns undefined on cache miss", () => {
		const cache = new Cache()
		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
	})

	it("returns stored value on cache hit", () => {
		const cache = new Cache()
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "cached output")
		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBe("cached output")
	})

	it("returns undefined for same URL but different format", () => {
		const cache = new Cache()
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "md output")
		expect(cache.get("https://example.com/", "text", PUBLIC_ONLY)).toBeUndefined()
	})

	it("overwrites existing entry for same key", () => {
		const cache = new Cache()
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "first")
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "second")
		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBe("second")
	})

	it("stores entries for multiple URLs independently", () => {
		const cache = new Cache()
		cache.set("https://a.com/", "markdown", PUBLIC_ONLY, "output A")
		cache.set("https://b.com/", "markdown", PUBLIC_ONLY, "output B")
		expect(cache.get("https://a.com/", "markdown", PUBLIC_ONLY)).toBe("output A")
		expect(cache.get("https://b.com/", "markdown", PUBLIC_ONLY)).toBe("output B")
	})

	it("entries stored under the opt-in are not served under the public-only policy", () => {
		const cache = new Cache()
		cache.set("https://example.com/", "markdown", PRIVATE_NETWORKS, "private output")

		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://example.com/", "markdown", PRIVATE_NETWORKS)).toBe("private output")
	})
})

describe("TTL expiry", () => {
	it("returns undefined after TTL has elapsed", () => {
		const cache = new Cache({ ttlMs: 100 })
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "cached")

		vi.useFakeTimers()
		vi.advanceTimersByTime(150)

		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		vi.useRealTimers()
	})

	it("returns value within TTL", () => {
		const cache = new Cache({ ttlMs: 1000 })
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "cached")

		expect(cache.get("https://example.com/", "markdown", PUBLIC_ONLY)).toBe("cached")
	})

	it("evicts expired entry on access", () => {
		const cache = new Cache({ ttlMs: 100 })
		cache.set("https://example.com/", "markdown", PUBLIC_ONLY, "cached")
		expect(cache.size).toBe(1)

		vi.useFakeTimers()
		vi.advanceTimersByTime(150)

		cache.get("https://example.com/", "markdown", PUBLIC_ONLY) // triggers eviction
		expect(cache.size).toBe(0)
		vi.useRealTimers()
	})
})

describe("clear", () => {
	it("removes all entries", () => {
		const cache = new Cache()
		cache.set("https://a.com/", "markdown", PUBLIC_ONLY, "a")
		cache.set("https://b.com/", "text", PUBLIC_ONLY, "b")
		cache.set("https://c.com/", "html", PUBLIC_ONLY, "c")
		expect(cache.size).toBe(3)

		cache.clear()
		expect(cache.size).toBe(0)
		expect(cache.get("https://a.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://b.com/", "text", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://c.com/", "html", PUBLIC_ONLY)).toBeUndefined()
	})

	it("is safe to call on empty cache", () => {
		const cache = new Cache()
		expect(cache.size).toBe(0)
		cache.clear() // should not throw
		expect(cache.size).toBe(0)
	})
})

describe("size", () => {
	it("returns 0 for empty cache", () => {
		const cache = new Cache()
		expect(cache.size).toBe(0)
	})

	it("reflects number of stored entries", () => {
		const cache = new Cache()
		cache.set("https://a.com/", "markdown", PUBLIC_ONLY, "a")
		expect(cache.size).toBe(1)
		cache.set("https://b.com/", "text", PUBLIC_ONLY, "b")
		expect(cache.size).toBe(2)
	})
})

describe("cache eviction", () => {
	it("evicts the oldest entry when inserting beyond maxEntries", () => {
		const cache = new Cache()
		for (let i = 0; i < MAX_ENTRIES; i++) {
			cache.set(`https://${i}.com/`, "markdown", PUBLIC_ONLY, `output-${i}`)
		}
		expect(cache.size).toBe(MAX_ENTRIES)

		// Insert one more — should evict entry 0 (the oldest)
		cache.set("https://new.com/", "markdown", PUBLIC_ONLY, "new-output")
		expect(cache.size).toBe(MAX_ENTRIES)
		expect(cache.get("https://0.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://new.com/", "markdown", PUBLIC_ONLY)).toBe("new-output")
	})

	it("retains newest entries and evicts oldest", () => {
		const cache = new Cache()
		for (let i = 0; i < MAX_ENTRIES; i++) {
			cache.set(`https://${i}.com/`, "markdown", PUBLIC_ONLY, `output-${i}`)
		}

		// Insert 3 more entries — should evict entries 0, 1, 2
		cache.set("https://new-a.com/", "markdown", PUBLIC_ONLY, "a")
		cache.set("https://new-b.com/", "markdown", PUBLIC_ONLY, "b")
		cache.set("https://new-c.com/", "markdown", PUBLIC_ONLY, "c")

		expect(cache.size).toBe(MAX_ENTRIES)

		// Oldest 3 evicted
		expect(cache.get("https://0.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://1.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://2.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()

		// Newest 3 present
		expect(cache.get("https://new-a.com/", "markdown", PUBLIC_ONLY)).toBe("a")
		expect(cache.get("https://new-b.com/", "markdown", PUBLIC_ONLY)).toBe("b")
		expect(cache.get("https://new-c.com/", "markdown", PUBLIC_ONLY)).toBe("c")

		// Last original entry still present
		expect(cache.get(`https://${MAX_ENTRIES - 1}.com/`, "markdown", PUBLIC_ONLY)).toBe(`output-${MAX_ENTRIES - 1}`)
	})

	it("does not evict when overwriting an existing key at capacity", () => {
		const cache = new Cache()
		for (let i = 0; i < MAX_ENTRIES; i++) {
			cache.set(`https://${i}.com/`, "markdown", PUBLIC_ONLY, `output-${i}`)
		}

		// Overwrite existing key — should NOT evict anything
		cache.set("https://0.com/", "markdown", PUBLIC_ONLY, "updated")
		expect(cache.size).toBe(MAX_ENTRIES)
		expect(cache.get("https://0.com/", "markdown", PUBLIC_ONLY)).toBe("updated")
		expect(cache.get("https://1.com/", "markdown", PUBLIC_ONLY)).toBe("output-1")
	})

	it("respects custom maxEntries option", () => {
		const cache = new Cache({ maxEntries: 3 })
		cache.set("https://a.com/", "markdown", PUBLIC_ONLY, "a")
		cache.set("https://b.com/", "markdown", PUBLIC_ONLY, "b")
		cache.set("https://c.com/", "markdown", PUBLIC_ONLY, "c")
		cache.set("https://d.com/", "markdown", PUBLIC_ONLY, "d")

		expect(cache.size).toBe(3)
		expect(cache.get("https://a.com/", "markdown", PUBLIC_ONLY)).toBeUndefined()
		expect(cache.get("https://d.com/", "markdown", PUBLIC_ONLY)).toBe("d")
	})
})
