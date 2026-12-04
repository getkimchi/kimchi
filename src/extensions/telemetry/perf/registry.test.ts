import { describe, expect, it } from "vitest"
import type { StartMark } from "./marks.js"
import { ActivityRegistry, PENDING_KEY } from "./registry.js"

const MARK: StartMark = { key: PENDING_KEY, t: 5, cpu: { user: 1, system: 2 } }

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
		reg.setPending("s1", MARK)
		reg.setPending("s2", MARK)
		expect(reg.getPending()?.oldSessionId).toBe("s2")
		reg.remove(PENDING_KEY)
		expect(reg.takeWasBusy()).toBe(true)
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("stores the mark and gives a replaced pending mark a fresh overlapped flag", () => {
		const { reg } = make()
		reg.setPending("s1", MARK)
		expect(reg.getPending()?.mark).toEqual(MARK)
		reg.add("other")
		expect(reg.isOverlapped(PENDING_KEY)).toBe(true)
		reg.remove("other")
		reg.setPending("s2", MARK)
		expect(reg.isOverlapped(PENDING_KEY)).toBe(false)
		expect(reg.getPending()?.oldSessionId).toBe("s2")
	})

	it("clears pending mark and its activity", () => {
		const { reg } = make()
		reg.setPending("s1", MARK)
		reg.clearPending()
		expect(reg.getPending()).toBeUndefined()
		reg.takeWasBusy()
		expect(reg.takeWasBusy()).toBe(false)
	})

	it("expires pending only after the cap", () => {
		const { reg, setNow } = make(1_000)
		reg.setPending("s1", MARK)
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

describe("ActivityRegistry overlap", () => {
	describe("isOverlapped", () => {
		it("a key added alone is not overlapped", () => {
			const { reg } = make()
			reg.add("a")
			expect(reg.isOverlapped("a")).toBe(false)
		})

		it("a key added while another is present marks both", () => {
			const { reg } = make()
			reg.add("a")
			reg.add("b")
			expect(reg.isOverlapped("a")).toBe(true)
			expect(reg.isOverlapped("b")).toBe(true)
		})

		it("overlap stays after the other key is removed", () => {
			const { reg } = make()
			reg.add("a")
			reg.add("b")
			reg.remove("b")
			expect(reg.isOverlapped("a")).toBe(true)
		})

		it("an absent key is not overlapped", () => {
			expect(make().reg.isOverlapped("x")).toBe(false)
		})

		it("adding the same key twice does not overlap it with itself", () => {
			const { reg } = make()
			reg.add("a")
			reg.add("a")
			expect(reg.isOverlapped("a")).toBe(false)
		})
	})
})
