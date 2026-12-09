import { describe, expect, it, vi } from "vitest"
import { createHttpRemoteMemoryGateway, isRetryableRemoteError, RemoteMemoryError } from "./gateway.js"

const ORG = "11111111-1111-4111-8111-111111111111"
const SHA = "b".repeat(64)

const identity = async () => ({ organizationId: ORG, token: "secret-token", source: "oauth" as const })

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	})
}

describe("createHttpRemoteMemoryGateway", () => {
	it("does not resolve identity until the first call", async () => {
		const identitySpy = vi.fn(identity)
		createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity: identitySpy })
		expect(identitySpy).not.toHaveBeenCalled()
	})

	it("posts the exact ingest route with bearer and org headers", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await gateway.ingestSession({
			ingestionId: "ing-1",
			sessionId: "sess-1",
			sourceCursor: "c1",
			turns: [{ role: "user", text: "hello" }],
			contentSha256: SHA,
		})
		expect(fetchImpl).toHaveBeenCalledTimes(1)
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
		expect(url).toBe(`https://api.test/ai-optimizer/v1beta/organizations/${ORG}/memory/sessions:ingest`)
		expect(init.method).toBe("POST")
		const headers = init.headers as Record<string, string>
		expect(headers.Authorization).toBe("Bearer secret-token")
		expect(headers["X-CastAi-Organization-Id"]).toBe(ORG)
		expect(JSON.parse(String(init.body))).toMatchObject({ ingestionId: "ing-1", sessionId: "sess-1" })
	})

	it("leaves ingest retries to the scheduler instead of retrying transport", async () => {
		// The scheduler retries each span a bounded number of times; a transport
		// retry here would multiply that budget (3 attempts x 3 HTTP requests).
		const fetchImpl = vi.fn(async () => new Response(null, { status: 503 }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await expect(
			gateway.ingestSession({
				ingestionId: "ing-1",
				sessionId: "sess-1",
				sourceCursor: "c1",
				turns: [{ role: "user", text: "hello" }],
				contentSha256: SHA,
			}),
		).rejects.toMatchObject({ kind: "unavailable", status: 503 })
		expect(fetchImpl).toHaveBeenCalledTimes(1)
	})

	it("treats only 202 as definite ingest acceptance", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({}, 200))
		const gateway = createHttpRemoteMemoryGateway({
			endpoint: "https://api.test",
			identity,
			fetchImpl,
			maxRetries: 0,
		})
		await expect(
			gateway.ingestSession({
				ingestionId: "ing-1",
				sessionId: "sess-1",
				turns: [{ role: "user", text: "hello" }],
				contentSha256: SHA,
			}),
		).rejects.toMatchObject({ kind: "invalid-response" })
	})

	it("classifies 404 as not-found rather than an empty result", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({}, 404))
		const gateway = createHttpRemoteMemoryGateway({
			endpoint: "https://api.test",
			identity,
			fetchImpl,
			maxRetries: 0,
		})
		await expect(
			gateway.lookupFactsForPrompt({
				prompt: "q",
				topK: 8,
				mode: "LOOKUP_MODE_INITIAL_DIGEST",
				retrievalScope: "RETRIEVAL_SCOPE_ALL",
			}),
		).rejects.toMatchObject({ kind: "not-found", status: 404 })
	})

	it("returns genuine empty facts from a 200 body", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ facts: [] }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await expect(
			gateway.lookupFactsForPrompt({
				prompt: "q",
				topK: 8,
				mode: "LOOKUP_MODE_INITIAL_DIGEST",
				retrievalScope: "RETRIEVAL_SCOPE_ALL",
			}),
		).resolves.toEqual({ facts: [] })
	})

	it("decodes the status route and preserves zero windows", async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ ingestionId: "ing-1", state: "INGESTION_ACCEPTED", windowsTotal: 0, windowsCommitted: 0 }),
		)
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await expect(gateway.getIngestionStatus("ing-1")).resolves.toMatchObject({
			state: "INGESTION_ACCEPTED",
			windowsTotal: 0,
		})
		const [url] = fetchImpl.mock.calls[0] as unknown as [string]
		expect(url).toBe(`https://api.test/ai-optimizer/v1beta/organizations/${ORG}/memory/ingestions/ing-1`)
	})

	it("reports a malformed success body as invalid-response", async () => {
		const fetchImpl = vi.fn(async () => new Response("not json", { status: 200 }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await expect(
			gateway.lookupFactsForPrompt({
				prompt: "q",
				topK: 8,
				mode: "LOOKUP_MODE_TOOL_SEARCH",
				retrievalScope: "RETRIEVAL_SCOPE_ALL",
			}),
		).rejects.toMatchObject({ kind: "invalid-response" })
	})

	it("never puts the bearer in an error message", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({}, 401))
		const gateway = createHttpRemoteMemoryGateway({
			endpoint: "https://api.test",
			identity,
			fetchImpl,
			maxRetries: 0,
		})
		const error = await gateway.getIngestionStatus("ing-1").catch((err: unknown) => err)
		expect(error).toBeInstanceOf(RemoteMemoryError)
		expect((error as Error).message).not.toContain("secret-token")
		expect((error as RemoteMemoryError).kind).toBe("unauthenticated")
	})

	it("rejects an invalid request before any transport attempt", async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ facts: [] }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity, fetchImpl })
		await expect(
			gateway.lookupFactsForPrompt({
				prompt: "",
				topK: 8,
				mode: "LOOKUP_MODE_INITIAL_DIGEST",
				retrievalScope: "RETRIEVAL_SCOPE_ALL",
			}),
		).rejects.toThrow(/prompt/)
		expect(fetchImpl).not.toHaveBeenCalled()
	})

	it("invalidates a cached identity on demand", async () => {
		const identitySpy = vi.fn(identity)
		const fetchImpl = vi.fn(async () => jsonResponse({ facts: [] }))
		const gateway = createHttpRemoteMemoryGateway({ endpoint: "https://api.test", identity: identitySpy, fetchImpl })
		await gateway.lookupFactsForPrompt({
			prompt: "a",
			topK: 4,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		await gateway.lookupFactsForPrompt({
			prompt: "b",
			topK: 4,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		expect(identitySpy).toHaveBeenCalledTimes(1)
		gateway.invalidateIdentity()
		await gateway.lookupFactsForPrompt({
			prompt: "c",
			topK: 4,
			mode: "LOOKUP_MODE_INITIAL_DIGEST",
			retrievalScope: "RETRIEVAL_SCOPE_ALL",
		})
		expect(identitySpy).toHaveBeenCalledTimes(2)
	})
})

describe("isRetryableRemoteError", () => {
	it("retries transport and 5xx/429 failures only", () => {
		expect(isRetryableRemoteError(new TypeError("fetch failed"))).toBe(true)
		expect(isRetryableRemoteError(new RemoteMemoryError("unavailable", "x", 503))).toBe(true)
		expect(isRetryableRemoteError(new RemoteMemoryError("rate-limited", "x", 429))).toBe(true)
		expect(isRetryableRemoteError(new RemoteMemoryError("invalid-request", "x", 400))).toBe(false)
		expect(isRetryableRemoteError(new RemoteMemoryError("not-found", "x", 404))).toBe(false)
		const abort = new Error("aborted")
		abort.name = "AbortError"
		expect(isRetryableRemoteError(abort)).toBe(false)
	})
})
