import { type BearerCredentials, gatewayAuthHeaders } from "../../auth/gateway-credentials.js"
import { checkResponse, fetchWithTimeout, resolveEndpoint } from "./http.js"
import type { ListSecretsOptions, SecretSummary } from "./types.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"

const LIST_SECRETS_PAGE_LIMIT = 100
const LIST_SECRETS_PAGE_HARD_CAP = 5

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function getJson(
	path: string,
	credentials: BearerCredentials,
	options: ListSecretsOptions,
): Promise<Record<string, unknown>> {
	const endpoint = resolveEndpoint(options)
	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(options.orgId)}/${path}`
	try {
		const resp = await fetchWithTimeout(
			url,
			{ method: "GET", headers: { ...gatewayAuthHeaders(credentials), Accept: "application/json" } },
			options.fetch ?? globalThis.fetch,
			30_000,
			options.signal,
		)
		await checkResponse(resp, url)
		const data: unknown = await resp.json().catch(() => {
			throw new RemoteNetworkError(`Unexpected non-JSON response from ${endpoint}`)
		})
		if (!isRecord(data)) throw new RemoteNetworkError(`Unexpected response shape from ${endpoint}`)
		return data
	} catch (err) {
		if (err instanceof RemoteAuthError || err instanceof RemoteNetworkError) throw err
		throw new RemoteNetworkError(err instanceof Error ? err.message : String(err))
	}
}

/**
 * The credentials a workspace created now would get, as env name → secret id.
 * The API never returns the values.
 */
export async function getSecretMappings(
	credentials: BearerCredentials,
	options: ListSecretsOptions,
): Promise<Record<string, string>> {
	const data = await getJson("workspaces:getSecretMappings", credentials, options)
	// Proto JSON may leave out an empty map.
	const mappings = data.mappings ?? {}
	if (!isRecord(mappings)) {
		throw new RemoteNetworkError(`Unexpected response shape from ${resolveEndpoint(options)}`)
	}
	const entries = Object.entries(mappings).filter(
		(entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
	)
	return Object.fromEntries(entries)
}

/** The names and hosts of the secrets the caller can see, without their values. */
export async function listSecretSummaries(
	credentials: BearerCredentials,
	options: ListSecretsOptions,
): Promise<SecretSummary[]> {
	const results: SecretSummary[] = []
	let cursor = ""
	for (let page = 0; page < LIST_SECRETS_PAGE_HARD_CAP; page++) {
		const params = new URLSearchParams({ "page.limit": String(LIST_SECRETS_PAGE_LIMIT) })
		if (cursor) params.set("page.cursor", cursor)
		const data = await getJson(`secrets?${params.toString()}`, credentials, options)
		for (const item of Array.isArray(data.items) ? data.items : []) {
			if (!isRecord(item) || typeof item.id !== "string" || item.id.length === 0) continue
			results.push({
				id: item.id,
				name: typeof item.name === "string" ? item.name : "",
				hostPattern: typeof item.hostPattern === "string" ? item.hostPattern : "",
			})
		}
		if (typeof data.nextPageCursor !== "string" || data.nextPageCursor.length === 0) break
		cursor = data.nextPageCursor
	}
	return results
}
