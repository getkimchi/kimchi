import { describe, expect, it } from "vitest"
import { defaultWorkspaceName } from "./default-name.js"

/** A random source that returns the given values in turn. */
function sequence(...values: number[]): () => number {
	let i = 0
	return () => values[i++] ?? 0
}

describe("defaultWorkspaceName", () => {
	it("joins an adjective, a noun and a 4-character hex suffix", () => {
		expect(defaultWorkspaceName()).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/)
	})

	it("picks the first words and pads the suffix at the low end", () => {
		expect(defaultWorkspaceName(sequence(0, 0, 0))).toBe("swift-falcon-0000")
	})

	it("picks the last words and the largest suffix at the high end", () => {
		const almostOne = 1 - Number.EPSILON
		expect(defaultWorkspaceName(sequence(almostOne, almostOne, almostOne))).toBe("radiant-prairie-ffff")
	})

	it("matches the console's example name", () => {
		// noble is adjective 13 of 16, willow is noun 8 of 16, 0x281e = 10270.
		expect(defaultWorkspaceName(sequence(13 / 16, 8 / 16, 10270 / 65536))).toBe("noble-willow-281e")
	})

	it("stays inside the lists when the random source returns 1", () => {
		expect(defaultWorkspaceName(sequence(1, 1, 0))).toBe("swift-falcon-0000")
	})
})
