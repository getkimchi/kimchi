import { createHash } from "node:crypto"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { openUrl, refreshMcpServerCatalog } from "pi-mcp-adapter"
import type {
	McpExternalAuthResult,
	McpExternalCatalogEntry,
	McpExternalCatalogProvider,
	McpExternalTool,
} from "pi-mcp-adapter/types"
import { GATEWAY_SERVER_NAME } from "./gateway.js"
import {
	type GatewayConnector,
	type GatewayConnectorAuthStatus,
	type GatewayConnectorContext,
	loadGatewayConnectors,
	loadGatewayConnectorTools,
	resolveGatewayConnectorContext,
} from "./gateway-connections.js"
import { disconnectGatewayOAuth, runGatewayOAuth } from "./gateway-oauth.js"

const CATALOG_TITLE = "Connectors in Your Organization"
const NO_ORGANIZATION_TOOLS = "No organization connector tools available"
const RETRY_GUIDANCE = "Retry later or contact your organization admin if the problem continues."
const CATALOG_CACHE_TTL_MS = 30_000

export interface GatewayExternalCatalogOptions {
	/** Session working directory; the gateway credential is resolved from it like the runtime's. */
	cwd: string
	pi?: ExtensionAPI
	serverNames?: () => string[]
	hasAvailableTools?: () => boolean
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

function statusLabel(status: GatewayConnectorAuthStatus): string {
	switch (status) {
		case "connected":
			return "connected"
		case "disconnected":
			return "needs auth"
		case "error":
			return "auth error"
		case "org-managed":
			return "org-managed"
		default:
			return "unknown"
	}
}

function policyDetails(connector: GatewayConnector): string {
	const parts: string[] = []
	switch (connector.toolPolicy) {
		case "DEFAULT_TOOL_POLICY_READ_ONLY":
			parts.push("read-only tools")
			break
		case "DEFAULT_TOOL_POLICY_ALLOW_ALL":
			parts.push("all tools allowed")
			break
		default:
			parts.push("default tool policy")
	}
	if (connector.allowedToolNames.length > 0) parts.push(`allow: ${connector.allowedToolNames.join(", ")}`)
	if (connector.blockedToolNames.length > 0) parts.push(`block: ${connector.blockedToolNames.join(", ")}`)

	return parts.join(" · ")
}

export function toExternalCatalogEntry(
	connector: GatewayConnector,
	options: { errorMessage?: string } = {},
): McpExternalCatalogEntry {
	return {
		id: connector.id,
		name: connector.name,
		...(connector.serverUri ? { description: connector.serverUri } : {}),
		status: externalStatus(connector.authStatus),
		statusLabel: statusLabel(connector.authStatus),
		...((options.errorMessage ?? connector.toolsError)
			? { errorMessage: options.errorMessage ?? connector.toolsError }
			: {}),
		details: policyDetails(connector),
		tools: externalTools(connector),
		...(connector.toolsPending ? { toolsPending: true } : {}),
		canAuthenticate: connector.authType === "oauthApp",
		canDisconnect: connector.authType === "oauthApp" && connector.authStatus !== "unknown",
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export function createGatewayExternalCatalogProvider(
	options: GatewayExternalCatalogOptions,
): McpExternalCatalogProvider {
	let connectorsById = new Map<string, GatewayConnector>()
	let connectorsKey: string | undefined
	let loadInFlight: { key: string; promise: Promise<McpExternalCatalogEntry[]> } | undefined
	let cachedEntries: { key: string; at: number; entries: McpExternalCatalogEntry[] } | undefined

	const invalidateCache = () => {
		cachedEntries = undefined
	}

	const contextKey = (ctx: GatewayConnectorContext) => {
		const token = ctx.headers.Authorization ?? ""
		return `${ctx.organizationId}:${createHash("sha256").update(token).digest("hex")}`
	}

	const refreshRuntime = async (signal?: AbortSignal, invalidateOnError = false): Promise<string | undefined> => {
		const names = options.serverNames?.() ?? []
		const errors: string[] = []
		for (const serverName of names) {
			if (signal?.aborted || !options.pi) break
			try {
				await refreshMcpServerCatalog({
					pi: options.pi,
					serverName,
					...(signal ? { signal } : {}),
					...(invalidateOnError ? { invalidateOnError: true } : {}),
				})
			} catch (error) {
				if (!signal?.aborted) errors.push(`${serverName}: ${messageOf(error)}`)
			}
		}
		if (signal?.aborted) errors.push("gateway tool refresh was cancelled.")
		return errors.length > 0 ? errors.join("; ") : undefined
	}

	const load = async (signal?: AbortSignal): Promise<McpExternalCatalogEntry[]> => {
		const ctx = await resolveGatewayConnectorContext({ cwd: options.cwd, ...(signal ? { signal } : {}) })
		if (!ctx) return []
		const key = contextKey(ctx)
		if (cachedEntries?.key === key && Date.now() - cachedEntries.at < CATALOG_CACHE_TTL_MS) {
			return cachedEntries.entries
		}
		if (loadInFlight?.key === key) return loadInFlight.promise
		const promise = (async () => {
			const result = await loadGatewayConnectors(ctx, signal ? { signal } : {})
			connectorsById = new Map(result.connectors.map((connector) => [connector.id, connector]))
			connectorsKey = key
			const entries = result.connectors.map((connector) =>
				toExternalCatalogEntry(connector, result.warning ? { errorMessage: result.warning } : undefined),
			)
			cachedEntries = { key, at: Date.now(), entries }
			return entries
		})().finally(() => {
			if (loadInFlight?.promise === promise) loadInFlight = undefined
		})
		loadInFlight = { key, promise }
		return promise
	}

	const resolveConnector = async (
		ctx: GatewayConnectorContext,
		entryId: string,
		signal?: AbortSignal,
	): Promise<GatewayConnector> => {
		const key = contextKey(ctx)
		const cached = connectorsKey === key ? connectorsById.get(entryId) : undefined
		if (cached) return cached
		const result = await loadGatewayConnectors(ctx, signal ? { signal } : {})
		connectorsById = new Map(result.connectors.map((connector) => [connector.id, connector]))
		connectorsKey = key
		const connector = connectorsById.get(entryId)
		if (!connector) throw new Error("The gateway connector is no longer available.")
		return connector
	}

	const finishAuthAction = async (signal?: AbortSignal, invalidateOnError = false): Promise<McpExternalAuthResult> => {
		const refreshError = await refreshRuntime(signal, invalidateOnError)
		invalidateCache()
		const notices = refreshError ? [`Tools may be stale: ${refreshError}`] : []
		let entries: McpExternalCatalogEntry[] | undefined
		if (!signal?.aborted) {
			try {
				entries = await load(signal)
			} catch (error) {
				const reason = signal?.aborted ? "cancelled" : messageOf(error)
				notices.push(`Reloading connectors failed: ${reason}`)
			}
		}
		return { ok: true, ...(entries ? { entries } : {}), ...(notices.length ? { notice: notices.join(" ") } : {}) }
	}

	const authOptions = (signal: AbortSignal | undefined) => ({
		...(options.pi
			? { openUrl: (url: string) => openUrl(options.pi as ExtensionAPI, url, process.env.BROWSER, signal) }
			: {}),
		...(signal ? { signal } : {}),
	})

	return {
		id: GATEWAY_SERVER_NAME,
		title: CATALOG_TITLE,
		emptyMessage: () => (options.hasAvailableTools?.() === false ? NO_ORGANIZATION_TOOLS : undefined),
		load,
		refresh: async (entryId, refreshOptions) => {
			const signal = refreshOptions?.signal
			signal?.throwIfAborted()
			if (!entryId || refreshOptions?.intent === "runtime-retry") {
				const refreshError = await refreshRuntime(signal)
				signal?.throwIfAborted()
				if (refreshError) throw new Error(`${refreshError} ${RETRY_GUIDANCE}`)
			}
			if (entryId) {
				const ctx = await resolveGatewayConnectorContext({
					cwd: options.cwd,
					...(refreshOptions?.signal ? { signal: refreshOptions.signal } : {}),
				})
				if (!ctx) return []
				const connector = await resolveConnector(ctx, entryId, refreshOptions?.signal)
				const loaded = await loadGatewayConnectorTools(
					ctx,
					entryId,
					refreshOptions?.signal ? { signal: refreshOptions.signal } : {},
				)
				const updated = { ...connector, toolsError: undefined, ...loaded, toolsPending: false }
				connectorsById.set(entryId, updated)
				const entries = [...connectorsById.values()].map((candidate) =>
					candidate.id === entryId ? toExternalCatalogEntry(updated) : toExternalCatalogEntry(candidate),
				)
				cachedEntries = { key: contextKey(ctx), at: Date.now(), entries }
				return entries
			}
			invalidateCache()
			return load(refreshOptions?.signal)
		},
		authenticate: async (entryId, actionOptions): Promise<McpExternalAuthResult> => {
			const ctx = await resolveGatewayConnectorContext({
				cwd: options.cwd,
				...(actionOptions?.signal ? { signal: actionOptions.signal } : {}),
			})
			if (!ctx) return { ok: false, message: "No gateway credential is available." }
			const connector = await resolveConnector(ctx, entryId, actionOptions?.signal)
			if (!connector.oauthAppId) return { ok: false, message: "This connector does not use OAuth." }
			const result = await runGatewayOAuth(ctx, connector.oauthAppId, authOptions(actionOptions?.signal))
			if (!result.ok) return { ok: false, message: result.error ?? "OAuth did not complete." }
			return finishAuthAction(actionOptions?.signal)
		},
		disconnect: async (entryId, actionOptions): Promise<McpExternalAuthResult> => {
			const ctx = await resolveGatewayConnectorContext({
				cwd: options.cwd,
				...(actionOptions?.signal ? { signal: actionOptions.signal } : {}),
			})
			if (!ctx) return { ok: false, message: "No gateway credential is available." }
			const connector = await resolveConnector(ctx, entryId, actionOptions?.signal)
			if (!connector.oauthAppId) return { ok: false, message: "This connector does not use OAuth." }
			await disconnectGatewayOAuth(ctx, connector.oauthAppId, {
				...(actionOptions?.signal ? { signal: actionOptions.signal } : {}),
			})
			return finishAuthAction(actionOptions?.signal, true)
		},
	}
}
