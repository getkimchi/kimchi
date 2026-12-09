import { describe, expect, it } from "vitest"
import {
	buildIngestSessionRequest,
	buildLookupFactsRequest,
	decodeIngestionStatus,
	decodeLookupFactsResponse,
	isDeliveredFactKey,
	RemoteProtocolError,
	utf8ByteLength,
} from "./protocol.js"

const ORG = "11111111-1111-4111-8111-111111111111"
const SHA = "a".repeat(64)

describe("buildIngestSessionRequest", () => {
	it("builds the protojson shape and omits personal scope", () => {
		const body = buildIngestSessionRequest({
			organizationId: ORG,
			ingestionId: "ing-1",
			sessionId: "sess-1",
			sourceCursor: "cursor-1",
			turns: [{ role: "user", text: "hello" }],
			contentSha256: SHA,
		})
		expect(body).toEqual({
			organizationId: ORG,
			ingestionId: "ing-1",
			sessionId: "sess-1",
			sourceCursor: "cursor-1",
			transcript: { turns: [{ role: "user", text: "hello" }], contentSha256: SHA },
		})
		expect("projectId" in body).toBe(false)
	})

	it("keeps an explicit project scope", () => {
		const body = buildIngestSessionRequest({
			organizationId: ORG,
			ingestionId: "ing-2",
			projectId: "castai/kimchi",
			sessionId: "sess-1",
			turns: [{ role: "user", text: "hi" }],
			contentSha256: SHA,
		})
		expect(body.projectId).toBe("castai/kimchi")
	})

	it("rejects empty transcripts, oversized turns and malformed hashes", () => {
		const base = {
			organizationId: ORG,
			ingestionId: "ing-3",
			sessionId: "sess-1",
			contentSha256: SHA,
		}
		expect(() => buildIngestSessionRequest({ ...base, turns: [] })).toThrow(RemoteProtocolError)
		expect(() => buildIngestSessionRequest({ ...base, turns: [{ role: "user", text: "" }] })).toThrow(
			/must be a non-empty string/,
		)
		expect(() => buildIngestSessionRequest({ ...base, turns: [{ role: "user", text: "x".repeat(32_769) }] })).toThrow(
			/exceeds 32768 bytes/,
		)
		expect(() =>
			buildIngestSessionRequest({ ...base, turns: [{ role: "user", text: "ok" }], contentSha256: "ABC" }),
		).toThrow(/contentSha256/)
	})

	it("measures the byte limit in UTF-8, not code units", () => {
		// 20k emoji = 40k code units but 80k UTF-8 bytes; 20k ASCII is fine.
		const ascii = "a".repeat(32_768)
		expect(utf8ByteLength(ascii)).toBe(32_768)
		const emoji = "😀".repeat(8_193) // 32_772 bytes
		expect(() =>
			buildIngestSessionRequest({
				organizationId: ORG,
				ingestionId: "ing-4",
				sessionId: "sess-1",
				turns: [{ role: "user", text: emoji }],
				contentSha256: SHA,
			}),
		).toThrow(/exceeds 32768 bytes/)
	})
})

describe("buildLookupFactsRequest", () => {
	const base = {
		organizationId: ORG,
		prompt: "where did we land on the retry budget?",
		topK: 8,
		mode: "LOOKUP_MODE_INITIAL_DIGEST" as const,
		retrievalScope: "RETRIEVAL_SCOPE_ALL" as const,
	}

	it("omits empty optional arrays", () => {
		const body = buildLookupFactsRequest(base)
		expect(body).toEqual({
			organizationId: ORG,
			prompt: base.prompt,
			topK: 8,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		expect("additionalPrompts" in body).toBe(false)
		expect("deliveredFactKeys" in body).toBe(false)
	})

	it("carries at most three additional prompts and the delivery ledger", () => {
		const key = "0".repeat(40)
		const body = buildLookupFactsRequest({
			...base,
			mode: "LOOKUP_MODE_PROGRESSIVE_RECALL",
			retrievalScope: "RETRIEVAL_SCOPE_DURABLE_EVIDENCE",
			additionalPrompts: ["a", "b", "c"],
			deliveredFactKeys: [key],
		})
		expect(body.additionalPrompts).toEqual(["a", "b", "c"])
		expect(body.deliveredFactKeys).toEqual([key])
		expect(body.retrievalScope).toBe("RETRIEVAL_SCOPE_DURABLE_EVIDENCE")
	})

	it("rejects bounds the server enforces", () => {
		expect(() => buildLookupFactsRequest({ ...base, topK: 0 })).toThrow(/topK/)
		expect(() => buildLookupFactsRequest({ ...base, topK: 65 })).toThrow(/topK/)
		expect(() => buildLookupFactsRequest({ ...base, additionalPrompts: ["a", "b", "c", "d"] })).toThrow(
			/additionalPrompts/,
		)
		expect(() => buildLookupFactsRequest({ ...base, deliveredFactKeys: ["0".repeat(39)] })).toThrow(/40 lowercase hex/)
		expect(() => buildLookupFactsRequest({ ...base, deliveredFactKeys: ["a".repeat(40).toUpperCase()] })).toThrow(
			/40 lowercase hex/,
		)
	})
})

describe("isDeliveredFactKey", () => {
	it("accepts only lowercase 40-hex SHA-1 values", () => {
		expect(isDeliveredFactKey("a".repeat(40))).toBe(true)
		expect(isDeliveredFactKey("A".repeat(40))).toBe(false)
		expect(isDeliveredFactKey("a".repeat(41))).toBe(false)
	})
})

describe("decodeIngestionStatus", () => {
	it("preserves zero counts and the accepted state", () => {
		const status = decodeIngestionStatus({ ingestionId: "ing-1", state: "INGESTION_ACCEPTED" })
		expect(status).toEqual({
			ingestionId: "ing-1",
			state: "INGESTION_ACCEPTED",
			windowsTotal: 0,
			windowsCommitted: 0,
		})
	})

	it("accepts numeric enums and carries cursor/error", () => {
		const status = decodeIngestionStatus({
			ingestionId: "ing-2",
			state: 5,
			windowsTotal: "3",
			windowsCommitted: 1,
			nextSourceCursor: "c-2",
			error: { code: "poison", message: "window rejected" },
		})
		expect(status.state).toBe("INGESTION_TERMINAL")
		expect(status.windowsTotal).toBe(3)
		expect(status.nextSourceCursor).toBe("c-2")
		expect(status.error).toEqual({ code: "poison", message: "window rejected" })
	})

	it("rejects unknown states", () => {
		expect(() => decodeIngestionStatus({ state: "INGESTION_BOGUS" })).toThrow(/invalid ingestion state/)
	})
})

describe("decodeLookupFactsResponse", () => {
	it("treats an absent list as genuinely empty", () => {
		expect(decodeLookupFactsResponse({})).toEqual({ facts: [] })
	})

	it("preserves server order and presence-correct metadata", () => {
		const decoded = decodeLookupFactsResponse({
			facts: [
				{
					fact: {
						factId: "f-2",
						text: "second",
						metadata: { kind: "RETRIEVAL_KIND_WORKING", canonical: false, validOrder: 0, derived: false },
					},
					score: 0.9,
					displayText: "[project] second",
				},
				{ fact: { factId: "f-1", text: "first" }, score: 0.9 },
			],
		})
		expect(decoded.facts.map((f) => f.fact.text)).toEqual(["second", "first"])
		expect(decoded.facts[0]?.displayText).toBe("[project] second")
		const metadata = decoded.facts[0]?.fact.metadata
		expect(metadata?.canonical).toBe(false)
		expect(metadata?.validOrder).toBe(0)
		expect(metadata?.derived).toBe(false)
		expect(decoded.facts[1]?.fact.metadata).toBeUndefined()
	})

	it("accepts protojson int64 strings for validOrder", () => {
		const decoded = decodeLookupFactsResponse({
			facts: [
				{
					fact: { factId: "f-1", text: "t", metadata: { kind: "RETRIEVAL_KIND_WORKING", validOrder: "0" } },
					score: 1,
				},
			],
		})
		expect(decoded.facts[0]?.fact.metadata?.validOrder).toBe(0)
	})

	it("keeps attribute oneof values typed", () => {
		const decoded = decodeLookupFactsResponse({
			facts: [
				{
					fact: {
						factId: "f-1",
						text: "t",
						metadata: {
							attributes: [
								{ key: "s", stringValue: "v" },
								{ key: "n", numberValue: 0 },
								{ key: "b", booleanValue: false },
							],
						},
					},
					score: 1,
				},
			],
		})
		expect(decoded.facts[0]?.fact.metadata?.attributes).toEqual([
			{ key: "s", stringValue: "v" },
			{ key: "n", numberValue: 0 },
			{ key: "b", booleanValue: false },
		])
	})

	it("rejects malformed bodies instead of inventing facts", () => {
		expect(() => decodeLookupFactsResponse({ facts: [{ score: 1 }] })).toThrow(/fact must be an object/)
		expect(() => decodeLookupFactsResponse({ facts: [{ fact: { factId: "f", text: "t" } }] })).toThrow(/score/)
		expect(() => decodeLookupFactsResponse({ facts: "nope" })).toThrow(/must be an array/)
	})
})
