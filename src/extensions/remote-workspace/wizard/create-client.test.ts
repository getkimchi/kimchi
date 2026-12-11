import { describe, expect, it, vi } from "vitest"
import { createCreateClient } from "./create-client.js"

const BASE = "https://api.example.com"
const ORG = "org-1"
const WORKSPACES = `${BASE}/ai-optimizer/v1beta/organizations/${ORG}/workspaces`

function json(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } })
}

/** Answers by route, so the order of calls does not matter. */
function fakeFetch() {
	return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
		const href = String(url)
		const method = init?.method ?? "GET"
		if (href.endsWith("workspace-tokens:verifyKey")) return json({ organizationId: ORG, userId: "u-1" })
		if (href.endsWith("workspace-tokens:exchange"))
			return json({ token: "ws-token", expireTime: "2099-01-01T00:00:00Z" })
		if (href.includes("/workspace-templates?")) {
			return json({ items: [{ id: "t-1", name: "python", description: "Python 3" }], nextPageCursor: "" })
		}
		if (href.startsWith(`${WORKSPACES}/`) && (method === "PUT" || method === "GET")) {
			return json({ uri: "wss://ws.example.com", description: "proj" })
		}
		return json({ message: `unexpected ${method} ${href}` }, 404)
	})
}

function callsTo(fetch: ReturnType<typeof fakeFetch>, method: string) {
	return fetch.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method)
}

function bodyOf(init: RequestInit | undefined): unknown {
	return JSON.parse(String(init?.body))
}

describe("createCreateClient", () => {
	it("creates with a template: PUT to the given id with description and templateName", async () => {
		const fetch = fakeFetch()
		const client = createCreateClient({
			credentials: () => ({ token: "key" }),
			endpoint: BASE,
			orgId: ORG,
			fetch,
		})
		await client.create({ id: "id-1", name: "proj", templateName: "python" })
		const [put] = callsTo(fetch, "PUT")
		expect(String(put?.[0])).toBe(`${WORKSPACES}/id-1`)
		expect(bodyOf(put?.[1])).toEqual({ description: "proj", options: {}, templateName: "python" })
	})

	it("creates with Default: neither templateName nor spec", async () => {
		const fetch = fakeFetch()
		const client = createCreateClient({ credentials: () => ({ token: "key" }), endpoint: BASE, orgId: ORG, fetch })
		await client.create({ id: "id-1", name: "proj" })
		const body = bodyOf(callsTo(fetch, "PUT")[0]?.[1])
		expect(body).toEqual({ description: "proj", options: {} })
	})

	it("repeats the PUT to the same id when called again with it", async () => {
		const fetch = fakeFetch()
		const client = createCreateClient({ credentials: () => ({ token: "key" }), endpoint: BASE, orgId: ORG, fetch })
		await client.create({ id: "id-1", name: "a" })
		await client.create({ id: "id-1", name: "b" })
		expect(callsTo(fetch, "PUT").map(([url]) => String(url))).toEqual([`${WORKSPACES}/id-1`, `${WORKSPACES}/id-1`])
	})

	it("throws the server error of a failed create", async () => {
		const fetch = vi.fn(async () => json({ message: "template required" }, 409))
		const client = createCreateClient({ credentials: () => ({ token: "key" }), endpoint: BASE, orgId: ORG, fetch })
		await expect(client.create({ id: "id-1", name: "a" })).rejects.toMatchObject({
			name: "RemoteAuthError",
			statusCode: 409,
			serverMessage: "template required",
		})
	})

	it("waits with a read-only probe and then the readiness poll", async () => {
		const fetch = fakeFetch()
		const waitForReady = vi.fn(async () => {})
		const onStep = vi.fn()
		const client = createCreateClient({
			credentials: () => ({ token: "key" }),
			endpoint: BASE,
			orgId: ORG,
			fetch,
			waitForReady,
		})
		const signal = new AbortController().signal
		await client.waitUntilReady("id-1", signal, onStep)
		expect(onStep).toHaveBeenCalledWith("starting")
		expect(callsTo(fetch, "PUT")).toEqual([])
		expect(fetch.mock.calls.some(([url]) => String(url).includes(":resume"))).toBe(false)
		expect(callsTo(fetch, "GET").map(([url]) => String(url))).toEqual([`${WORKSPACES}/id-1`])
		expect(waitForReady).toHaveBeenCalledWith({
			wsUrl: expect.stringContaining("ws.example.com"),
			connectToken: "ws-token",
			signal,
		})
	})

	it("passes a readiness failure through", async () => {
		const client = createCreateClient({
			credentials: () => ({ token: "key" }),
			endpoint: BASE,
			orgId: ORG,
			fetch: fakeFetch(),
			waitForReady: vi.fn(async () => {
				throw new Error("not ready")
			}),
		})
		await expect(client.waitUntilReady("id-1", new AbortController().signal, () => {})).rejects.toThrow("not ready")
	})

	it("lists templates of the given org without verifying the key again", async () => {
		const fetch = fakeFetch()
		const client = createCreateClient({ credentials: () => ({ token: "key" }), endpoint: BASE, orgId: ORG, fetch })
		await expect(client.listTemplates()).resolves.toEqual([
			{ id: "t-1", name: "python", description: "Python 3", spec: undefined },
		])
		expect(fetch.mock.calls.some(([url]) => String(url).endsWith(":verifyKey"))).toBe(false)
	})

	it("reads the credentials again for every request", async () => {
		const fetch = fakeFetch()
		let n = 0
		const credentials = vi.fn(() => ({ token: `key-${++n}` }))
		const client = createCreateClient({
			credentials,
			endpoint: BASE,
			orgId: ORG,
			fetch,
			waitForReady: vi.fn(async () => {}),
		})
		await client.listTemplates()
		await client.create({ id: "id-1", name: "a" })
		await client.waitUntilReady("id-1", new AbortController().signal, () => {})
		expect(credentials).toHaveBeenCalledTimes(3)
		const auth = (i: number) => new Headers(fetch.mock.calls[i]?.[1]?.headers).get("Authorization")
		expect(auth(0)).toBe("Bearer key-1")
		expect(auth(1)).toBe("Bearer key-2")
		expect(auth(2)).toBe("Bearer key-3")
	})
})
