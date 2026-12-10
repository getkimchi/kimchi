import { type BearerCredentials, gatewayAuthHeaders } from "../../../auth/gateway-credentials.js"
import { checkResponse, fetchWithTimeout, resolveEndpoint } from "../../../sandbox/cloud/http.js"
import { type GatewayConnectorContext, GatewayConnectorError } from "../../mcp/gateway-connections.js"
import { startGatewayOAuthLogin, waitForGatewayOAuth } from "../../mcp/gateway-oauth.js"

export type GitProvider = "github" | "gitlab"
export type GitHost = "github.com" | "gitlab.com"
export type GitAppState = "connected" | "disconnected" | "error" | "never"

export interface GitApp {
	id: string
	name: string
	provider: GitProvider
	host: GitHost
	state: GitAppState
}

export interface GitClientDeps {
	/** Called before every request: a sign-in can take minutes, longer than a token may live. */
	credentials: () => BearerCredentials
	endpoint: string | undefined
	orgId: string
	webAppUrl: string
	fetch?: typeof globalThis.fetch
}

export type GitWaitResult = "connected" | "timeout" | "cancelled"

export interface GitWaitOptions {
	signal: AbortSignal
	timeoutMs?: number
	pollIntervalMs?: number
}

const PAGE_LIMIT = 100
const MAX_PAGES = 50
const CONNECTED = "CONNECTION_STATE_CONNECTED"

export const BAD_LINK_MESSAGE = "The server sent a sign-in link kimchi could not use."
export const APP_NOT_FOUND_MESSAGE = "This app no longer exists in your organization."

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function appsPath(deps: GitClientDeps): string {
	return `${resolveEndpoint({ endpoint: deps.endpoint })}/ai-optimizer/v1beta/organizations/${encodeURIComponent(deps.orgId)}/oauth-apps`
}

async function request(
	deps: GitClientDeps,
	url: string,
	init: { method: "GET" | "POST"; body?: unknown },
	signal?: AbortSignal,
): Promise<Response> {
	return fetchWithTimeout(
		url,
		{
			method: init.method,
			headers: {
				...gatewayAuthHeaders(deps.credentials()),
				Accept: "application/json",
				...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		},
		deps.fetch ?? globalThis.fetch,
		30_000,
		signal,
	)
}

async function readJson(resp: Response): Promise<unknown> {
	const text = await resp.text()
	try {
		return JSON.parse(text)
	} catch {
		throw new Error("The server sent a response kimchi could not read.")
	}
}

function hostOf(patterns: string[]): GitHost | undefined {
	const lower = patterns.map((p) => p.toLowerCase())
	if (lower.some((p) => p === "github.com" || p === "*.github.com")) return "github.com"
	if (lower.some((p) => p === "gitlab.com" || p === "*.gitlab.com")) return "gitlab.com"
	return undefined
}

function stateOf(callerState: unknown): GitAppState {
	if (callerState === CONNECTED) return "connected"
	if (callerState === "CONNECTION_STATE_DISCONNECTED") return "disconnected"
	if (callerState === "CONNECTION_STATE_ERROR") return "error"
	return "never"
}

/**
 * The backend has no provider field yet, so the host patterns decide, as the
 * console seems to do. Apps with `discovery` are MCP-only (DCR) and skipped.
 */
export function toGitApp(raw: unknown): GitApp | undefined {
	if (!isRecord(raw)) return undefined
	if (raw.discovery !== undefined && raw.discovery !== null) return undefined
	if (typeof raw.id !== "string" || raw.id.length === 0) return undefined
	const patterns = Array.isArray(raw.hostPatterns)
		? raw.hostPatterns.filter((p): p is string => typeof p === "string")
		: []
	const host = hostOf(patterns)
	if (!host) return undefined
	return {
		id: raw.id,
		name: typeof raw.name === "string" && raw.name.length > 0 ? raw.name : raw.id,
		provider: host === "github.com" ? "github" : "gitlab",
		host,
		state: stateOf(raw.callerState),
	}
}

function compareApps(a: GitApp, b: GitApp): number {
	if (a.provider !== b.provider) return a.provider === "github" ? -1 : 1
	return a.name.localeCompare(b.name)
}

/** The org's GitHub and GitLab apps with the caller's state. A 404 means the org has none. */
export async function listGitApps(deps: GitClientDeps, signal?: AbortSignal): Promise<GitApp[]> {
	const apps: GitApp[] = []
	const seen = new Set<string>()
	let cursor = ""
	for (let page = 0; page < MAX_PAGES; page++) {
		const params = new URLSearchParams({ "page.limit": String(PAGE_LIMIT) })
		if (cursor) params.set("page.cursor", cursor)
		const url = `${appsPath(deps)}?${params.toString()}`
		const resp = await request(deps, url, { method: "GET" }, signal)
		if (resp.status === 404) return []
		await checkResponse(resp, url)
		const body = await readJson(resp)
		if (!isRecord(body)) throw new Error("The server sent a response kimchi could not read.")
		for (const raw of Array.isArray(body.items) ? body.items : []) {
			const app = toGitApp(raw)
			if (app) apps.push(app)
		}
		const next = typeof body.nextPageCursor === "string" ? body.nextPageCursor : ""
		// A cursor seen before would loop forever; stop with what we have.
		if (!next || seen.has(next)) break
		seen.add(next)
		cursor = next
	}
	return apps.sort(compareApps)
}

function gatewayContext(deps: GitClientDeps): GatewayConnectorContext {
	return {
		apiBaseUrl: resolveEndpoint({ endpoint: deps.endpoint }).replace(/\/+$/, ""),
		webAppUrl: deps.webAppUrl.replace(/\/+$/, ""),
		organizationId: deps.orgId,
		// A getter, so each request reads fresh credentials: a sign-in can outlive a token.
		get headers() {
			return gatewayAuthHeaders(deps.credentials())
		},
	}
}

/** Start a browser sign-in. The backend drops the user's older in-flight sign-ins for this app. */
export async function startGitLogin(
	deps: GitClientDeps,
	appId: string,
	signal?: AbortSignal,
): Promise<{ authorizeUri: string }> {
	try {
		const { authorizeUri } = await startGatewayOAuthLogin(gatewayContext(deps), appId, {
			signal,
			fetchImpl: deps.fetch,
		})
		return { authorizeUri }
	} catch (err) {
		if (err instanceof GatewayConnectorError && err.status === 404) throw new Error(APP_NOT_FOUND_MESSAGE)
		// Status 200 means the reply had no usable link; its text is for developers, not the wizard.
		if (err instanceof GatewayConnectorError && err.status === 200) throw new Error(BAD_LINK_MESSAGE)
		throw err
	}
}

/** Poll the app until the user's sign-in completes, the time runs out, or the signal aborts. */
export async function waitForGitConnected(
	deps: GitClientDeps,
	appId: string,
	opts: GitWaitOptions,
): Promise<GitWaitResult> {
	const result = await waitForGatewayOAuth(gatewayContext(deps), appId, {
		signal: opts.signal,
		fetchImpl: deps.fetch,
		timeoutMs: opts.timeoutMs,
		pollIntervalMs: opts.pollIntervalMs,
	})
	if (result.ok) return "connected"
	if (result.error === "cancelled" || opts.signal.aborted) return "cancelled"
	return "timeout"
}

export interface GitClient {
	listApps(signal?: AbortSignal): Promise<GitApp[]>
	startLogin(appId: string, signal?: AbortSignal): Promise<{ authorizeUri: string }>
	waitForConnected(appId: string, opts: GitWaitOptions): Promise<GitWaitResult>
}

export function createGitClient(deps: GitClientDeps): GitClient {
	return {
		listApps: (signal) => listGitApps(deps, signal),
		startLogin: (appId, signal) => startGitLogin(deps, appId, signal),
		waitForConnected: (appId, opts) => waitForGitConnected(deps, appId, opts),
	}
}
