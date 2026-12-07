import { beforeEach, describe, expect, it, vi } from "vitest"
import type { GatewayConnector, GatewayConnectorContext } from "./gateway-connections.js"

const mocks = vi.hoisted(() => ({
	resolveContext: vi.fn(),
	loadConnectors: vi.fn(),
	runOAuth: vi.fn(),
	disconnectOAuth: vi.fn(),
	refreshCatalog: vi.fn(),
}))

vi.mock("pi-mcp-adapter", () => ({ refreshMcpServerCatalog: mocks.refreshCatalog }))
vi.mock("./gateway-connections.js", () => ({
	resolveGatewayConnectorContext: mocks.resolveContext,
	loadGatewayConnectors: mocks.loadConnectors,
}))
vi.mock("./gateway-oauth.js", () => ({
	runGatewayOAuth: mocks.runOAuth,
	disconnectGatewayOAuth: mocks.disconnectOAuth,
}))

import { createGatewayExternalCatalogProvider } from "./external-catalog.js"

const ctx: GatewayConnectorContext = {
	apiBaseUrl: "https://api.example.com",
	webAppUrl: "https://app.example.com",
	organizationId: "org-test",
	token: "token",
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
		mocks.resolveContext.mockResolvedValue(ctx)
		mocks.loadConnectors.mockResolvedValue({ connectors: [connector()] })
	})

	it("authenticates the connector and refreshes every gateway server name", async () => {
		mocks.runOAuth.mockResolvedValue({ ok: true, callerState: "CONNECTION_STATE_CONNECTED" })
		const provider = createGatewayExternalCatalogProvider({
			pi: {} as never,
			serverNames: () => ["kimchi-mcp-gateway", "custom-gateway"],
		})

		const entries = await provider.authenticate?.("conn-1")

		expect(mocks.runOAuth).toHaveBeenCalledWith(ctx, "app-1", { openUrl: expect.any(Function) })
		expect(mocks.refreshCatalog).toHaveBeenCalledTimes(2)
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(1, { pi: {}, serverName: "kimchi-mcp-gateway" })
		expect(mocks.refreshCatalog).toHaveBeenNthCalledWith(2, { pi: {}, serverName: "custom-gateway" })
		expect(entries?.[0]?.status).toBe("connected")
	})

	it("does not refresh when OAuth fails", async () => {
		mocks.runOAuth.mockResolvedValue({ ok: false, error: "Timed out waiting for the browser sign-in." })
		const provider = createGatewayExternalCatalogProvider({ pi: {} as never, serverNames: () => ["gateway"] })

		await expect(provider.authenticate?.("conn-1")).rejects.toThrow("Timed out")
		expect(mocks.refreshCatalog).not.toHaveBeenCalled()
	})

	it("disconnects the caller token and refreshes the runtime catalog", async () => {
		mocks.disconnectOAuth.mockResolvedValue(undefined)
		const provider = createGatewayExternalCatalogProvider({ pi: {} as never, serverNames: () => ["gateway"] })

		await provider.disconnect?.("conn-1")

		expect(mocks.disconnectOAuth).toHaveBeenCalledWith(ctx, "app-1")
		expect(mocks.refreshCatalog).toHaveBeenCalledWith({ pi: {}, serverName: "gateway" })
	})
})
