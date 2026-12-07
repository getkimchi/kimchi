import { createHash } from "node:crypto"
import { verifyApiKey } from "../../api/organizations.js"
import { gatewayAuthHeaders, resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { getEnvironmentApiKey, readApiKeyFromConfigFile, resolveEndpoints } from "../../config.js"
import { boundedResponse, fetchWithRetry } from "../../utils/http.js"
import { mapWithConcurrency } from "../../utils/map-concurrency.js"
import { isSecureUrl } from "./gateway.js"

const PAGE_LIMIT = 100
const MAX_PAGES = 50
const REQUEST_TIMEOUT_MS = 10_000
const MAX_RESPONSE_CHARS = 1_000_000
const TOOL_FETCH_CONCURRENCY = 4
const MAX_CONNECTOR_TOOLS = 20_000
const ORG_CACHE_TTL_MS = 30_000
let verifiedOrg: { tokenHash: string; organizationId: string; at: number } | undefined

export type GatewayConnectorAuthStatus = "connected" | "disconnected" | "error" | "org-managed" | "unknown"

export interface GatewayConnectorTool {
	name: string
	description: string
	readOnly: boolean
}

export interface GatewayConnector {
	id: string
	name: string
	serverUri: string
	authType: string
	oauthAppId?: string
	toolPolicy: string
	allowedToolNames: string[]
	blockedToolNames: string[]
	tools: GatewayConnectorTool[]
	toolsError?: string
	authStatus: GatewayConnectorAuthStatus
}

export interface GatewayConnectorContext {
	apiBaseUrl: string
	webAppUrl: string
	organizationId: string
	headers: Record<string, string>
}

export interface GatewayConnectorResult {
	connectors: GatewayConnector[]
	warning?: string
}

interface GatewayConnectionRecord {
	id: string
	name: string
	serverUri: string
	auth: Record<string, unknown>
	defaultToolPolicy?: string
	allowedToolNames?: string[]
	blockedToolNames?: string[]
}

interface OAuthAppRecord {
	id: string
	callerState?: string
}

export class GatewayConnectorError extends Error {
	readonly status: number

	constructor(status: number, message: string) {
		super(message)
		this.name = "GatewayConnectorError"
		this.status = status
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []
}

function errorMessage(error: unknown): string {
	if (error instanceof GatewayConnectorError) return error.message
	if (error instanceof Error) return error.message
	return String(error)
}

async function readJson(response: Response): Promise<unknown> {
	const declaredLength = Number(response.headers.get("content-length") ?? "0")
	if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_CHARS) {
		throw new GatewayConnectorError(response.status, "Gateway response is too large")
	}
	const text = await response.text()
	if (text.length > MAX_RESPONSE_CHARS)
		throw new GatewayConnectorError(response.status, "Gateway response is too large")
	if (text.length === 0) return undefined
	try {
		return JSON.parse(text)
	} catch {
		throw new GatewayConnectorError(response.status, "Gateway returned invalid JSON")
	}
}

async function fetchJson(
	ctx: GatewayConnectorContext,
	path: string,
	options: { method?: string; body?: unknown; signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<unknown> {
	const bodyController = new AbortController()
	const operationController = new AbortController()
	const operationTimer = setTimeout(
		() => operationController.abort(new Error("Gateway request timed out")),
		REQUEST_TIMEOUT_MS * 4,
	)
	const operationSignal = options.signal
		? AbortSignal.any([options.signal, operationController.signal])
		: operationController.signal
	const bodySignal = AbortSignal.any([operationSignal, bodyController.signal])
	let bodyTimer: ReturnType<typeof setTimeout> | undefined
	try {
		const response = await fetchWithRetry(
			`${ctx.apiBaseUrl}${path}`,
			{
				method: options.method ?? "GET",
				headers: {
					...ctx.headers,
					Accept: "application/json",
					...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
				},
				...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
			},
			{
				fetchImpl: options.fetchImpl,
				signal: operationSignal,
				timeoutMs: REQUEST_TIMEOUT_MS,
				retry: { maxRetries: 2 },
			},
		)
		bodyTimer = setTimeout(() => bodyController.abort(new Error("Gateway response timed out")), REQUEST_TIMEOUT_MS)
		const bounded = await boundedResponse(response, MAX_RESPONSE_CHARS, bodySignal, "Gateway response is too large")
		const body = await readJson(bounded)
		if (!response.ok) {
			const message = isRecord(body) && typeof body.message === "string" ? body.message : `HTTP ${response.status}`
			throw new GatewayConnectorError(response.status, message)
		}
		return body
	} finally {
		clearTimeout(operationTimer)
		if (bodyTimer) clearTimeout(bodyTimer)
	}
}

function parseConnection(value: unknown): GatewayConnectionRecord | undefined {
	if (!isRecord(value)) return undefined
	const id = stringValue(value.id)
	const name = stringValue(value.name)
	const serverUri = stringValue(value.serverUri)
	if (!id || !name || !serverUri || !isRecord(value.auth)) return undefined
	return {
		id,
		name,
		serverUri,
		auth: value.auth,
		...(typeof value.defaultToolPolicy === "string" ? { defaultToolPolicy: value.defaultToolPolicy } : {}),
		allowedToolNames: stringArray(value.allowedToolNames),
		blockedToolNames: stringArray(value.blockedToolNames),
	}
}

function parseOAuthApp(value: unknown): OAuthAppRecord | undefined {
	if (!isRecord(value)) return undefined
	const id = stringValue(value.id)
	if (!id) return undefined
	return { id, ...(typeof value.callerState === "string" ? { callerState: value.callerState } : {}) }
}

async function listAllPages<T>(
	ctx: GatewayConnectorContext,
	path: string,
	parse: (value: unknown) => T | undefined,
	options: { signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<T[]> {
	const items: T[] = []
	const seenCursors = new Set<string>()
	let cursor: string | undefined
	for (let page = 0; page < MAX_PAGES; page++) {
		const params = new URLSearchParams({ "page.limit": String(PAGE_LIMIT) })
		if (cursor) params.set("page.cursor", cursor)
		const body = await fetchJson(ctx, `${path}?${params.toString()}`, options)
		if (!isRecord(body)) throw new GatewayConnectorError(200, "Gateway returned an invalid list response")
		const rawItems = Array.isArray(body.items) ? body.items : []
		for (const raw of rawItems) {
			const parsed = parse(raw)
			if (parsed) items.push(parsed)
		}
		const next = stringValue(body.nextPageCursor)
		if (!next) break
		if (seenCursors.has(next)) {
			throw new GatewayConnectorError(200, "Gateway pagination cursor did not advance")
		}
		if (page === MAX_PAGES - 1) {
			throw new GatewayConnectorError(200, "Gateway list exceeded the pagination limit")
		}
		seenCursors.add(next)
		cursor = next
	}
	return items
}

function authType(auth: Record<string, unknown>): { type: string; oauthAppId?: string } {
	if (isRecord(auth.oauthApp)) {
		const oauthAppId = stringValue(auth.oauthApp.oauthAppId)
		return { type: "oauthApp", ...(oauthAppId ? { oauthAppId } : {}) }
	}
	if (isRecord(auth.basic)) return { type: "basic" }
	if (isRecord(auth.token)) return { type: "token" }
	if (isRecord(auth.header)) return { type: "header" }
	if (isRecord(auth.clientCredentials)) return { type: "clientCredentials" }
	return { type: "unknown" }
}

function authStatus(type: string, app: OAuthAppRecord | undefined): GatewayConnectorAuthStatus {
	if (type === "unknown") return "unknown"
	if (type !== "oauthApp") return "org-managed"
	switch (app?.callerState) {
		case "CONNECTION_STATE_CONNECTED":
			return "connected"
		case "CONNECTION_STATE_DISCONNECTED":
			return "disconnected"
		case "CONNECTION_STATE_ERROR":
			return "error"
		case "CONNECTION_STATE_UNSPECIFIED":
			return "disconnected"
		default:
			return "unknown"
	}
}

function parseTools(value: unknown): GatewayConnectorTool[] {
	if (!isRecord(value) || !Array.isArray(value.tools)) return []
	const tools: GatewayConnectorTool[] = []
	for (const raw of value.tools) {
		if (!isRecord(raw)) continue
		const name = stringValue(raw.name)
		if (!name) continue
		tools.push({
			name,
			description: typeof raw.description === "string" ? raw.description : "",
			readOnly: raw.readOnlyHint === true,
		})
	}
	return tools
}

export async function resolveGatewayConnectorContext(
	options: { signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<GatewayConnectorContext | undefined> {
	const credentials = resolveGatewayCredentials({
		apiKey: getEnvironmentApiKey() ?? readApiKeyFromConfigFile() ?? "",
	})
	if (!credentials.token) return undefined
	const endpoints = resolveEndpoints()
	if (!isSecureUrl(endpoints.platformApiUrl)) {
		throw new Error("The gateway API endpoint must use HTTPS (loopback HTTP is allowed for local development).")
	}
	let organizationId = credentials.organizationId
	if (!organizationId) {
		if (credentials.source !== "api-key") {
			throw new Error("Your Kimchi login has no organization selected. Sign in again and choose an organization.")
		}
		const tokenHash = createHash("sha256").update(credentials.token).digest("hex")
		if (verifiedOrg?.tokenHash === tokenHash && Date.now() - verifiedOrg.at < ORG_CACHE_TTL_MS) {
			organizationId = verifiedOrg.organizationId
		} else {
			const verifyController = new AbortController()
			const verifyTimer = setTimeout(
				() => verifyController.abort(new Error("Gateway organization verification timed out")),
				REQUEST_TIMEOUT_MS * 4,
			)
			const verifySignal = options.signal
				? AbortSignal.any([options.signal, verifyController.signal])
				: verifyController.signal
			let verified: Awaited<ReturnType<typeof verifyApiKey>>
			try {
				verified = await verifyApiKey(credentials.token, {
					endpoint: endpoints.platformApiUrl,
					fetch: options.fetchImpl,
					signal: verifySignal,
					retry: { maxRetries: 2 },
				})
			} finally {
				clearTimeout(verifyTimer)
			}
			organizationId = verified.organizationId
			verifiedOrg = { tokenHash, organizationId, at: Date.now() }
		}
	}
	return {
		apiBaseUrl: endpoints.platformApiUrl.replace(/\/+$/, ""),
		webAppUrl: endpoints.webAppUrl.replace(/\/+$/, ""),
		organizationId,
		headers: gatewayAuthHeaders({ token: credentials.token, organizationId }),
	}
}

export async function loadGatewayConnectors(
	ctx: GatewayConnectorContext,
	options: { signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<GatewayConnectorResult> {
	const orgPath = `/ai-optimizer/v1beta/organizations/${encodeURIComponent(ctx.organizationId)}`
	const [connections, oauthAppsResult] = await Promise.all([
		listAllPages(ctx, `${orgPath}/mcp-gateway-admin/connections`, parseConnection, options),
		listAllPages(ctx, `${orgPath}/oauth-apps`, parseOAuthApp, options)
			.then((apps) => ({ apps, warning: undefined as string | undefined }))
			.catch((error) => ({
				apps: [] as OAuthAppRecord[],
				warning: `OAuth status unavailable: ${errorMessage(error)}`,
			})),
	])
	options.signal?.throwIfAborted()
	const appById = new Map(oauthAppsResult.apps.map((app) => [app.id, app]))
	let remainingToolBudget = MAX_CONNECTOR_TOOLS
	let truncationWarning: string | undefined
	const connectors = await mapWithConcurrency(
		connections,
		TOOL_FETCH_CONCURRENCY,
		async (connection): Promise<GatewayConnector> => {
			const { type, oauthAppId } = authType(connection.auth)
			let tools: GatewayConnectorTool[] = []
			let toolsError: string | undefined
			try {
				if (remainingToolBudget > 0) {
					const body = await fetchJson(
						ctx,
						`${orgPath}/mcp-gateway-admin/connections/${encodeURIComponent(connection.id)}/tools`,
						options,
					)
					tools = parseTools(body)
					remainingToolBudget -= tools.length
					if (remainingToolBudget < 0) {
						tools = []
						truncationWarning = `Connector tool metadata truncated after ${MAX_CONNECTOR_TOOLS} tools.`
					}
				} else {
					truncationWarning ??= `Connector tool metadata truncated after ${MAX_CONNECTOR_TOOLS} tools.`
				}
			} catch (error) {
				if (options.signal?.aborted) throw options.signal.reason
				toolsError = errorMessage(error)
			}
			return {
				id: connection.id,
				name: connection.name,
				serverUri: connection.serverUri,
				authType: type,
				...(oauthAppId ? { oauthAppId } : {}),
				toolPolicy: connection.defaultToolPolicy ?? "DEFAULT_TOOL_POLICY_ALLOW_ALL",
				allowedToolNames: connection.allowedToolNames ?? [],
				blockedToolNames: connection.blockedToolNames ?? [],
				tools,
				...(toolsError ? { toolsError } : {}),
				authStatus: authStatus(type, oauthAppId ? appById.get(oauthAppId) : undefined),
			}
		},
	)
	const warning = [oauthAppsResult.warning, truncationWarning].filter(Boolean).join(" ") || undefined
	return {
		connectors,
		...(warning ? { warning } : {}),
	}
}

export async function requestGatewayJson(
	ctx: GatewayConnectorContext,
	path: string,
	options: { method?: string; body?: unknown; signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<unknown> {
	return fetchJson(ctx, path, options)
}

export async function getGatewayOAuthCallerState(
	ctx: GatewayConnectorContext,
	oauthAppId: string,
	options: { signal?: AbortSignal; fetchImpl?: typeof globalThis.fetch } = {},
): Promise<string | undefined> {
	const body = await fetchJson(
		ctx,
		`/ai-optimizer/v1beta/organizations/${encodeURIComponent(ctx.organizationId)}/oauth-apps/${encodeURIComponent(oauthAppId)}`,
		options,
	)
	if (!isRecord(body)) return undefined
	return typeof body.callerState === "string" ? body.callerState : undefined
}
