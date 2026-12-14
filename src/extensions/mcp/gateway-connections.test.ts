import { describe, expect, it, vi } from "vitest"
import fixture from "./__fixtures__/gateway-connector-contract.json" with { type: "json" }
import {
	type GatewayConnectorContext,
	GatewayConnectorError,
	loadGatewayConnectors,
	loadGatewayConnectorTools,
} from "./gateway-connections.js"

const ctx: GatewayConnectorContext = {
	apiBaseUrl: "https://api.example.com",
	webAppUrl: "https://app.example.com",
	organizationId: "org-test",
	headers: { Authorization: "Bearer test-token" },
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function fixtureFetch(overrides: { oauthStatus?: number; toolsStatus?: number } = {}) {
	const requests: Array<{ url: URL; headers: Headers }> = []
	const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
		requests.push({ url, headers: new Headers(init?.headers) })
		if (url.pathname.endsWith("/mcp-gateway-admin/connections")) {
			return json({ items: fixture.connections.items, nextPageCursor: "", totalCount: fixture.connections.totalCount })
		}
		if (url.pathname.endsWith("/oauth-apps")) {
			if (overrides.oauthStatus) return json({ message: "no oauth" }, overrides.oauthStatus)
			return json({ items: fixture.oauthApps.items, nextPageCursor: "", totalCount: fixture.oauthApps.totalCount })
		}
		const toolsMatch = url.pathname.match(/\/connections\/([^/]+)\/tools$/)
		if (toolsMatch) {
			if (overrides.toolsStatus) return json({ message: "tools unavailable" }, overrides.toolsStatus)
			const tools = fixture.toolsByConnection[toolsMatch[1] as keyof typeof fixture.toolsByConnection]
			return json(tools ?? { tools: [] })
		}
		return json({ message: "not found" }, 404)
	}
	return { fetchImpl: fetchImpl as typeof globalThis.fetch, requests }
}

describe("loadGatewayConnectors", () => {
	it("joins registry connections, OAuth caller state, and per-connection tools", async () => {
		const { fetchImpl, requests } = fixtureFetch()
		const result = await loadGatewayConnectors(ctx, { fetchImpl })

		expect(result.warning).toBeUndefined()
		expect(result.connectors).toHaveLength(3)
		expect(result.connectors.map((connector) => connector.authStatus)).toEqual([
			"connected",
			"disconnected",
			"org-managed",
		])
		expect(result.connectors.every((connector) => connector.tools.length === 0)).toBe(true)
		const calendar = await loadGatewayConnectorTools(ctx, "11111111-1111-4111-8111-111111111111", { fetchImpl })
		const issues = await loadGatewayConnectorTools(ctx, "22222222-2222-4222-8222-222222222222", { fetchImpl })
		expect(calendar.tools.map((tool) => tool.name)).toEqual(["list_events", "create_event"])
		expect(issues.tools.map((tool) => tool.name)).toEqual(["list_issues"])
		expect(result.connectors[2]?.oauthAppId).toBeUndefined()
		expect(requests.every((request) => request.headers.get("authorization") === "Bearer test-token")).toBe(true)
		expect(requests.some((request) => request.url.pathname.endsWith("/mcp-gateway-admin/connections"))).toBe(true)
	})

	it("follows pagination cursors", async () => {
		const pages: string[] = []
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			if (url.pathname.endsWith("/mcp-gateway-admin/connections")) {
				const cursor = url.searchParams.get("page.cursor")
				pages.push(cursor ?? "first")
				if (!cursor) {
					return json({ items: [fixture.connections.items[0]], nextPageCursor: "next", totalCount: 2 })
				}
				return json({ items: [fixture.connections.items[1]], nextPageCursor: "", totalCount: 2 })
			}
			if (url.pathname.endsWith("/oauth-apps")) {
				return json({ items: fixture.oauthApps.items, nextPageCursor: "", totalCount: 2 })
			}
			return json({ tools: [] })
		}
		const result = await loadGatewayConnectors(ctx, { fetchImpl: fetchImpl as typeof globalThis.fetch })
		expect(pages).toEqual(["first", "next"])
		expect(result.connectors.map((connector) => connector.name)).toEqual(["Calendar", "Issue Tracker"])
	})

	it("keeps registry data when OAuth status and individual tool lists fail", async () => {
		const { fetchImpl } = fixtureFetch({ oauthStatus: 400, toolsStatus: 400 })
		const result = await loadGatewayConnectors(ctx, { fetchImpl })
		expect(result.warning).toContain("OAuth status unavailable")
		expect(result.connectors.map((connector) => connector.authStatus)).toEqual(["unknown", "unknown", "org-managed"])
		expect(result.connectors.every((connector) => connector.toolsError === undefined)).toBe(true)
		await expect(
			loadGatewayConnectorTools(ctx, "11111111-1111-4111-8111-111111111111", { fetchImpl }),
		).resolves.toMatchObject({
			toolsError: expect.stringContaining("tools unavailable"),
		})
	})

	it("keeps caller auth state isolated per credential", async () => {
		const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			const auth = new Headers(init?.headers).get("authorization")
			if (url.pathname.endsWith("/mcp-gateway-admin/connections")) {
				return json({ items: [fixture.connections.items[0]], nextPageCursor: "", totalCount: 1 })
			}
			if (url.pathname.endsWith("/oauth-apps")) {
				return json({
					items: [
						{
							id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
							organizationId: "org-test",
							name: "Calendar OAuth",
							callerState: auth === "Bearer token-a" ? "CONNECTION_STATE_CONNECTED" : "CONNECTION_STATE_UNSPECIFIED",
						},
					],
					nextPageCursor: "",
					totalCount: 1,
				})
			}
			return json({ tools: [] })
		}
		const contextA = { ...ctx, headers: { Authorization: "Bearer token-a" } }
		const contextB = { ...ctx, headers: { Authorization: "Bearer token-b" } }
		const [a, b] = await Promise.all([
			loadGatewayConnectors(contextA, { fetchImpl: fetchImpl as typeof globalThis.fetch }),
			loadGatewayConnectors(contextB, { fetchImpl: fetchImpl as typeof globalThis.fetch }),
		])
		expect(a.connectors[0]?.authStatus).toBe("connected")
		expect(b.connectors[0]?.authStatus).toBe("disconnected")
	})

	it("rejects caller cancellation instead of caching partial tool failures", async () => {
		const controller = new AbortController()
		const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			if (url.pathname.endsWith("/tools")) {
				init?.signal?.throwIfAborted()
				controller.abort(new Error("cancelled"))
				throw new Error("aborted")
			}
			if (url.pathname.endsWith("/oauth-apps")) return json({ items: [], nextPageCursor: "", totalCount: 0 })
			return json({ items: [fixture.connections.items[0]], nextPageCursor: "", totalCount: 1 })
		}
		await expect(
			loadGatewayConnectorTools(ctx, "connection-1", {
				signal: controller.signal,
				fetchImpl: fetchImpl as typeof globalThis.fetch,
			}),
		).rejects.toThrow()
	})

	it("resolves the gateway key for the session cwd so a trusted project key is used like the runtime's", async () => {
		const config = await import("../../config.js")
		vi.spyOn(config, "resolveEffectiveApiKey").mockImplementation((cwd?: string) =>
			cwd === "/project" ? "project-key" : "global-key",
		)
		const credentials = await import("../../auth/gateway-credentials.js")
		const resolve = vi
			.spyOn(credentials, "resolveGatewayCredentials")
			.mockReturnValue({ token: "token", source: "api-key", organizationId: "org-1" })
		const module = await import("./gateway-connections.js")

		await module.resolveGatewayConnectorContext({ cwd: "/project" })
		expect(resolve).toHaveBeenLastCalledWith({ apiKey: "project-key" })
		await module.resolveGatewayConnectorContext({ cwd: "/elsewhere" })
		expect(resolve).toHaveBeenLastCalledWith({ apiKey: "global-key" })
	})

	it("bounds API-key organization verification retries and reuses the verified org briefly", async () => {
		const ctx = await import("./gateway-connections.js").then((module) => module)
		const credentials = await import("../../auth/gateway-credentials.js")
		vi.spyOn(credentials, "resolveGatewayCredentials").mockReturnValue({ token: "api-key", source: "api-key" })
		const organizations = await import("../../api/organizations.js")
		const verify = vi.spyOn(organizations, "verifyApiKey").mockResolvedValue({ organizationId: "org-verified" })
		await ctx.resolveGatewayConnectorContext({ cwd: "/project" })
		await ctx.resolveGatewayConnectorContext({ cwd: "/project" })
		expect(verify).toHaveBeenCalledTimes(1)
		expect(verify.mock.calls[0]?.[1]).toMatchObject({ retry: { maxRetries: 2 } })
	})

	it("does not fetch tools during catalog listing", async () => {
		const connections = Array.from({ length: 11 }, (_, index) => ({
			id: `connection-${index}`,
			name: `Connection ${index}`,
			serverUri: "https://service.example.com/mcp",
			auth: { basic: {} },
		}))
		const toolList = { tools: Array.from({ length: 1900 }, (_, index) => ({ name: `tool-${index}` })) }
		let toolRequests = 0
		const fetchImpl = async (input: RequestInfo | URL): Promise<Response> => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
			if (url.pathname.endsWith("/tools")) {
				toolRequests++
				return json(toolList)
			}
			if (url.pathname.endsWith("/oauth-apps")) return json({ items: [], nextPageCursor: "", totalCount: 0 })
			return json({ items: connections, nextPageCursor: "", totalCount: connections.length })
		}
		const result = await loadGatewayConnectors(ctx, { fetchImpl: fetchImpl as typeof globalThis.fetch })
		expect(toolRequests).toBe(0)
		expect(result.warning).toBeUndefined()
		await loadGatewayConnectorTools(ctx, "connection-0", { fetchImpl })
		expect(toolRequests).toBe(1)
	})

	it("reports the HTTP status when an error response is not JSON", async () => {
		const fetchImpl = async (): Promise<Response> =>
			new Response("<html><head><title>503 Service Temporarily Unavailable</title></head></html>", {
				status: 503,
				headers: { "content-type": "text/html" },
			})
		const result = await loadGatewayConnectorTools(ctx, "connection-1", {
			fetchImpl: fetchImpl as typeof globalThis.fetch,
		})
		expect(result).toEqual({ tools: [], toolsError: "HTTP 503" })
	})

	it("still rejects invalid JSON in a successful response", async () => {
		const fetchImpl = async (): Promise<Response> => new Response("<html></html>", { status: 200 })
		await expect(loadGatewayConnectors(ctx, { fetchImpl: fetchImpl as typeof globalThis.fetch })).rejects.toThrow(
			"Gateway returned invalid JSON",
		)
	})

	it("rejects oversized responses", async () => {
		const fetchImpl = async (): Promise<Response> =>
			new Response("{}", { status: 200, headers: { "content-length": "2000000" } })
		await expect(
			loadGatewayConnectors(ctx, { fetchImpl: fetchImpl as typeof globalThis.fetch }),
		).rejects.toBeInstanceOf(GatewayConnectorError)
	})
})
