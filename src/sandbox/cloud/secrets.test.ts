import { describe, expect, it, vi } from "vitest"
import { getSecretMappings, listSecretSummaries } from "./secrets.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"

const BASE = "https://api.example.com"
const ORG_URL = `${BASE}/ai-optimizer/v1beta/organizations/org-1`
const KEY = { token: "key1" }

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
}

function fakeFetch(...responses: Response[]) {
	const fetch = vi.fn<typeof globalThis.fetch>()
	for (const response of responses) fetch.mockResolvedValueOnce(response)
	return fetch
}

const options = (fetch: typeof globalThis.fetch) => ({ endpoint: BASE, orgId: "org-1", fetch })

/** Rejects once the request is aborted, as the real fetch does. */
const hangingFetch: typeof globalThis.fetch = (_url, init) =>
	new Promise((_resolve, reject) => {
		if (init?.signal?.aborted) reject(new Error("aborted"))
		init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
	})

describe("getSecretMappings", () => {
	it("gets the map with bearer auth", async () => {
		const fetch = fakeFetch(json({ mappings: { GH_TOKEN: "s-1", NPM_TOKEN: "s-2" } }))
		await expect(getSecretMappings(KEY, options(fetch))).resolves.toEqual({ GH_TOKEN: "s-1", NPM_TOKEN: "s-2" })
		const [url, init] = fetch.mock.calls[0] ?? []
		expect(url).toBe(`${ORG_URL}/workspaces:getSecretMappings`)
		expect(init?.method).toBe("GET")
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer key1")
	})

	it("escapes the org id and sends the SSO organization header", async () => {
		const fetch = fakeFetch(json({ mappings: {} }))
		await getSecretMappings({ token: "tok", organizationId: "org-a" }, { ...options(fetch), orgId: "a/b" })
		const [url, init] = fetch.mock.calls[0] ?? []
		expect(url).toBe(`${BASE}/ai-optimizer/v1beta/organizations/a%2Fb/workspaces:getSecretMappings`)
		expect(new Headers(init?.headers).get("X-CastAi-Organization-Id")).toBe("org-a")
	})

	it.each([
		["an empty map", { mappings: {} }],
		["a missing map", {}],
		["a null map", { mappings: null }],
	])("reads %s as no credentials", async (_label, body) => {
		await expect(getSecretMappings(KEY, options(fakeFetch(json(body))))).resolves.toEqual({})
	})

	it("skips entries without a usable id", async () => {
		const fetch = fakeFetch(json({ mappings: { A: "s-1", B: 2, C: "", D: null } }))
		await expect(getSecretMappings(KEY, options(fetch))).resolves.toEqual({ A: "s-1" })
	})

	it.each([
		["a list", { mappings: ["s-1"] }],
		["a string", { mappings: "s-1" }],
	])("rejects %s as the map", async (_label, body) => {
		await expect(getSecretMappings(KEY, options(fakeFetch(json(body))))).rejects.toThrow("Unexpected response shape")
	})

	it.each([
		["null", null],
		["a list", []],
	])("rejects %s as the body", async (_label, body) => {
		await expect(getSecretMappings(KEY, options(fakeFetch(json(body))))).rejects.toThrow("Unexpected response shape")
	})

	it("rejects a body that is not JSON", async () => {
		const result = getSecretMappings(KEY, options(fakeFetch(new Response("<html>"))))
		await expect(result).rejects.toThrow(RemoteNetworkError)
	})

	it.each([401, 403, 404])("throws the status of an HTTP %i", async (status) => {
		const result = getSecretMappings(KEY, options(fakeFetch(json({ message: "no" }, status))))
		await expect(result).rejects.toMatchObject({ name: "RemoteAuthError", statusCode: status, serverMessage: "no" })
		await expect(result).rejects.toBeInstanceOf(RemoteAuthError)
	})

	it("throws a network error for an HTTP 500 and for a failed fetch", async () => {
		await expect(getSecretMappings(KEY, options(fakeFetch(json({}, 500))))).rejects.toThrow(/HTTP 500/)
		const offline = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("ECONNREFUSED"))
		const result = getSecretMappings(KEY, options(offline))
		await expect(result).rejects.toThrow("ECONNREFUSED")
		await expect(result).rejects.toBeInstanceOf(RemoteNetworkError)
	})

	it("stops when the signal aborts", async () => {
		const controller = new AbortController()
		const result = getSecretMappings(KEY, { ...options(hangingFetch), signal: controller.signal })
		controller.abort()
		await expect(result).rejects.toThrow("aborted")
	})
})

describe("listSecretSummaries", () => {
	const item = (id: string) => ({ id, name: `name-${id}`, hostPattern: `${id}.example.com` })

	it("reads one page and only the display fields", async () => {
		const fetch = fakeFetch(json({ items: [{ ...item("s-1"), value: "x", injection: {}, creatorId: "u" }] }))
		await expect(listSecretSummaries(KEY, options(fetch))).resolves.toEqual([item("s-1")])
		expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ORG_URL}/secrets?page.limit=100`])
		expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer key1")
	})

	it("follows the cursor to a second page", async () => {
		const fetch = fakeFetch(
			json({ items: [item("s-1")], nextPageCursor: "c/2" }),
			json({ items: [item("s-2")], nextPageCursor: "" }),
		)
		await expect(listSecretSummaries(KEY, options(fetch))).resolves.toEqual([item("s-1"), item("s-2")])
		expect(fetch.mock.calls[1]?.[0]).toBe(`${ORG_URL}/secrets?page.limit=100&page.cursor=c%2F2`)
	})

	it("stops after 5 pages", async () => {
		let n = 0
		const fetch = vi.fn(async () => json({ items: [item(`s-${++n}`)], nextPageCursor: `c-${n}` }))
		await expect(listSecretSummaries(KEY, options(fetch))).resolves.toHaveLength(5)
		expect(fetch).toHaveBeenCalledTimes(5)
	})

	it("skips entries without an id and fills in missing text", async () => {
		const fetch = fakeFetch(json({ items: [null, "x", { name: "no id" }, { id: "" }, { id: "s-1", name: 3 }] }))
		await expect(listSecretSummaries(KEY, options(fetch))).resolves.toEqual([{ id: "s-1", name: "", hostPattern: "" }])
	})

	it("reads missing items as an empty list", async () => {
		await expect(listSecretSummaries(KEY, options(fakeFetch(json({}))))).resolves.toEqual([])
	})

	it("throws when a page fails", async () => {
		const fetch = fakeFetch(json({ items: [item("s-1")], nextPageCursor: "c" }), json({ message: "no" }, 403))
		await expect(listSecretSummaries(KEY, options(fetch))).rejects.toMatchObject({ statusCode: 403 })
	})

	it("stops when the signal aborts", async () => {
		const controller = new AbortController()
		const result = listSecretSummaries(KEY, { ...options(hangingFetch), signal: controller.signal })
		controller.abort()
		await expect(result).rejects.toThrow("aborted")
	})
})
