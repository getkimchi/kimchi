import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { bumpMemoryResetEpoch, getMemoryResetEpoch } from "./session-toggle.js"

describe("memory reset epoch", () => {
	let root: string
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "kimchi-reset-epoch-"))
	})
	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	it("persists each reset externally so another process can consume it", () => {
		const before = getMemoryResetEpoch(root)
		bumpMemoryResetEpoch(root)
		expect(JSON.parse(readFileSync(join(root, "reset-epoch.json"), "utf-8"))).toEqual({ epoch: before + 1 })
		expect(getMemoryResetEpoch(root)).toBe(before + 1)

		writeFileSync(join(root, "reset-epoch.json"), JSON.stringify({ epoch: before + 7 }))
		expect(getMemoryResetEpoch(root)).toBe(before + 7)
		bumpMemoryResetEpoch(root)
		expect(getMemoryResetEpoch(root)).toBe(before + 8)
	})

	it("keeps epochs independent by root and increments an externally advanced marker", () => {
		const other = mkdtempSync(join(tmpdir(), "kimchi-reset-epoch-other-"))
		try {
			writeFileSync(join(root, "reset-epoch.json"), JSON.stringify({ epoch: 5 }))
			writeFileSync(join(other, "reset-epoch.json"), JSON.stringify({ epoch: 9 }))
			bumpMemoryResetEpoch(root)
			bumpMemoryResetEpoch(root)
			expect(getMemoryResetEpoch(root)).toBe(7)
			expect(getMemoryResetEpoch(other)).toBe(9)

			writeFileSync(join(root, "reset-epoch.json"), JSON.stringify({ epoch: 11 }))
			bumpMemoryResetEpoch(root)
			expect(getMemoryResetEpoch(root)).toBe(12)
			expect(getMemoryResetEpoch(other)).toBe(9)
		} finally {
			rmSync(other, { recursive: true, force: true })
		}
	})
})
