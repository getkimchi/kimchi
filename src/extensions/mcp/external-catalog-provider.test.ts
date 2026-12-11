import { beforeEach, describe, expect, it, vi } from "vitest"
import type { GatewayConnector, GatewayConnectorContext } from "./gateway-connections.js"

const mocks = vi.hoisted(() => ({
	resolveContext: vi.fn(),
	loadConnectors: vi.fn(),
	loadTools: vi.fn(),
	runOAuth: vi.fn(),
	disconnectOAuth: vi.fn(),
	refreshCatalog: vi.fn(),
}))
const authState = vi.hoisted(() => ({ token: "token-a", org: "org-test" }))

vi.mock("../../auth/gateway-credentials.js", () => ({
	resolveGatewayCredentials: () => ({ token: authState.token, source: "api-key" }),
	gatewayAuthHeaders: ({ token }: { token: string }) => ({ Authorization: `Bearer ${token}` }),
}))
vi.mock("../../config.js", () => ({
	getEnvironmentApiKey: () => undefined,
	readApiKeyFromConfigFile: () => undefined,
}))

vi.mock("pi-mcp-adapter", () => ({ refreshMcpServerCatalog: mocks.refreshCatalog }))
vi.mock("./gateway-connections.js", () => ({
	resolveGatewayConnectorContext: mocks.resolveContext,
	loadGatewayConnectors: mocks.loadConnectors,
	loadGatewayConnectorTools: mocks.loadTools,
}))
vi.mock("./gateway-oauth.js", () => ({
	runGatewayOAuth: mocks.runOAuth,
	disconnectGatewayOAuth: mocks.disconnectOAuth,
}))

import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createGatewayExternalCatalogProvider } from "./external-catalog.js"

const CWD = "/project"

const ctx: GatewayConnectorContext = {
	apiBaseUrl: "https://api.example.com",
	webAppUrl: "https://app.example.com",
	organizationId: "org-test",
	headers: {},
}

function connector(overrides: Partial<GatewayConnector> = {}): GatewayConnector {
	return {
		id: "conn-1",
		name: "Calendar",
		serverUri: "https://calendar.example.com/mcp",
		authType: "oauthApp",
		oauthAppId: "app-1",
		toolPolicy: "DEFAULT_TOOL_POLICY_ALLOW_ALL",
		allowedToolNames: [],
		blockedToolNames: [],
		tools: [],
		authStatus: "connected",
		...overrides,
	}
}

describe("gateway external catalog provider", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		authState.token = "token-a"
		authState.org = "org-test"
		mocks.resolveContext.mockImplementation(async () => ({
			...ctx,
			organizationId: authState.org,
			headers: { Authorization: `Bearer ${authState.token}` },
		}))
		mocks.loadConnectors.mockResolvedValue({ connectors: [connector()] })
		mocks.loadTools.mockResolvedValue({ tools: [{ name: "list_events" }] })
		mocks.refreshCatalog.mockReset().mockResolvedValue(undefined)
	})

	it("resolves the connector credential from the session cwd for every action", async () => {
		mocks.runOAuth.mockResolvedValue({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		mocks.disconnectOAuth.mockResolvedValue(undefined)
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		await provider.load()
		await provider.refresh?.("conn-1")
		await provider.authenticate?.("conn-1")
		await provider.disconnect?.("conn-1")

		expect(mocks.resolveContext.mock.calls.length).toBeGreaterThanOrEqual(4)
		for (const [options] of mocks.resolveContext.mock.calls) expect(options).toMatchObject({ cwd: CWD })
	})

	it("shares one in-flight registry load and briefly caches the snapshot", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		await Promise.all([provider.load(), provider.load()])
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(1)
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(1)
	})

	it("does not reuse cached connectors across credentials", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		await provider.load()
		authState.token = "token-b"
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(2)
	})

	it("does not share cached or in-flight connectors across organizations", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		await provider.load()
		authState.org = "org-other"
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(2)
	})

	it("surfaces OAuth status outages in the connector entries", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		mocks.loadConnectors.mockResolvedValue({
			connectors: [connector()],
			warning: "OAuth status unavailable: service unavailable",
		})
		await expect(provider.load()).resolves.toEqual([
			expect.objectContaining({ errorMessage: "OAuth status unavailable: service unavailable" }),
		])
	})

	it("loads one connector's tools on expansion and never reuses another credential's entries", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		const refreshed = await provider.refresh?.("conn-1")
		expect(refreshed).toHaveLength(1)
		expect(refreshed?.[0]).toMatchObject({ id: "conn-1", tools: [{ name: "list_events" }] })
		expect(refreshed?.[0]?.toolsPending).toBeUndefined()

		mocks.loadConnectors.mockResolvedValue({ connectors: [connector({ id: "other", name: "Other" })] })
		authState.token = "token-b"
		const other = await provider.refresh?.("other")
		expect(other?.map((entry) => entry.id)).toEqual(["other"])
		expect(other?.some((entry) => entry.id === "conn-1")).toBe(false)
	})

	it("clears a previous tool-loading error after a successful retry", async () => {
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD })
		mocks.loadTools.mockResolvedValueOnce({ tools: [], toolsError: "temporary failure" })
		const failed = await provider.refresh?.("conn-1")
		expect(failed?.[0]?.errorMessage).toBe("temporary failure")
		const recovered = await provider.refresh?.("conn-1")
		expect(recovered?.[0]?.tools).toEqual([{ name: "list_events" }])
		expect(recovered?.[0]?.errorMessage).toBeUndefined()
	})

	it("authenticates the connector and refreshes every gateway server name", async () => {
		mocks.runOAuth.mockResolvedValue({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		const api = createExtensionApi().api
		const provider = createGatewayExternalCatalogProvider({
			cwd: CWD,
			pi: api,
			serverNames: () => ["kimchi-mcp-gateway", "custom-gateway"],
		})

		const result = await provider.authenticate?.("conn-1")

		expect(mocks.runOAuth).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-test" }), "app-1", {
			openUrl: expect.any(Function),
		})
		expect(mocks.refreshCatalog).toHaveBeenCalledTimes(2)
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(1, { pi: api, serverName: "kimchi-mcp-gateway" })
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(2, { pi: api, serverName: "custom-gateway" })
		expect(result?.ok).toBe(true)
		expect(result?.entries?.[0]?.status).toBe("connected")
	})

	it("does not refresh when OAuth fails", async () => {
		mocks.runOAuth.mockResolvedValue({ ok: false, error: "Timed out waiting for the browser sign-in." })
		const api = createExtensionApi().api
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD, pi: api, serverNames: () => ["gateway"] })

		const result = await provider.authenticate?.("conn-1")
		expect(result?.ok).toBe(false)
		expect(result?.message).toContain("Timed out")
		expect(mocks.refreshCatalog).not.toHaveBeenCalled()
	})

	it("disconnects the caller token and invalidates the runtime catalog on refresh failure", async () => {
		mocks.disconnectOAuth.mockResolvedValue(undefined)
		mocks.refreshCatalog.mockRejectedValueOnce(new Error("aggregation failed"))
		const api = createExtensionApi().api
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD, pi: api, serverNames: () => ["gateway"] })

		const result = await provider.disconnect?.("conn-1")

		expect(mocks.disconnectOAuth).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: "org-test" }),
			"app-1",
			{},
		)
		expect(mocks.refreshCatalog).toHaveBeenCalledWith({ pi: api, serverName: "gateway", invalidateOnError: true })
		expect(result?.ok).toBe(true)
		expect(result?.notice).toContain("Tools may be stale: gateway: aggregation failed")
	})

	it.each([
		"authenticate",
		"disconnect",
	] as const)("keeps %s successful when its follow-up refresh is cancelled", async (action) => {
		const controller = new AbortController()
		mocks.runOAuth.mockResolvedValue({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		mocks.disconnectOAuth.mockResolvedValue(undefined)
		mocks.refreshCatalog.mockRejectedValueOnce(new Error("aggregation failed")).mockImplementationOnce(async () => {
			controller.abort(new Error("Panel closed"))
			controller.signal.throwIfAborted()
		})
		const provider = createGatewayExternalCatalogProvider({
			cwd: CWD,
			pi: createExtensionApi().api,
			serverNames: () => ["gateway-a", "gateway-b", "gateway-c"],
		})
		await provider.load()

		await expect(provider[action]?.("conn-1", { signal: controller.signal })).resolves.toEqual({
			ok: true,
			notice: "Tools may be stale: gateway-a: aggregation failed; gateway tool refresh was cancelled.",
		})
		expect(mocks.refreshCatalog.mock.calls.map(([options]) => options.serverName)).toEqual(["gateway-a", "gateway-b"])
		expect(mocks.loadConnectors).toHaveBeenCalledOnce()
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(2)
	})

	it("keeps metadata-only expansion separate from an explicit runtime retry", async () => {
		const api = createExtensionApi().api
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD, pi: api, serverNames: () => ["gateway"] })
		await provider.refresh?.("conn-1")
		await provider.refresh?.("conn-1", { intent: "metadata" })
		expect(mocks.refreshCatalog).not.toHaveBeenCalled()

		mocks.refreshCatalog.mockRejectedValueOnce(new Error("aggregation failed"))
		await expect(provider.refresh?.("conn-1", { intent: "runtime-retry" })).rejects.toThrow(
			"aggregation failed Retry later or contact your organization admin if the problem continues.",
		)
		expect(mocks.refreshCatalog).toHaveBeenCalledOnce()
	})

	it.each(["metadata", "runtime-retry"] as const)("refreshes each gateway once for entryless %s", async (intent) => {
		const provider = createGatewayExternalCatalogProvider({
			cwd: CWD,
			pi: createExtensionApi().api,
			serverNames: () => ["gateway-a", "gateway-b"],
		})

		await expect(provider.refresh?.(undefined, { intent })).resolves.toMatchObject([{ id: "conn-1" }])
		expect(mocks.refreshCatalog.mock.calls.map(([options]) => options.serverName)).toEqual(["gateway-a", "gateway-b"])
	})

	it.each(["before", "during"] as const)("stops gateway refresh when cancelled %s the first listing", async (when) => {
		const controller = new AbortController()
		const reason = new Error("retry cancelled")
		const provider = createGatewayExternalCatalogProvider({
			cwd: CWD,
			pi: createExtensionApi().api,
			serverNames: () => ["gateway-a", "gateway-b"],
		})
		if (when === "before") controller.abort(reason)
		else mocks.refreshCatalog.mockImplementationOnce(async () => controller.abort(reason))

		await expect(provider.refresh?.(undefined, { intent: "runtime-retry", signal: controller.signal })).rejects.toBe(
			reason,
		)
		expect(mocks.refreshCatalog).toHaveBeenCalledTimes(when === "before" ? 0 : 1)
		expect(mocks.loadConnectors).not.toHaveBeenCalled()
	})

	it("attempts every provider gateway after disconnect and aggregates failures", async () => {
		const api = createExtensionApi().api
		mocks.refreshCatalog.mockImplementation(({ serverName }: { serverName: string }) => {
			throw new Error(`failure-${serverName}`)
		})
		const provider = createGatewayExternalCatalogProvider({
			cwd: CWD,
			pi: api,
			serverNames: () => ["gateway-a", "gateway-b"],
		})

		const result = await provider.disconnect?.("conn-1")

		expect(mocks.refreshCatalog).toHaveBeenCalledTimes(2)
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(1, {
			pi: api,
			serverName: "gateway-a",
			invalidateOnError: true,
		})
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(2, {
			pi: api,
			serverName: "gateway-b",
			invalidateOnError: true,
		})
		expect(result?.notice).toContain("gateway-a: failure-gateway-a")
		expect(result?.notice).toContain("gateway-b: failure-gateway-b")
	})

	it("reports neutral availability only while the runtime has no usable connectors", () => {
		let available = false
		const provider = createGatewayExternalCatalogProvider({ cwd: CWD, hasAvailableTools: () => available })
		expect(provider.emptyMessage?.()).toBe("No organization connector tools available")
		available = true
		expect(provider.emptyMessage?.()).toBeUndefined()
	})
})
