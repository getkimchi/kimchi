import { describe, expect, it } from "vitest"
import { ActivityRegistry, PENDING_KEY } from "./registry.js"

function make(start = 1_000) {
	let now = start
	const reg = new ActivityRegistry(() => now)
	return {
		reg,
		setNow: (n: number) => {
			now = n
		},
	}
}

describe("ActivityRegistry", () => {
	it("reports not busy when empty", () => {
		expect(make().reg.takeWasBusy()).toBe(false)
	})

	it("reports busy for a key added and removed inside one window, then resets", () => {
		const { reg } = make()
		reg.add("a")
		reg.remove("a")
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("stays busy on later calls while a key is present", () => {
		const { reg } = make()
		reg.add("a")
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(true)
		reg.remove("a")
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("ignores removal of an unknown key", () => {
		const { reg } = make()
		expect(() => reg.remove("unknown")).not.toThrow()
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("keeps one pending key and the latest session id when set twice", () => {
		const { reg } = make()
		reg.setPending("s1")
		reg.setPending("s2")
		expect(reg.getPending()?.oldSessionId).toBe("s2")
		reg.remove(PENDING_KEY)
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("clears pending mark and its activity", () => {
		const { reg } = make()
		reg.setPending("s1")
		reg.clearPending()
		expect(reg.getPending()).toBeUndefined()
		reg.takeWasBusy()
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("expires pending only after the cap", () => {
		const { reg, setNow } = make(1_000)
		reg.setPending("s1")
		setNow(1_000 + 599_999)
		reg.expirePending()
		expect(reg.getPending()?.oldSessionId).toBe("s1")
		setNow(1_000 + 600_001)
		reg.expirePending()
		expect(reg.getPending()).toBeUndefined()
		reg.takeWasBusy()
		expect(reg.takeWasBusy()).toBe(false)
	})
})

describe("ActivityRegistry.track", () => {
	it("holds a fresh prefixed key while fn runs and removes it after", async () => {
		const { reg } = make()
		let seen = ""
		const result = await reg.track("load:test:", async (key) => {
			seen = key
			expect(reg.takeWasBusy()).toBe(true)
			expect(reg.takeWasBusy()).toBe(true)
			return 42
		})
		expect(result).toBe(42)
		expect(seen).toMatch(/^load:test:[0-9a-f-]{36}$/)
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("removes the key when fn throws and rethrows the error", async () => {
		const { reg } = make()
		await expect(
			reg.track("load:test:", async () => {
				throw new Error("boom")
			}),
		).rejects.toThrow("boom")
		reg.takeWasBusy()
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("uses a different key on each call", async () => {
		const { reg } = make()
		const keys: string[] = []
		await reg.track("k:", async (key) => {
			keys.push(key)
		})
		await reg.track("k:", async (key) => {
			keys.push(key)
		})
		expect(keys[0]).not.toBe(keys[1])
	})
})
