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
	})

	it("shares one in-flight registry load and briefly caches the snapshot", async () => {
		const provider = createGatewayExternalCatalogProvider()
		await Promise.all([provider.load(), provider.load()])
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(1)
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(1)
	})

	it("does not reuse cached connectors across credentials", async () => {
		const provider = createGatewayExternalCatalogProvider()
		await provider.load()
		authState.token = "token-b"
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(2)
	})

	it("does not share cached or in-flight connectors across organizations", async () => {
		const provider = createGatewayExternalCatalogProvider()
		await provider.load()
		authState.org = "org-other"
		await provider.load()
		expect(mocks.loadConnectors).toHaveBeenCalledTimes(2)
	})

	it("surfaces OAuth status outages in the connector entries", async () => {
		const provider = createGatewayExternalCatalogProvider()
		mocks.loadConnectors.mockResolvedValue({
			connectors: [connector()],
			warning: "OAuth status unavailable: service unavailable",
		})
		await expect(provider.load()).resolves.toEqual([
			expect.objectContaining({ errorMessage: "OAuth status unavailable: service unavailable" }),
		])
	})

	it("loads one connector's tools on expansion and never reuses another credential's entries", async () => {
		const provider = createGatewayExternalCatalogProvider()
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
		const provider = createGatewayExternalCatalogProvider()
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
		const provider = createGatewayExternalCatalogProvider({ pi: api, serverNames: () => ["gateway"] })

		const result = await provider.authenticate?.("conn-1")
		expect(result?.ok).toBe(false)
		expect(result?.message).toContain("Timed out")
		expect(mocks.refreshCatalog).not.toHaveBeenCalled()
	})

	it("disconnects the caller token and refreshes the runtime catalog", async () => {
		mocks.disconnectOAuth.mockResolvedValue(undefined)
		const api = createExtensionApi().api
		const provider = createGatewayExternalCatalogProvider({ pi: api, serverNames: () => ["gateway"] })

		await provider.disconnect?.("conn-1")

		expect(mocks.disconnectOAuth).toHaveBeenCalledWith(
			expect.objectContaining({ organizationId: "org-test" }),
			"app-1",
			{},
		)
		expect(mocks.refreshCatalog).toHaveBeenCalledWith({ pi: api, serverName: "gateway" })
	})
})
