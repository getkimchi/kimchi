import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { openUrl, refreshMcpServerCatalog } from "pi-mcp-adapter"
import type { McpExternalCatalogEntry, McpExternalCatalogProvider, McpExternalTool } from "pi-mcp-adapter/types"
import { GATEWAY_SERVER_NAME } from "./gateway.js"
import {
	type GatewayConnector,
	type GatewayConnectorAuthStatus,
	type GatewayConnectorContext,
	loadGatewayConnectors,
	resolveGatewayConnectorContext,
} from "./gateway-connections.js"
import { disconnectGatewayOAuth, runGatewayOAuth } from "./gateway-oauth.js"

const CATALOG_TITLE = "Gateway connectors"

export interface GatewayExternalCatalogOptions {
	pi?: ExtensionAPI
	serverNames?: () => string[]
}

function externalStatus(status: GatewayConnectorAuthStatus): McpExternalCatalogEntry["status"] {
	switch (status) {
		case "connected":
			return "connected"
		case "disconnected":
			return "disconnected"
		case "error":
			return "error"
		case "org-managed":
			return "org-managed"
		default:
			return "unavailable"
	}
}

function externalTools(connector: GatewayConnector): McpExternalTool[] {
	return connector.tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		readOnly: tool.readOnly,
	}))
}

export function toExternalCatalogEntry(connector: GatewayConnector): McpExternalCatalogEntry {
	return {
		id: connector.id,
		name: connector.name,
		...(connector.serverUri ? { description: connector.serverUri } : {}),
		status: externalStatus(connector.authStatus),
		...(connector.authStatus === "unknown" ? { statusLabel: "unknown" } : {}),
		...(connector.toolsError ? { errorMessage: connector.toolsError } : {}),
		tools: externalTools(connector),
		canAuthenticate: connector.authType === "oauthApp",
		canDisconnect: connector.authType === "oauthApp" && connector.authStatus !== "unknown",
	}
}

export function createGatewayExternalCatalogProvider(
	options: GatewayExternalCatalogOptions = {},
): McpExternalCatalogProvider {
	let connectorsById = new Map<string, GatewayConnector>()

	const refreshRuntime = async (): Promise<void> => {
		if (!options.pi) return
		const names = options.serverNames?.() ?? []
		for (const serverName of names) {
			await refreshMcpServerCatalog({ pi: options.pi, serverName })
		}
	}

	const load = async (): Promise<McpExternalCatalogEntry[]> => {
		const ctx = await resolveGatewayConnectorContext()
		if (!ctx) return []
		const result = await loadGatewayConnectors(ctx)
		connectorsById = new Map(result.connectors.map((connector) => [connector.id, connector]))
		return result.connectors.map(toExternalCatalogEntry)
	}

	const resolveConnector = async (ctx: GatewayConnectorContext, entryId: string): Promise<GatewayConnector> => {
		const cached = connectorsById.get(entryId)
		if (cached) return cached
		const result = await loadGatewayConnectors(ctx)
		connectorsById = new Map(result.connectors.map((connector) => [connector.id, connector]))
		const connector = connectorsById.get(entryId)
		if (!connector) throw new Error("The gateway connector is no longer available.")
		return connector
	}

	return {
		id: GATEWAY_SERVER_NAME,
		title: CATALOG_TITLE,
		load,
		refresh: async () => {
			await refreshRuntime()
			return load()
		},
		authenticate: async (entryId: string) => {
			const ctx = await resolveGatewayConnectorContext()
			if (!ctx) throw new Error("No gateway credential is available.")
			const connector = await resolveConnector(ctx, entryId)
			if (!connector.oauthAppId) throw new Error("This connector does not use OAuth.")
			const pi = options.pi
			const result = await runGatewayOAuth(ctx, connector.oauthAppId, {
				...(pi ? { openUrl: (url: string) => openUrl(pi, url, process.env.BROWSER) } : {}),
			})
			if (!result.ok) throw new Error(result.error ?? "OAuth did not complete.")
			await refreshRuntime()
			return load()
		},
		disconnect: async (entryId: string) => {
			const ctx = await resolveGatewayConnectorContext()
			if (!ctx) throw new Error("No gateway credential is available.")
			const connector = await resolveConnector(ctx, entryId)
			if (!connector.oauthAppId) throw new Error("This connector does not use OAuth.")
			await disconnectGatewayOAuth(ctx, connector.oauthAppId)
			await refreshRuntime()
			return load()
		},
	}
}
