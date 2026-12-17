import { type BearerCredentials, gatewayAuthHeaders } from "../../auth/gateway-credentials.js"
import { checkResponse, fetchWithTimeout, resolveEndpoint } from "./http.js"
import { verifyApiKey } from "./keys.js"
import type { AuthenticateOptions, AuthenticateWorkspaceProbeOptions, WorkspaceCredentials } from "./types.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"
import { normalizeWsUri } from "./uri.js"

/**
 * Shared auth skeleton: verify API key → resolve workspace → exchange token
 * → normalized credentials, with uniform error wrapping. `resolveWorkspace`
 * is the only step that differs per entry point (upsert+resume vs read-only
 * GET); verify/exchange/normalize are identical for all of them.
 */
async function authenticateVia(
	workspaceId: string,
	credentials: BearerCredentials,
	options: AuthenticateOptions | undefined,
	resolveWorkspace: (
		orgId: string,
		fetchImpl: typeof globalThis.fetch,
		signal?: AbortSignal,
	) => Promise<{ uri: string }>,
	probeSignal?: AbortSignal,
): Promise<WorkspaceCredentials> {
	const fetchImpl = options?.fetch ?? globalThis.fetch

	try {
		probeSignal?.throwIfAborted()
		const orgId = (await verifyApiKey(credentials, { ...options, fetch: fetchImpl }, probeSignal)).organizationId
		probeSignal?.throwIfAborted()
		const workspace = await resolveWorkspace(orgId, fetchImpl, probeSignal)
		probeSignal?.throwIfAborted()
		const { token, expireTime } = await exchangeWorkspaceToken(
			credentials,
			workspaceId,
			{
				...options,
				fetch: fetchImpl,
			},
			probeSignal,
		)

		const { wsUrl, host } = normalizeWsUri(workspace.uri)

		return {
			connectToken: token,
			expiresAt: expireTime,
			wsUrl,
			host,
		}
	} catch (err) {
		if (err instanceof RemoteAuthError || err instanceof RemoteNetworkError) {
			throw err
		}
		throw new RemoteNetworkError(err instanceof Error ? err.message : String(err))
	}
}

/**
 * Four-step authentication flow:
 * 1. Verify API key → organizationId + userId.
 * 2. Create or update workspace → get WebSocket URI.
 * 3. Resume workspace (wakes a hibernated sandbox pod) → no-op when running.
 * 4. Exchange for workspace token → get JWT for WebSocket auth.
 */
export async function authenticateWorkspace(
	workspaceId: string,
	credentials: BearerCredentials,
	description: string,
	options?: AuthenticateOptions,
): Promise<WorkspaceCredentials> {
	return authenticateVia(workspaceId, credentials, options, async (orgId, fetchImpl) => {
		const workspace = await createOrUpdateWorkspace(orgId, workspaceId, credentials, description, {
			...options,
			fetch: fetchImpl,
		})
		// Wake a hibernated workspace if needed — failures propagate honestly
		// (see resumeWorkspace).
		await resumeWorkspace(orgId, workspaceId, credentials, { ...options, fetch: fetchImpl })
		return workspace
	})
}

// Both replies mean the workspace runs, which is what resume wants.
// "not suspended": KAP checked the live pod. "already running": KAP's stored
// status said suspended, so it called the control plane, which refused with
// 409; KAP sends that as 400. Other rejections (for example sandbox creation
// disabled) must surface.
const RUNNING_REPLIES = ["not suspended", "already running"]

/**
 * Resumes a suspended (hibernated) workspace: POST
 * /ai-optimizer/v1beta/organizations/{org}/workspaces/{id}:resume.
 *
 * Hibernation is a replica-count state (the operator scales the sandbox pod
 * to 0 on inactivity); the workspace upsert only refreshes DB metadata and
 * never touches replicas, so it CANNOT wake a hibernated workspace — only
 * this RPC can (it scales the pod back to 1).
 *
 * Success resolves. So does a 4xx reply that says the workspace already runs:
 * "workspace is not suspended", or "workspace is already running" when KAP's
 * stored status is stale. A 429 or 5xx is never accepted. Every other failure
 * propagates as the typed cloud error.
 */
async function resumeWorkspace(
	orgId: string,
	workspaceId: string,
	credentials: BearerCredentials,
	options?: AuthenticateOptions,
): Promise<void> {
	const endpoint = resolveEndpoint(options)
	const fetchImpl = options?.fetch ?? globalThis.fetch

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}:resume`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "POST",
			headers: {
				...gatewayAuthHeaders(credentials),
				"Content-Type": "application/json",
			},
			body: JSON.stringify({}),
		},
		fetchImpl,
	)

	if (resp.ok) return

	// Clone BEFORE consuming the body: checkResponse re-reads resp.text(),
	// and undici answers a second read with "Body is unusable" — checkResponse
	// would then build the error from an empty body, losing the server's
	// message and the RemoteQuotaError classification for 429s.
	const rest = resp.clone()

	// A 429 is a quota or rate limit, never "the workspace runs", even if its text uses the same words.
	const body = await resp.text().catch(() => "")
	if (resp.status >= 400 && resp.status < 500 && resp.status !== 429 && RUNNING_REPLIES.some((m) => body.includes(m))) {
		return
	}

	await checkResponse(rest, url)
}

/**
 * Read-only probe authentication: verify API key → GET workspace →
 * exchange token. Unlike authenticateWorkspace it has NO side effects —
 * no upsert PUT and no resume POST — so it never mutates workspace
 * metadata and never wakes a hibernated pod. Used by ownership probes
 * (isRemoteSessionConnected) that must not perturb the workspace and
 * must not fail on resume quota errors.
 */
export async function authenticateWorkspaceProbe(
	workspaceId: string,
	credentials: BearerCredentials,
	options?: AuthenticateWorkspaceProbeOptions,
): Promise<WorkspaceCredentials> {
	return authenticateVia(
		workspaceId,
		credentials,
		options,
		(orgId, fetchImpl, signal) =>
			getWorkspace(orgId, workspaceId, credentials, { ...options, fetch: fetchImpl }, signal),
		options?.signal,
	)
}

export async function getWorkspace(
	orgId: string,
	workspaceId: string,
	credentials: BearerCredentials,
	options?: AuthenticateOptions,
	probeSignal?: AbortSignal,
): Promise<{ uri: string }> {
	const endpoint = resolveEndpoint(options)
	const fetchImpl = options?.fetch ?? globalThis.fetch

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "GET",
			headers: {
				...gatewayAuthHeaders(credentials),
			},
		},
		fetchImpl,
		30_000,
		probeSignal,
	)

	await checkResponse(resp, url)

	const data = await resp.json().catch(() => {
		throw new RemoteNetworkError(`Unexpected non-JSON response from ${endpoint}`)
	})

	const uri = data.uri
	if (typeof uri !== "string") {
		throw new RemoteNetworkError(`Missing uri in workspace response from ${endpoint}`)
	}

	return { uri }
}

export async function createOrUpdateWorkspace(
	orgId: string,
	workspaceId: string,
	credentials: BearerCredentials,
	description: string,
	options?: AuthenticateOptions,
): Promise<{ uri: string; description: string }> {
	if (options?.templateName && options.spec) {
		// workspaces_api.proto: "set either template fields or explicit
		// parameters, never both" — enforced client-side so the misuse surfaces
		// at the call site instead of as a cryptic server 400.
		throw new Error("templateName and spec are mutually exclusive on workspace creation")
	}
	// An empty map must be sent too: it means "no credentials", while no map means "all".
	const spec = options?.secretMappings ? { ...options.spec, secretMappings: options.secretMappings } : options?.spec
	const endpoint = resolveEndpoint(options)
	const fetchImpl = options?.fetch ?? globalThis.fetch

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "PUT",
			headers: {
				...gatewayAuthHeaders(credentials),
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				description,
				options: {
					// The Kimchi API key is deliberately NOT sent here (no agentApiKey):
					// the workspace no longer receives it at creation. Only the git
					// token rides `options` when provided.
					...(options?.gitToken ? { gitToken: options.gitToken } : {}),
				},
				// Create-time-only parameters under `spec` — the WorkspaceSpec
				// create API. Never set legacy top-level fields alongside it (the
				// server rejects the conflict); omitted entirely when unset so
				// re-auth PUTs stay byte-identical.
				...(spec ? { spec } : {}),
				// Template reference (create-time-only): the server resolves the
				// name to a snapshot of the template's values at creation. Taken
				// instead of `spec` — on create only `spec.secretMappings` may go with it.
				...(options?.templateName ? { templateName: options.templateName } : {}),
			}),
		},
		fetchImpl,
	)

	await checkResponse(resp, url)

	const data = await resp.json().catch(() => {
		throw new RemoteNetworkError(`Unexpected non-JSON response from ${endpoint}`)
	})

	const uri = data.uri
	if (typeof uri !== "string") {
		throw new RemoteNetworkError(`Missing uri in workspace response from ${endpoint}`)
	}

	return { uri, description: typeof data.description === "string" ? data.description : description }
}

export async function exchangeWorkspaceToken(
	credentials: BearerCredentials,
	workspaceId: string,
	options?: AuthenticateOptions,
	probeSignal?: AbortSignal,
): Promise<{ token: string; expireTime: string }> {
	const endpoint = resolveEndpoint(options)
	const fetchImpl = options?.fetch ?? globalThis.fetch

	const url = `${endpoint}/ai-optimizer/v1beta/workspace-tokens:exchange`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "POST",
			headers: {
				...gatewayAuthHeaders(credentials),
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ workspaceId: workspaceId }),
		},
		fetchImpl,
		30_000,
		probeSignal,
	)

	await checkResponse(resp, url)

	const data = await resp.json().catch(() => {
		throw new RemoteNetworkError(`Unexpected non-JSON response from ${endpoint}`)
	})

	const token = data.token
	const expireTime = data.expireTime
	if (typeof token !== "string") {
		throw new RemoteNetworkError(`Missing token in exchange response from ${endpoint}`)
	}

	return { token, expireTime: typeof expireTime === "string" ? expireTime : "" }
}
