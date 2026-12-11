import { stripVTControlCharacters } from "node:util"
import type { McpPanelCallbacks, MetadataCache, ServerEntry } from "pi-mcp-adapter/types"
import { describe, expect, it, vi } from "vitest"
import { createMcpPanel } from "../../../node_modules/pi-mcp-adapter/mcp-panel.ts"
import { computeServerHash } from "../../../node_modules/pi-mcp-adapter/metadata-cache.ts"

function createCallbacks(overrides: Partial<McpPanelCallbacks> = {}): McpPanelCallbacks {
	return {
		reconnect: vi.fn(async () => true),
		canAuthenticate: () => false,
		authenticate: vi.fn(async () => {
			throw new Error("Authentication is not used by this render test")
		}),
		getConnectionStatus: () => "connected",
		refreshCacheAfterReconnect: () => null,
		...overrides,
	}
}

function renderProviderPanel(overrides: Partial<McpPanelCallbacks>): string {
	const panel = createMcpPanel(
		{ mcpServers: {} },
		null,
		new Map(),
		createCallbacks(overrides),
		{
			requestRender: vi.fn(),
		},
		vi.fn(),
	)
	try {
		return stripVTControlCharacters(panel.render(120).join("\n"))
	} finally {
		panel.dispose()
	}
}

function renderConnectedGateway(toolCount: number, directTools: ServerEntry["directTools"]): string {
	const definition: ServerEntry = {
		url: "https://example.test/mcp",
		directTools,
		lifecycle: "keep-alive",
	}
	const tools = Array.from({ length: toolCount }, (_, index) => ({
		name: `connector_tool_${index + 1}`,
		description: "Read connector data",
		inputSchema: { type: "object" as const, properties: {} },
	}))
	const cache: MetadataCache = {
		version: 1,
		servers: {
			"mcp-gateway": {
				configHash: computeServerHash(definition, {}),
				tools,
				resources: [],
				cachedAt: Date.now(),
			},
		},
	}
	const callbacks: McpPanelCallbacks = createCallbacks()
	const panel = createMcpPanel(
		{ mcpServers: { "mcp-gateway": definition }, settings: { toolPrefix: "none" } },
		cache,
		new Map(),
		callbacks,
		{ requestRender: vi.fn() },
		vi.fn(),
	)
	try {
		return stripVTControlCharacters(panel.render(120).join("\n"))
	} finally {
		panel.dispose()
	}
}

describe("gateway MCP panel status", () => {
	it("omits the meaningless zero-direct count and shows tools with the connected state", () => {
		const rendered = renderConnectedGateway(21, false)
		const gatewayRow = rendered.split("\n").find((line) => line.includes("mcp-gateway"))
		expect(gatewayRow).toBeDefined()
		expect(gatewayRow).toContain("21 tools")
		expect(gatewayRow).toContain("connected")
		expect(gatewayRow).not.toContain("0/21")
		expect(gatewayRow).not.toContain("direct")
	})

	it("keeps the selection count when the user selects a direct tool", () => {
		const rendered = renderConnectedGateway(21, ["connector_tool_1"])
		const gatewayRow = rendered.split("\n").find((line) => line.includes("mcp-gateway"))
		expect(gatewayRow).toContain("1/21 direct")
		expect(gatewayRow).toContain("connected")
	})

	it("renders the organization heading and neutral state with no local servers", () => {
		const rendered = renderProviderPanel({
			externalCatalogs: [
				{
					id: "organization",
					title: "Connectors in Your Organization",
					entries: [],
					emptyMessage: "No organization connector tools available",
				},
			],
		})

		expect(rendered).toContain("Connectors in Your Organization")
		expect(rendered).toContain("No organization connector tools available")
		expect(rendered).not.toContain("No MCP servers configured")
	})

	it("renders an initial provider-load error rather than pretending there is no provider", () => {
		const rendered = renderProviderPanel({
			externalCatalogs: [
				{
					id: "organization",
					title: "Connectors in Your Organization",
					entries: [],
					error: "capability aggregation failed",
				},
			],
		})

		expect(rendered).toContain("Connectors in Your Organization")
		expect(rendered).toContain("capability aggregation failed")
		expect(rendered).not.toContain("No MCP servers configured")
	})

	it("keeps connector rows and shows the actual error when runtime retry fails", async () => {
		const refreshExternalCatalog = vi.fn(async () => ({
			id: "organization",
			title: "Connectors in Your Organization",
			entries: [],
			error: "capability aggregation failed",
		}))
		const callbacks = createCallbacks({
			externalCatalogs: [
				{
					id: "organization",
					title: "Connectors in Your Organization",
					entries: [
						{
							id: "calendar",
							name: "Calendar",
							status: "org-managed",
							tools: [{ name: "list_events" }],
						},
					],
				},
			],
			refreshExternalCatalog,
		})
		const panel = createMcpPanel({ mcpServers: {} }, null, new Map(), callbacks, { requestRender: vi.fn() }, vi.fn())
		try {
			panel.handleInput("\x12")
			await vi.waitFor(() => {
				expect(refreshExternalCatalog).toHaveBeenCalledWith(
					"organization",
					"calendar",
					expect.any(AbortSignal),
					"runtime-retry",
				)
			})
			const rendered = stripVTControlCharacters(panel.render(120).join("\n"))
			expect(rendered).toContain("Refresh failed for Calendar: capability aggregation failed")
			expect(rendered).toContain("Calendar")
			expect(rendered).toContain("1 tools")
			expect(rendered).not.toContain("Calendar refreshed.")
		} finally {
			panel.dispose()
		}
	})
})
