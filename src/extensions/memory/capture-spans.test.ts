import { describe, expect, it } from "vitest"
import {
	boundUtf8Text,
	captureMessageFingerprint,
	takeIncrementalSpan,
	transcriptContentHash,
	utf8Length,
} from "./capture-spans.js"

describe("takeIncrementalSpan", () => {
	it("never overlaps or rewinds the mark", () => {
		expect(takeIncrementalSpan(10, 0)).toEqual({ start: 0, end: 10, nextMark: 10 })
		expect(takeIncrementalSpan(10, 10)).toEqual({ start: 10, end: 10, nextMark: 10 })
		expect(takeIncrementalSpan(12, 10)).toEqual({ start: 10, end: 12, nextMark: 12 })
	})

	it("clamps a mark that outlived a shorter projection", () => {
		expect(takeIncrementalSpan(3, 9)).toEqual({ start: 3, end: 3, nextMark: 3 })
	})
})

describe("captureMessageFingerprint", () => {
	const message = { role: "user", content: "use tabs, not spaces" }

	it("is stable for identical scoped content at the same position", () => {
		expect(captureMessageFingerprint(message, "castai/kimchi", 3)).toBe(
			captureMessageFingerprint({ ...message }, "castai/kimchi", 3),
		)
	})

	it("separates scopes, positions, roles and changed text", () => {
		const base = captureMessageFingerprint(message, "castai/kimchi", 3)
		expect(captureMessageFingerprint(message, "castai/other", 3)).not.toBe(base)
		expect(captureMessageFingerprint(message, "castai/kimchi", 4)).not.toBe(base)
		expect(captureMessageFingerprint({ ...message, role: "assistant" }, "castai/kimchi", 3)).not.toBe(base)
		expect(captureMessageFingerprint({ ...message, content: "use spaces" }, "castai/kimchi", 3)).not.toBe(base)
	})
})

describe("transcriptContentHash", () => {
	it("matches the server's canonical domain-separated hash", () => {
		const turns = [
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
		]
		// Reference computed by the server's Go algorithm
		// (kimchi-memory/transcript-sha256/v1, length-prefixed role/text).
		expect(transcriptContentHash(turns)).toBe("5d07606a6587c53937eabf919a3a9a44810f847b7417edc0912b02ea34aa8c39")
		expect(transcriptContentHash(turns)).toBe(transcriptContentHash([...turns]))
		expect(transcriptContentHash(turns)).not.toBe(transcriptContentHash([{ role: "user", content: "a" }]))
	})
})

describe("boundUtf8Text", () => {
	it("leaves text within budget untouched", () => {
		expect(boundUtf8Text("short", 100)).toBe("short")
	})

	it("keeps head and tail under an explicit elision marker", () => {
		const text = `${"H".repeat(200)}${"T".repeat(200)}`
		const bounded = boundUtf8Text(text, 120)
		expect(utf8Length(bounded)).toBeLessThanOrEqual(120)
		expect(bounded).toContain("…[elided]…")
		expect(bounded.startsWith("H")).toBe(true)
		expect(bounded.endsWith("T")).toBe(true)
		expect(boundUtf8Text(text, 120)).toBe(bounded)
	})

	it("never splits a multi-byte character", () => {
		const text = "😀".repeat(100)
		const bounded = boundUtf8Text(text, 101)
		expect(utf8Length(bounded)).toBeLessThanOrEqual(101)
		expect(bounded).not.toContain("\uFFFD")
	})
})
