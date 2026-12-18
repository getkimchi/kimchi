import { beforeEach, describe, expect, it, vi } from "vitest"
import { type Identity, keptIdentity, resetIdentityCache } from "./identity.js"

const ENDPOINT = "https://api.example.com"
const ALICE: Identity = { orgId: "org-1", userId: "user-1" }
const BOB: Identity = { orgId: "org-1", userId: "user-2" }

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (err: unknown) => void
	const promise = new Promise<T>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

beforeEach(() => {
	resetIdentityCache()
})

describe("keptIdentity", () => {
	it("verifies once for the same token and endpoint and gives both calls the identity", async () => {
		const verify = vi.fn(async () => ALICE)
		await expect(keptIdentity("tok-a", ENDPOINT, verify)).resolves.toEqual(ALICE)
		await expect(keptIdentity("tok-a", ENDPOINT, verify)).resolves.toEqual(ALICE)
		expect(verify).toHaveBeenCalledTimes(1)
	})

	it("shares one verify between calls made while it is still pending", async () => {
		const pending = deferred<Identity>()
		const verify = vi.fn(() => pending.promise)
		const first = keptIdentity("tok-a", ENDPOINT, verify)
		const second = keptIdentity("tok-a", ENDPOINT, verify)
		pending.resolve(ALICE)
		await expect(first).resolves.toEqual(ALICE)
		await expect(second).resolves.toEqual(ALICE)
		expect(verify).toHaveBeenCalledTimes(1)
	})

	it("verifies again for another token and replaces the kept identity", async () => {
		const verifyA = vi.fn(async () => ALICE)
		const verifyB = vi.fn(async () => BOB)
		await keptIdentity("tok-a", ENDPOINT, verifyA)
		await expect(keptIdentity("tok-b", ENDPOINT, verifyB)).resolves.toEqual(BOB)
		await expect(keptIdentity("tok-b", ENDPOINT, verifyB)).resolves.toEqual(BOB)
		expect(verifyB).toHaveBeenCalledTimes(1)
		// Only one identity is kept, so going back to the first token checks again.
		await expect(keptIdentity("tok-a", ENDPOINT, verifyA)).resolves.toEqual(ALICE)
		expect(verifyA).toHaveBeenCalledTimes(2)
	})

	it("verifies again for another endpoint", async () => {
		const verify = vi.fn(async () => ALICE)
		await keptIdentity("tok-a", ENDPOINT, verify)
		await keptIdentity("tok-a", "https://other.example.com", verify)
		expect(verify).toHaveBeenCalledTimes(2)
	})

	it("tells an undefined endpoint apart from a URL", async () => {
		const verify = vi.fn(async () => ALICE)
		await keptIdentity("tok-a", undefined, verify)
		await keptIdentity("tok-a", undefined, verify)
		expect(verify).toHaveBeenCalledTimes(1)
		await keptIdentity("tok-a", ENDPOINT, verify)
		expect(verify).toHaveBeenCalledTimes(2)
	})

	it("does not keep a failed verify: the next call verifies again", async () => {
		const verify = vi.fn<() => Promise<Identity>>().mockRejectedValueOnce(new Error("offline"))
		verify.mockResolvedValue(ALICE)
		await expect(keptIdentity("tok-a", ENDPOINT, verify)).rejects.toThrow("offline")
		await expect(keptIdentity("tok-a", ENDPOINT, verify)).resolves.toEqual(ALICE)
		await expect(keptIdentity("tok-a", ENDPOINT, verify)).resolves.toEqual(ALICE)
		expect(verify).toHaveBeenCalledTimes(2)
	})

	it("gives calls made while a failing verify is pending the same error", async () => {
		const pending = deferred<Identity>()
		const verify = vi.fn(() => pending.promise)
		const first = keptIdentity("tok-a", ENDPOINT, verify)
		const second = keptIdentity("tok-a", ENDPOINT, verify)
		pending.reject(new Error("offline"))
		await expect(first).rejects.toThrow("offline")
		await expect(second).rejects.toThrow("offline")
		expect(verify).toHaveBeenCalledTimes(1)
	})

	it("does not let a late failure of an old entry clear a newer one", async () => {
		const old = deferred<Identity>()
		const oldCall = keptIdentity("tok-a", ENDPOINT, () => old.promise)
		const verifyB = vi.fn(async () => BOB)
		await keptIdentity("tok-b", ENDPOINT, verifyB)
		old.reject(new Error("offline"))
		await expect(oldCall).rejects.toThrow("offline")
		await expect(keptIdentity("tok-b", ENDPOINT, verifyB)).resolves.toEqual(BOB)
		expect(verifyB).toHaveBeenCalledTimes(1)
	})

	it("forgets the kept identity on reset", async () => {
		const verify = vi.fn(async () => ALICE)
		await keptIdentity("tok-a", ENDPOINT, verify)
		resetIdentityCache()
		await keptIdentity("tok-a", ENDPOINT, verify)
		expect(verify).toHaveBeenCalledTimes(2)
	})
})
