import open from "open"
import {
	type GatewayConnectorContext,
	GatewayConnectorError,
	getGatewayOAuthCallerState,
	requestGatewayJson,
} from "./gateway-connections.js"

const DEFAULT_TIMEOUT_MS = 5 * 60_000
const DEFAULT_POLL_INTERVAL_MS = 1_500

export interface GatewayOAuthStart {
	authorizeUri: string
	state: string
}

export interface GatewayOAuthResult {
	ok: boolean
	callerState?: string
	error?: string
}

export interface GatewayOAuthOptions {
	signal?: AbortSignal
	fetchImpl?: typeof globalThis.fetch
	openUrl?: (url: string) => Promise<unknown>
	timeoutMs?: number
	pollIntervalMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason)
			return
		}
		const timer = setTimeout(resolve, ms)
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer)
				reject(signal.reason)
			},
			{ once: true },
		)
	})
}

function validateAuthorizeUri(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new GatewayConnectorError(200, "OAuth start did not return an authorize URI")
	}
	let parsed: URL
	try {
		parsed = new URL(value)
	} catch {
		throw new GatewayConnectorError(200, "OAuth start returned an invalid authorize URI")
	}
	if (parsed.protocol !== "https:") {
		throw new GatewayConnectorError(200, "OAuth start returned a non-HTTPS authorize URI")
	}
	return value
}

export async function startGatewayOAuthLogin(
	ctx: GatewayConnectorContext,
	oauthAppId: string,
	options: Pick<GatewayOAuthOptions, "signal" | "fetchImpl"> = {},
): Promise<GatewayOAuthStart> {
	const body = await requestGatewayJson(
		ctx,
		`/ai-optimizer/v1beta/organizations/${encodeURIComponent(ctx.organizationId)}/oauth-apps/${encodeURIComponent(oauthAppId)}/login:start`,
		{
			method: "POST",
			body: {
				organizationId: ctx.organizationId,
				id: oauthAppId,
				redirectUri: `${ctx.webAppUrl}/oauth/callback`,
			},
			signal: options.signal,
			fetchImpl: options.fetchImpl,
		},
	)
	if (!isRecord(body)) throw new GatewayConnectorError(200, "OAuth start returned an invalid response")
	const authorizeUri = validateAuthorizeUri(body.authorizeUri)
	if (typeof body.state !== "string" || body.state.length === 0) {
		throw new GatewayConnectorError(200, "OAuth start did not return a login state")
	}
	return { authorizeUri, state: body.state }
}

export async function waitForGatewayOAuth(
	ctx: GatewayConnectorContext,
	oauthAppId: string,
	options: Pick<GatewayOAuthOptions, "signal" | "fetchImpl" | "timeoutMs" | "pollIntervalMs"> = {},
): Promise<GatewayOAuthResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
	const deadline = Date.now() + timeoutMs
	let lastState: string | undefined
	let lastError: string | undefined
	while (true) {
		if (options.signal?.aborted) return { ok: false, error: "cancelled" }
		try {
			lastState = await getGatewayOAuthCallerState(ctx, oauthAppId, options)
			lastError = undefined
			if (lastState === "CONNECTION_STATE_CONNECTED") return { ok: true, callerState: lastState }
			if (lastState === "CONNECTION_STATE_ERROR") {
				return { ok: false, callerState: lastState, error: "The provider could not refresh this connection." }
			}
		} catch (error) {
			if (options.signal?.aborted) return { ok: false, error: "cancelled" }
			lastError = error instanceof Error ? error.message : String(error)
		}
		if (Date.now() >= deadline) {
			if (lastState === "CONNECTION_STATE_DISCONNECTED") {
				return { ok: false, callerState: lastState, error: "The connection is still disconnected." }
			}
			return { ok: false, callerState: lastState, error: lastError ?? "Timed out waiting for the browser sign-in." }
		}
		try {
			await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), options.signal)
		} catch {
			return { ok: false, error: "cancelled" }
		}
	}
}

export async function runGatewayOAuth(
	ctx: GatewayConnectorContext,
	oauthAppId: string,
	options: GatewayOAuthOptions = {},
): Promise<GatewayOAuthResult> {
	let start: GatewayOAuthStart
	try {
		start = await startGatewayOAuthLogin(ctx, oauthAppId, options)
	} catch (error) {
		if (options.signal?.aborted) return { ok: false, error: "cancelled" }
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
	const openUrl = options.openUrl ?? (open as (url: string) => Promise<unknown>)
	try {
		await openUrl(start.authorizeUri)
	} catch {
		return { ok: false, error: "Could not open the browser for sign-in." }
	}
	try {
		return await waitForGatewayOAuth(ctx, oauthAppId, options)
	} catch (error) {
		if (options.signal?.aborted) return { ok: false, error: "cancelled" }
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

export async function disconnectGatewayOAuth(
	ctx: GatewayConnectorContext,
	oauthAppId: string,
	options: Pick<GatewayOAuthOptions, "signal" | "fetchImpl"> = {},
): Promise<void> {
	await requestGatewayJson(
		ctx,
		`/ai-optimizer/v1beta/organizations/${encodeURIComponent(ctx.organizationId)}/oauth-apps/${encodeURIComponent(oauthAppId)}/connection`,
		{ method: "DELETE", signal: options.signal, fetchImpl: options.fetchImpl },
	)
}
