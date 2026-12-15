/**
 * Kimchi SSO login for the kimchi-dev provider: OAuth 2.0 Authorization Code
 * with PKCE (S256) against the per-region Kimchi Auth0 tenant, adapted to
 * the harness's extension OAuth shape (`ExtensionOAuthConfig` from
 * pi-coding-agent, backed by `OAuthLoginCallbacks` from pi-ai).
 *
 * Reuses:
 *  - `startCallbackServer` from `./callback-server.ts` for the loopback server
 *    (shared with the legacy `castai_v1_` key handoff; this module passes
 *    `mode: "code"` so the success branch returns the OAuth code, not a token).
 *  - PKCE (RFC 7636): 32 random bytes base64url, S256 challenge. The helpers
 *    live here because pi-ai does not export them (its package exports map
 *    blocks deep imports), and it ships no reusable OAuth client either — so
 *    the flow itself is implemented here.
 *
 * Long-running sessions renew non-interactively: real expiry plus refresh
 * tokens with rotation handling (see the Refresh lifecycle section of
 * .kimchi/plans/oauth-auth-method.md).
 */

import { createHash, randomBytes } from "node:crypto"
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai/oauth"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { generateOAuthState, KIMCHI_SSO_CALLBACK_PORT, startCallbackServer } from "./callback-server.js"

export { generateOAuthState }

/**
 * Cancel vocabulary across the SSO/OAuth pipeline: thrown when the user aborts
 * (Esc/Ctrl-C via the AbortSignal, or declining the organization prompt).
 * Classifiers compare against THIS constant — never substring-match.
 */
export const LOGIN_CANCELLED_MESSAGE = "Login cancelled"

import {
	clearPendingOAuthRegion,
	isTrustedKimchiTokenUrl,
	type KimchiOAuthConfig,
	resolveOAuthLoginConfig,
} from "../oauth-config.js"
import type { RegionId } from "../regions.js"

type ProviderConfigInput = Parameters<ExtensionAPI["registerProvider"]>[1]
type ExtensionOAuthConfig = NonNullable<ProviderConfigInput["oauth"]>

const TOKEN_REQUEST_TIMEOUT_MS = 15_000
/** Subtract from the IdP-reported lifetime so real clock skew never leaves a
 * request starting with a token at the edge of expiry. Upstream refreshes five
 * minutes early; this margin covers the gap between wall clock and IdP clock. */
const EXPIRY_MARGIN_MS = 60_000
/** Scope: offline_access yields the refresh token the harness needs. */
export const OAUTH_SCOPE = "openid profile email offline_access"

const SUCCESS_MESSAGE = "Signed in with Kimchi. You can close this window and return to Kimchi."

// ---------------------------------------------------------------------------
// PKCE (RFC 7636) — 32 random bytes base64url; S256 challenge.
// ---------------------------------------------------------------------------

export function generateCodeVerifier(): string {
	return randomBytes(32).toString("base64url")
}

export function generateCodeChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url")
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Token-endpoint failure carrying the RFC 6749 `error` code when the server
 * returned one (e.g. "invalid_grant", "access_denied"), so refresh callers can
 * distinguish a dead credential from a transient failure without substring
 * matching (review-lessons: classify by code, not by message).
 */
export class OAuthTokenError extends Error {
	readonly code?: string
	readonly status?: number

	constructor(message: string, options: { code?: string; status?: number } = {}) {
		super(message)
		this.name = "OAuthTokenError"
		this.code = options.code
		this.status = options.status
	}
}

/** True when the error means the refresh token is dead and the user must sign in again. */
export function isInvalidGrantError(error: unknown): boolean {
	return error instanceof OAuthTokenError && error.code === "invalid_grant"
}

// ---------------------------------------------------------------------------
// Authorize URL + manual input parsing
// ---------------------------------------------------------------------------

/**
 * Build the authorization-code URL. `redirectUri` must be the loopback
 * callback this login is listening on.
 */
export function buildAuthorizeUrl(
	config: KimchiOAuthConfig,
	params: { codeChallenge: string; state: string; redirectUri: string },
): string {
	const url = new URL(config.authorizeUrl)
	const search = new URLSearchParams({
		response_type: "code",
		client_id: config.clientId,
		redirect_uri: params.redirectUri,
		scope: OAUTH_SCOPE,
		state: params.state,
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
	})
	if (config.audience) search.set("audience", config.audience)
	url.search = search.toString()
	return url.toString()
}

/**
 * Parse a paste-back of the final redirect URL (SSH/headless path): it must
 * point at this login's loopback listener and carry the expected state.
 */
export function authorizationCodeFromManualInput(
	input: string,
	expectedState: string,
	expectedRedirectUri: string,
): { code: string } {
	let url: URL
	try {
		url = new URL(input.trim())
	} catch {
		throw new Error("Paste the full callback URL shown in your browser's address bar after sign-in")
	}
	const expected = new URL(expectedRedirectUri)
	if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
		throw new Error(`The pasted URL must start with ${expectedRedirectUri}`)
	}

	const errorParam = url.searchParams.get("error")
	if (errorParam) {
		const desc = url.searchParams.get("error_description") ?? ""
		throw new OAuthTokenError(`Kimchi sign-in failed: ${errorParam}${desc ? ` — ${desc}` : ""}`, {
			code: errorParam,
		})
	}

	const state = url.searchParams.get("state")
	if (state !== expectedState) {
		throw new Error("The pasted URL does not belong to this sign-in attempt (state mismatch)")
	}
	const code = url.searchParams.get("code")
	if (!code) {
		throw new Error("The pasted URL contains no authorization code")
	}
	return { code }
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

interface TokenResponseBody {
	access_token?: string
	id_token?: string
	refresh_token?: string
	expires_in?: number
	token_type?: string
	scope?: string
}

/** Fixed OAuth/OIDC codes are safe to expose and preserve exact, typed
 * classification. Free-form provider codes/descriptions are never reflected:
 * they can echo request or response credentials. */
const SAFE_TOKEN_ERROR_CODES = new Set([
	"invalid_request",
	"invalid_client",
	"invalid_grant",
	"unauthorized_client",
	"unsupported_grant_type",
	"invalid_scope",
	"access_denied",
	"server_error",
	"temporarily_unavailable",
])

function safeTokenErrorCode(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const normalized = value.trim().toLowerCase()
	return SAFE_TOKEN_ERROR_CODES.has(normalized) ? normalized : undefined
}

/** Keep a useful endpoint label without persisting URL credentials or query */
function safeTokenEndpointLabel(tokenUrl: string): string {
	try {
		const url = new URL(tokenUrl)
		return `${url.origin}${url.pathname}`
	} catch {
		return "configured endpoint"
	}
}

async function postTokenRequest(
	tokenUrl: string,
	params: Record<string, string>,
	signal: AbortSignal,
): Promise<TokenResponseBody> {
	let response: Response
	try {
		response = await fetch(tokenUrl, {
			method: "POST",
			headers: {
				accept: "application/json",
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams(params).toString(),
			signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)]),
		})
	} catch (err) {
		if (signal.aborted) throw new Error(LOGIN_CANCELLED_MESSAGE)
		const endpoint = safeTokenEndpointLabel(tokenUrl)
		if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
			throw new OAuthTokenError(`Token request to ${endpoint} timed out after ${TOKEN_REQUEST_TIMEOUT_MS / 1000}s`)
		}
		throw new OAuthTokenError(`Token request to ${endpoint} failed`)
	}

	// Parse from text so native JSON parser messages (which can include a body
	// excerpt) never escape into login, ACP, logs, or telemetry.
	const body = await response.text().catch(() => "")
	let parsed: unknown
	try {
		parsed = JSON.parse(body)
	} catch {
		parsed = undefined
	}
	const parsedObject =
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined

	// Some providers and proxies return an OAuth error envelope with HTTP 200.
	// Classify it as an error regardless of status, but expose only known codes.
	if (!response.ok || parsedObject?.error !== undefined) {
		const code = safeTokenErrorCode(parsedObject?.error)
		throw new OAuthTokenError(`Token request failed (${response.status})${code ? `: ${code}` : ""}`, {
			code,
			status: response.status,
		})
	}

	if (!parsedObject) {
		throw new OAuthTokenError(`Token endpoint returned an invalid response (${response.status})`, {
			status: response.status,
		})
	}
	return parsedObject as TokenResponseBody
}

function requireTokenField(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`OAuth token response has invalid ${field}`)
	}
	return value
}

/** Fields the refresh path needs later, stored alongside the credential. */
interface KimchiCredentialExtras {
	region: string
	tokenUrl: string
	clientId: string
	audience?: string
	useIdToken: boolean
	/** Raw tokens, regardless of which one `access` currently carries. */
	idToken?: string
	accessToken?: string
	/** Selected organization (SSO credentials are org-scoped). */
	orgId?: string
	orgName?: string
}

type TokenFlowConfig = Omit<KimchiOAuthConfig, "authorizeUrl" | "organizationsUrl">

// ---------------------------------------------------------------------------
// Shared bearer-expiry rule (schedule from the token actually sent)
// ---------------------------------------------------------------------------

/** The persisted-credential fields the shared expiry rule needs: the bearer
 * actually sent to the gateway (`access`), the stored response-derived
 * schedule (`expires`, already margin-adjusted), and the bearer-selection
 * flag. No token validation happens here — only a numeric `exp` is read. */
export type KimchiCredentialExpiryInput = Pick<OAuthCredentials, "access" | "expires"> &
	Partial<Pick<KimchiCredentialExtras, "useIdToken">>

/** Numeric JWT `exp` converted to milliseconds; undefined for malformed/opaque,
 * missing, non-numeric, or non-finite metadata. No token validation — this is
 * for scheduling only, never for trusting the token. */
function numericBearerExpiryMs(bearer: string): number | undefined {
	const segments = bearer.split(".")
	if (segments.length !== 3 || segments[0] === "" || segments[1] === "") return undefined
	let payload: unknown
	try {
		payload = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"))
	} catch {
		return undefined
	}
	if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined
	const exp = (payload as { exp?: unknown }).exp
	if (typeof exp !== "number" || !Number.isFinite(exp)) return undefined
	return exp * 1000
}

/** Before the safety margin: min(response lifetime, selected ID-token exp).
 * Raw-access-token mode always uses the response lifetime; opaque tokens and
 * unusable expiry metadata fall back to the response lifetime. */
function effectiveBearerExpiryMs(input: { responseExpiryMs: number; bearer: string; useIdToken: boolean }): number {
	if (!input.useIdToken) return input.responseExpiryMs
	const bearerExpiryMs = numericBearerExpiryMs(input.bearer)
	if (bearerExpiryMs === undefined) return input.responseExpiryMs
	return Math.min(input.responseExpiryMs, bearerExpiryMs)
}

/** Stored expires already includes the response lifetime and margin, so narrow
 * it only when a usable selected ID-token JWT exp is earlier. Never extends a
 * stored expiry — the response-derived schedule stays the upper bound. The
 * persisted `access` is authoritative because it is the credential sent to
 * the gateway (raw-access-token mode therefore returns `credential.expires`). */
export function effectiveStoredOAuthExpiryMs(credential: KimchiCredentialExpiryInput): number {
	if (credential.useIdToken !== true) return credential.expires
	const bearerExpiryMs = numericBearerExpiryMs(credential.access)
	if (bearerExpiryMs === undefined) return credential.expires
	return Math.min(credential.expires, bearerExpiryMs - EXPIRY_MARGIN_MS)
}

function credentialFromTokenResponse(
	token: TokenResponseBody,
	config: TokenFlowConfig,
	previous?: OAuthCredentials & Partial<KimchiCredentialExtras>,
): OAuthCredentials {
	const accessToken = requireTokenField(token.access_token, "access_token")
	const idToken = typeof token.id_token === "string" && token.id_token.trim() ? token.id_token : undefined

	// Rotation: a rotated refresh token replaces the stored one; when the server
	// omits it, the existing token remains valid (previous login / refresh).
	const refresh =
		typeof token.refresh_token === "string" && token.refresh_token.trim() ? token.refresh_token : previous?.refresh
	if (!refresh) {
		throw new Error(
			"Kimchi sign-in did not return a refresh token — the Auth0 application must allow the 'offline_access' scope",
		)
	}
	if (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
		throw new Error("OAuth token response has invalid expires_in")
	}

	const extras: KimchiCredentialExtras = {
		region: config.region,
		tokenUrl: config.tokenUrl,
		clientId: config.clientId,
		useIdToken: config.useIdToken,
		idToken,
		accessToken,
	}
	if (config.audience) extras.audience = config.audience
	// The organization selection survives token refreshes (the org does not
	// change when the access token does).
	if (previous?.orgId) {
		extras.orgId = previous.orgId
		extras.orgName = previous.orgName
	}

	// `access` is what requests send; which token carries it is decided by the
	// useIdToken config (default: ID token as the gateway bearer) pending the V-1 gateway probe.
	const bearer = config.useIdToken ? idToken : accessToken
	if (!bearer) {
		throw new Error("Kimchi sign-in did not return an ID token (KIMCHI_OAUTH_USE_ID_TOKEN=0 to use the access token)")
	}

	const nowMs = Date.now()
	const responseExpiryMs = nowMs + token.expires_in * 1000
	return {
		type: "oauth",
		access: bearer,
		refresh,
		expires:
			effectiveBearerExpiryMs({
				responseExpiryMs,
				bearer,
				useIdToken: config.useIdToken,
			}) - EXPIRY_MARGIN_MS,
		...extras,
	}
}

// ---------------------------------------------------------------------------
// Organization selection
// ---------------------------------------------------------------------------

export interface KimchiOrganization {
	id: string
	name: string
}

interface OrganizationsResponse {
	organizations?: Array<{ id?: string; name?: string }>
}

/**
 * Resolve an organization's display name from the detail endpoint
 * (`GET <organizationsUrl>/<id>`). Returns undefined on any failure — the
 * caller falls back to the id so the picker never renders an empty label.
 */
async function fetchOrganizationName(
	organizationsUrl: string,
	organizationId: string,
	bearer: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const url = `${organizationsUrl.replace(/\/+$/, "")}/${encodeURIComponent(organizationId)}`
	let response: Response
	try {
		response = await fetch(url, {
			headers: { accept: "application/json", authorization: `Bearer ${bearer}` },
			signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)]),
		})
	} catch {
		if (signal.aborted) throw new Error(LOGIN_CANCELLED_MESSAGE)
		return undefined
	}
	if (!response.ok) return undefined
	const body = (await response.json().catch(() => null)) as { name?: unknown; organization?: { name?: unknown } } | null
	const name = typeof body?.name === "string" ? body.name : body?.organization?.name
	return typeof name === "string" && name.trim().length > 0 ? name.trim() : undefined
}

/** Display label for organizations the API leaves nameless (the personal
 * org ships with an empty name on both the listing and detail endpoints —
 * the console renders the same label client-side). */
const UNNAMED_ORGANIZATION_LABEL = "My organization"

/**
 * List the user's organizations from the Kimchi users API
 * (`GET <organizationsUrl>` — the Kimchi users API organization listing).
 * Entries without a name (the listing ships a blank name for some
 * organizations, e.g. a personal one) are resolved through the organization
 * detail endpoint. When no name can be loaded at all, the entry is labeled
 * "My organization" (suffixed with an id prefix when several are nameless)
 * so the picker never renders an empty label.
 */
export async function listUserOrganizations(
	organizationsUrl: string,
	bearer: string,
	signal: AbortSignal,
): Promise<KimchiOrganization[]> {
	let response: Response
	try {
		response = await fetch(organizationsUrl, {
			headers: { accept: "application/json", authorization: `Bearer ${bearer}` },
			signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)]),
		})
	} catch (err) {
		if (signal.aborted) throw new Error(LOGIN_CANCELLED_MESSAGE)
		const detail = err instanceof Error ? err.message : String(err)
		throw new Error(`Fetching organizations failed: ${detail}`)
	}
	if (!response.ok) {
		throw new Error(`Fetching organizations failed (HTTP ${response.status})`)
	}
	const body = (await response.json().catch(() => null)) as OrganizationsResponse | null
	const organizations = (body?.organizations ?? [])
		.filter((org) => typeof org?.id === "string" && org.id.trim().length > 0)
		.map((org) => ({
			id: org.id as string,
			name: typeof org.name === "string" && org.name.trim().length > 0 ? org.name.trim() : undefined,
		}))
	const resolved = await Promise.all(
		organizations.map(async (org) => ({
			id: org.id,
			name: org.name ?? (await fetchOrganizationName(organizationsUrl, org.id, bearer, signal)),
		})),
	)
	const unnamedCount = resolved.filter((org) => !org.name).length
	return resolved.map((org) => ({
		id: org.id,
		name:
			org.name ??
			(unnamedCount === 1 ? UNNAMED_ORGANIZATION_LABEL : `${UNNAMED_ORGANIZATION_LABEL} (${org.id.slice(0, 8)})`),
	}))
}

/** Sentinel option id for the paginator entry (cannot collide with real
 * Kimchi org ids, which are UUIDs). */
const MORE_ORGANIZATIONS_ID = "__kimchi_more_organizations__"
/** The upstream auth selector renders every option without scrolling, so the
 * org list is paged — 10 organizations per selector page. */
const ORGANIZATION_PAGE_SIZE = 10

/**
 * Pick the organization for a fresh SSO credential: a single
 * organization is auto-selected; multiple prompt via `onSelect` (Esc cancels
 * the whole login); none is an error. Long lists are paged (10 at a time plus
 * a "More organizations…" entry) because the login dialog's selector does not
 * scroll.
 */
export async function selectOrganization(
	organizations: KimchiOrganization[],
	callbacks: OAuthLoginCallbacks,
): Promise<KimchiOrganization> {
	if (organizations.length === 0) {
		throw new Error("This Kimchi account has no organizations")
	}
	if (organizations.length === 1) {
		return organizations[0]
	}
	if (!callbacks.onSelect) {
		throw new Error("This account has multiple organizations; the login surface must offer a selection")
	}
	for (let offset = 0; offset < organizations.length; offset += ORGANIZATION_PAGE_SIZE) {
		const page = organizations.slice(offset, offset + ORGANIZATION_PAGE_SIZE)
		const remaining = organizations.length - (offset + page.length)
		const options = page.map((org) => ({ id: org.id, label: org.name }))
		if (remaining > 0) {
			options.push({ id: MORE_ORGANIZATIONS_ID, label: `More organizations… (${remaining} more)` })
		}
		const selectedId = await callbacks.onSelect({
			message:
				offset === 0
					? "Select organization:"
					: `Select organization (${offset + 1}–${offset + page.length} of ${organizations.length}):`,
			options,
		})
		if (selectedId === undefined) {
			throw new Error(LOGIN_CANCELLED_MESSAGE)
		}
		if (selectedId === MORE_ORGANIZATIONS_ID) continue
		const selected = organizations.find((org) => org.id === selectedId)
		if (!selected) {
			throw new Error(`Selected organization ${selectedId} is not available to this account`)
		}
		return selected
	}
	// Unreachable: the loop returns on selection or throws on cancel.
	throw new Error("This Kimchi account has no organizations")
}

// ---------------------------------------------------------------------------
// Public login / refresh / api-key surface
// ---------------------------------------------------------------------------

/**
 * Run the browser-based Kimchi SSO login. Resolves with an OAuth credential
 * the extension adapter stores under `kimchi-dev` in auth.json.
 *
 * `options.callbackPort` is a test seam: omitted (production) it binds the
 * registered fixed port (8765); `0` binds an ephemeral port like the legacy
 * key-handoff flow (the test suite cannot assume 8765 is free — another
 * Kimchi session may legitimately hold it mid-login on a developer's
 * machine). The redirect URI is read from the bound server either way, so
 * nothing else changes between the two modes.
 */
export async function loginWithKimchiOauth(
	config: KimchiOAuthConfig,
	callbacks: OAuthLoginCallbacks,
	options: { callbackPort?: number } = {},
): Promise<OAuthCredentials> {
	const signal = callbacks.signal ?? new AbortController().signal
	const verifier = generateCodeVerifier()
	const state = generateOAuthState()
	const codeChallenge = generateCodeChallenge(verifier)

	const fixedPort = options.callbackPort ?? KIMCHI_SSO_CALLBACK_PORT
	const callbackServer = await startCallbackServer(state, {
		mode: "code",
		successMessage: SUCCESS_MESSAGE,
		// 0 = ephemeral (test seam); any other value = fixed port.
		port: { kind: fixedPort === 0 ? "ephemeral" : "fixed", value: fixedPort },
	})
	const authorizeUrl = buildAuthorizeUrl(config, {
		codeChallenge,
		state,
		redirectUri: callbackServer.url,
	})

	callbacks.onAuth({
		url: authorizeUrl,
		instructions:
			"Complete sign-in in your browser. On a remote/SSH session where the callback cannot reach this login server, paste the final redirect URL instead.",
	})

	const manualCode = callbacks
		.onManualCodeInput?.()
		.then((input) => authorizationCodeFromManualInput(input, state, callbackServer.url))

	try {
		const candidates: Array<Promise<{ code: string }>> = [
			callbackServer.result.then((result) => {
				if (result.errorCode) {
					// RFC 6749 error from the IdP — preserve the code so callers can
					// surface "access_denied" vs "interaction_required" vs a transient
					// response_error distinctly.
					throw new OAuthTokenError(
						`Kimchi sign-in failed: ${result.errorCode}${result.error && result.error !== result.errorCode ? ` — ${result.error}` : ""}`,
						{ code: result.errorCode },
					)
				}
				if (result.error) throw new Error(result.error)
				if (!result.code) throw new Error("Callback server returned no code")
				return { code: result.code }
			}),
		]
		if (manualCode) candidates.push(manualCode)
		const { code } = await Promise.race(candidates)

		callbacks.onProgress?.("Exchanging authorization code for tokens…")
		const credential = await exchangeAuthorizationCode(config, code, verifier, callbackServer.url, signal)

		// SSO credentials are organization-scoped: list the user's organizations
		// and select one BEFORE the credential is saved, so the
		// stored credential always carries an org id.
		callbacks.onProgress?.("Fetching your organizations…")
		const organizations = await listUserOrganizations(config.organizationsUrl, credential.access, signal)
		const organization = await selectOrganization(organizations, callbacks)
		return { ...credential, orgId: organization.id, orgName: organization.name }
	} catch (error) {
		if (signal.aborted) throw new Error(LOGIN_CANCELLED_MESSAGE)
		throw error
	} finally {
		callbackServer.close()
		// race() leaves the losing candidate pending; swallow its rejection so a
		// late manual-prompt failure never crashes the process.
		manualCode?.catch(() => {})
	}
}

/**
 * Exchange an authorization code for tokens (grant_type=authorization_code).
 * Stepwise seam for surfaces that split the login across calls (the ACP SSO
 * ext-method flow exchanges after `sso_await` delivers the callback code);
 * `loginWithCastAiOauth` composes the same pieces inline for the TUI.
 */
export async function exchangeAuthorizationCode(
	config: KimchiOAuthConfig,
	code: string,
	codeVerifier: string,
	redirectUri: string,
	signal: AbortSignal,
): Promise<OAuthCredentials> {
	const token = await postTokenRequest(
		config.tokenUrl,
		{
			grant_type: "authorization_code",
			client_id: config.clientId,
			code,
			code_verifier: codeVerifier,
			redirect_uri: redirectUri,
			...(config.audience ? { audience: config.audience } : {}),
		},
		signal,
	)
	return credentialFromTokenResponse(token, config)
}

/** Config needed to renew a stored credential — carried inside the credential itself. */
function configFromCredential(credential: OAuthCredentials): TokenFlowConfig {
	const extras = credential as OAuthCredentials & Partial<KimchiCredentialExtras>
	if (!extras.tokenUrl || !extras.clientId) {
		throw new Error("Stored Kimchi credential is incomplete — sign in again")
	}
	return {
		region: extras.region as KimchiOAuthConfig["region"],
		tokenUrl: extras.tokenUrl,
		clientId: extras.clientId,
		audience: extras.audience,
		useIdToken: extras.useIdToken ?? true,
	}
}

type KimchiOAuthRefreshFailureCategory = "invalid_grant" | "http_5xx" | "http_error" | "timeout" | "network" | "local"

function refreshFailureCategory(error: unknown, signal: AbortSignal): KimchiOAuthRefreshFailureCategory {
	if (signal.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError") return "timeout"
	if (!(error instanceof OAuthTokenError)) return "local"
	if (error.code === "invalid_grant") return "invalid_grant"
	if (error.status !== undefined && error.status >= 500) return "http_5xx"
	if (error.status !== undefined) return "http_error"
	if (error.message.includes("timed out after")) return "timeout"
	return "network"
}

/**
 * Whether the success-path OAuth refresh diagnostics may be written to console.
 * Off by default: this refresh runs on the CLI startup path (model discovery
 * renews an expired credential), where stdout is the user's terminal or a
 * caller's pipe — not a log sink — so the structured lines would surface as
 * raw output above the TUI.
 *
 * Only the literal `"1"` opts in, matching the other boolean `KIMCHI_DEBUG_*`
 * switches (`KIMCHI_DEBUG_PROMPTS`, `KIMCHI_DEBUG_TOOL_SURFACE`); a value such
 * as `KIMCHI_DEBUG_AUTH=true` leaves the signals off.
 *
 * Failures stay unconditional (stderr, secret-free categories): they report an
 * exceptional authentication failure rather than routine debug output, and they
 * are the diagnostics contract for `_kimchi.dev/auth_status` classification, so
 * they must survive a default-configured run.
 */
function authDiagnosticsEnabled(): boolean {
	return process.env.KIMCHI_DEBUG_AUTH === "1"
}

/**
 * Renew a stored credential with its refresh token (grant_type=refresh_token).
 * Rotation: a new refresh_token in the response replaces the stored one; when
 * absent the current one stays. `invalid_grant` means the credential is dead —
 * the returned error is an OAuthTokenError with code "invalid_grant"; callers
 * surface a re-login prompt (see isInvalidGrantError).
 *
 * Side-effect-free besides the HTTP call: upstream runs this under the
 * credential-store lock and persists the returned credential itself.
 * Success-path console diagnostics are opt-in via `KIMCHI_DEBUG_AUTH=1`.
 */
export async function refreshKimchiOauth(credential: OAuthCredentials, signal: AbortSignal): Promise<OAuthCredentials> {
	const diagnostics = authDiagnosticsEnabled()
	if (diagnostics) console.info({ event: "kimchi.oauth.refresh", outcome: "started" })
	try {
		const config = configFromCredential(credential)
		const previous = credential as OAuthCredentials & Partial<KimchiCredentialExtras>

		const token = await postTokenRequest(
			config.tokenUrl,
			{
				grant_type: "refresh_token",
				client_id: config.clientId,
				refresh_token: requireTokenField(credential.refresh, "refresh_token"),
				...(config.audience ? { audience: config.audience } : {}),
			},
			signal,
		)
		const refreshed = credentialFromTokenResponse(token, config, previous)
		if (diagnostics) console.info({ event: "kimchi.oauth.refresh", outcome: "succeeded" })
		return refreshed
	} catch (error) {
		// Fixed categories only: errors may contain endpoint URLs or issuer-provided text.
		console.error({ event: "kimchi.oauth.refresh", outcome: "failed", category: refreshFailureCategory(error, signal) })
		throw error
	}
}

/** The bearer string requests send — what `credentialFromTokenResponse` selected. */
export function kimchiOauthApiKey(credential: OAuthCredentials): string {
	return credential.access
}

// ---------------------------------------------------------------------------
// Revocation (logout)
// ---------------------------------------------------------------------------

/** Fixed, secret-free rejection for a saved token endpoint that is not a
 * trusted revocation origin (see `isTrustedKimchiTokenUrl`): the message
 * never interpolates the URL, and no network request is made. */
const UNTRUSTED_REVOCATION_ENDPOINT_MESSAGE =
	"The saved Kimchi sign-in endpoint is not trusted for refresh-token revocation — sign in again"

/**
 * Revoke a stored Kimchi refresh token at the Auth0 `/oauth/revoke` endpoint.
 *
 * Native public-client semantics (tokenEndpointAuthMethod=none): the request
 * carries exactly `client_id` and `token`, never a client secret, and Auth0
 * answers an empty 200 on success — the response body is never read or parsed
 * (which is why this does not reuse the JSON-only `postTokenRequest`).
 *
 * - A missing/whitespace-only refresh token is a no-op: API-key-only logout
 *   must not call the provider.
 * - The endpoint derives from the credential's own saved token URL via
 *   `new URL("/oauth/revoke", config.tokenUrl)`, preserving the trusted
 *   regional/self-hosted boundary; there is no separate revoke-URL setting and
 *   tokens are never sent to a fabricated fallback URL.
 * - Before the fetch, the saved token URL must pass `isTrustedKimchiTokenUrl`
 *   (regional HTTPS origins or the explicitly configured development
 *   override): an untrusted endpoint is rejected with a fixed message and
 *   zero network traffic.
 * - The request sets `redirect: "error"`, so a 307/308 revocation response
 *   can never forward the token body to a second origin; the redirect
 *   rejection maps to the fixed sanitized transport error below.
 * - 15-second timeout, composable with an optional caller signal.
 * - Errors are fixed-category and sanitized: no credential, request body,
 *   response body, or raw transport message ever enters a thrown message.
 */
export async function revokeKimchiRefreshToken(credential: OAuthCredentials, signal?: AbortSignal): Promise<void> {
	const refresh = credential.refresh
	if (typeof refresh !== "string" || refresh.trim().length === 0) return

	// Throws the existing re-login guidance error when extras are incomplete —
	// never falls back to a guessed endpoint.
	const config = configFromCredential(credential)
	// Egress control: a saved tokenUrl alone is not a trust anchor. Reject
	// before any fetch so tampered/lookalike/insecure endpoints receive zero
	// bytes — including the token itself.
	if (!isTrustedKimchiTokenUrl(config.tokenUrl)) {
		throw new OAuthTokenError(UNTRUSTED_REVOCATION_ENDPOINT_MESSAGE)
	}
	const revokeUrl = new URL("/oauth/revoke", config.tokenUrl)

	const timeout = AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout

	let response: Response
	try {
		response = await fetch(revokeUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: config.clientId, token: refresh }).toString(),
			// Revocation only: a 307/308 must fail the request instead of
			// forwarding the token body to a second origin.
			redirect: "error",
			signal: requestSignal,
		})
	} catch (error) {
		if (signal?.aborted) {
			throw new OAuthTokenError("Kimchi logout was aborted before the refresh token could be revoked")
		}
		if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
			throw new OAuthTokenError(`Revoking the Kimchi refresh token timed out after ${TOKEN_REQUEST_TIMEOUT_MS / 1000}s`)
		}
		throw new OAuthTokenError("Revoking the Kimchi refresh token failed")
	}

	if (!response.ok) {
		// Only the numeric status is surfaced — the body is deliberately never
		// read, so no provider response text can leak into the message.
		throw new OAuthTokenError(`Revoking the Kimchi refresh token failed (HTTP ${response.status})`, {
			status: response.status,
		})
	}
}

// ---------------------------------------------------------------------------
// Extension wiring (provider registration)
// ---------------------------------------------------------------------------

export interface KimchiSsoOAuthHooks {
	/**
	 * Called once per refresh attempt that fails with `invalid_grant` — the
	 * refresh token is dead and the user must sign in again. Wire to staleness
	 * marking + a re-login surface. Optional; the OAuthTokenError is rethrown
	 * either way so upstream wraps it as ModelsError("oauth", …).
	 */
	onInvalidGrant?: (credential: OAuthCredentials, error: OAuthTokenError) => void
	/** Reuse only the exact canonical replacement persisted for this prompt. */
	shouldReuseCredential?: (credential: OAuthCredentials) => boolean
}

/**
 * Build the provider-level OAuth config (ExtensionOAuthConfig) for the SSO
 * login. `storedRegion` resolves the configured region when the selector did
 * not hand over a pending one (headless surfaces, or a login triggered
 * outside the selector).
 */
export function kimchiSsoExtensionOAuth(
	storedRegion: () => RegionId | undefined,
	hooks: KimchiSsoOAuthHooks = {},
): ExtensionOAuthConfig {
	return {
		name: "Kimchi SSO",
		login: (callbacks) => {
			// Region comes from the selector (pending) or, absent one, config.
			const config = resolveOAuthLoginConfig(storedRegion())
			clearPendingOAuthRegion()
			if (!config) {
				return Promise.reject(
					new Error("Kimchi SSO login is not available for the current region (self-hosted has no SSO tenant)"),
				)
			}
			return loginWithKimchiOauth(config, callbacks)
		},
		refreshToken: async (credentials, signal) => {
			if (hooks.shouldReuseCredential?.(credentials)) return credentials
			try {
				return await refreshKimchiOauth(credentials, signal)
			} catch (error) {
				if (error instanceof OAuthTokenError && error.code === "invalid_grant") {
					hooks.onInvalidGrant?.(credentials, error)
				}
				throw error
			}
		},
		getApiKey: (credentials) => kimchiOauthApiKey(credentials),
	}
}
