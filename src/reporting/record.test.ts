import { describe, expect, it } from "vitest"
import {
	cleanClientName,
	cleanSessionId,
	cleanTraceId,
	type ProblemRecord,
	parseRecord,
	recordMessage,
} from "./record.js"

const at = "2026-01-02T03:04:05.006Z"
const sessionId = "123e4567-e89b-42d3-a456-426614174000"
const traceId = "0123456789abcdef0123456789ABCDEF"

function validRecord(): ProblemRecord {
	return {
		v: 1,
		at,
		site: "model_request",
		reason: "bad_request",
		class: "issue",
		sessionId,
		traceId: traceId.toLowerCase(),
		values: { httpStatusCode: 400, retryable: false, model: "kimi-k3.1-pro" },
		error: {
			type: "Error",
			code: "ERR_BAD_REQUEST",
			message: "Unexpected token <text>",
			frames: [{ function: "run", filename: "runner.ts", lineno: 10, colno: 20 }],
		},
		facts: {
			version: "1.2.3",
			channel: "release",
			os: "darwin",
			arch: "arm64",
			runMode: "acp",
			clientName: "Editor/1.0",
		},
	}
}

describe("record identifier cleaners", () => {
	it("accepts only UUID-shaped session ids", () => {
		expect(cleanSessionId(sessionId)).toBe(sessionId)
		expect(cleanSessionId(sessionId.toUpperCase())).toBe(sessionId.toUpperCase())
		expect(cleanSessionId("my-chosen-session")).toBeUndefined()
		expect(cleanSessionId(42)).toBeUndefined()
	})

	it("normalizes trace ids and rejects zeroes", () => {
		expect(cleanTraceId(traceId)).toBe(traceId.toLowerCase())
		expect(cleanTraceId("0".repeat(32))).toBeUndefined()
		expect(cleanTraceId("xyz")).toBeUndefined()
	})

	it("accepts bounded plain client names only", () => {
		expect(cleanClientName("Editor test/1.0@local")).toBe("Editor test/1.0@local")
		expect(cleanClientName("/Users/alice/editor")).toBeUndefined()
		expect(cleanClientName("https://example.com")).toBeUndefined()
		expect(cleanClientName("x".repeat(65))).toBeUndefined()
	})
})

describe("ProblemRecord", () => {
	it("round-trips a valid record through JSON exactly", () => {
		const record = validRecord()
		expect(parseRecord(JSON.parse(JSON.stringify(record)))).toEqual(record)
		expect(recordMessage(record)).toBe("model_request: bad_request")
	})

	it.each([
		{ v: 2 },
		{ site: "toString" },
		{ reason: "not_declared" },
		{ class: "other" },
		{ at: "not-a-time" },
	])("rejects an invalid identity field $toString()", (change) => {
		expect(parseRecord({ ...validRecord(), ...change })).toBeUndefined()
	})

	it("rebuilds fields and drops unknown keys and invalid values", () => {
		const raw = {
			v: 1,
			at,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId,
			traceId,
			unknown: "discard",
			values: { attempts: 2, unknown: "discard", retryable: "false" },
		}
		expect(parseRecord(raw)).toEqual({
			v: 1,
			at,
			site: "model_request",
			reason: "bad_request",
			class: "issue",
			sessionId,
			traceId: traceId.toLowerCase(),
			values: { attempts: 2 },
		})
	})

	it("cleans optional identifiers instead of trusting them", () => {
		const record = parseRecord({ ...validRecord(), sessionId: "user-chosen", traceId: "0".repeat(32) })
		expect(record?.sessionId).toBeUndefined()
		expect(record?.traceId).toBeUndefined()
	})

	it("rechecks message text, codes, and frames", () => {
		const record = parseRecord({
			...validRecord(),
			error: {
				type: "Error",
				code: "not-safe",
				message: `https://example.com/private ${"x".repeat(250)}`,
				frames: [
					{ function: "safe", filename: "/Users/alice/private.ts?x=secret", lineno: 1, colno: 2 },
					{ function: "unsafe()", filename: "file.ts", lineno: 1, colno: 2 },
				],
			},
		})
		expect(record?.error?.code).toBeUndefined()
		expect(record?.error?.message).toBe(`<url> ${"x".repeat(194)}`)
		expect(record?.error?.frames).toEqual([
			{ function: "safe", filename: "private.ts", lineno: 1, colno: 2 },
			{ filename: "file.ts", lineno: 1, colno: 2 },
		])
	})

	it("applies path and hostname redaction to stored messages", () => {
		const record = parseRecord({
			...validRecord(),
			error: { type: "Error", message: "open ../secret/a.ts at db.internal.acme.corp" },
		})
		expect(record?.error?.message).toBe("open <path> at <host>")
	})

	it("drops the complete facts object when any fact is invalid", () => {
		const record = parseRecord({
			...validRecord(),
			facts: { ...validRecord().facts, clientName: "/Users/alice/editor" },
		})
		expect(record?.facts).toBeUndefined()
	})

	it("returns undefined for hostile objects instead of throwing", () => {
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("hostile")
				},
			},
		)
		expect(parseRecord(hostile)).toBeUndefined()
		expect(parseRecord(null)).toBeUndefined()
		expect(parseRecord("record")).toBeUndefined()
	})
})
