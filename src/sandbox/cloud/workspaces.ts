import { type BearerCredentials, gatewayAuthHeaders } from "../../auth/gateway-credentials.js"
import { HARNESS_CLIENT_TYPE } from "../constants.js"
import { checkResponse, fetchWithTimeout, resolveEndpoint } from "./http.js"
import { verifyApiKey } from "./keys.js"
import { byteQuantityToBytes, cpuQuantityToMillicores } from "./resources.js"
import type { AuthenticateOptions, ListWorkspacesOptions, Workspace, WorkspaceStatus } from "./types.js"
import { RemoteAuthError, RemoteNetworkError } from "./types.js"
import { normalizeWsUri } from "./uri.js"

const LIST_WORKSPACES_PAGE_LIMIT = 200
const LIST_WORKSPACES_PAGE_HARD_CAP = 10

/**
 * The statuses of the console's main workspace list. ARCHIVED is left out: it
 * means deleted, and the console shows it only under "Recently deleted".
 */
export const LIVE_WORKSPACE_STATUSES: readonly string[] = [
	"INITIALIZING",
	"ACTIVE",
	"SUSPENDED",
	"DELETING",
	"UNKNOWN",
	"TERMINATED",
	"FAILED",
]

export async function listWorkspaces(
	credentials: BearerCredentials,
	options?: ListWorkspacesOptions,
): Promise<Workspace[]> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)
	const signal = options?.signal

	try {
		// Callers that already verified the key (e.g. /remote-workspace, which
		// caches both ids for its refresh loop) pass them through to skip the
		// duplicate verifyKey round-trip. The pair is atomic: partial ids are
		// discarded and a fresh verify supplies both from the same key.
		let orgId = options?.orgId
		let userId = options?.userId
		if (!orgId || !userId) {
			const verified = await verifyApiKey(credentials, { ...options, fetch: fetchImpl })
			orgId = verified.organizationId
			userId = verified.userId
		}
		if (!userId) {
			// creatorId is the only line of defense against listing teammates'
			// workspaces — fail rather than silently degrade to an unfiltered list.
			throw new RemoteNetworkError(
				`Missing userId in verify response from ${endpoint} — cannot creator-filter the listing`,
			)
		}

		const results: Workspace[] = []
		let cursor = ""

		for (let page = 0; page < LIST_WORKSPACES_PAGE_HARD_CAP; page++) {
			const params = new URLSearchParams()
			params.set("page.limit", String(LIST_WORKSPACES_PAGE_LIMIT))
			params.set("clientType", HARNESS_CLIENT_TYPE)
			// Own workspaces only: filter server-side by the key owner's id.
			params.set("creatorId", userId)
			for (const status of options?.statuses ?? []) params.append("statuses", status)
			if (cursor) params.set("page.cursor", cursor)

			const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces?${params.toString()}`
			const resp = await fetchWithTimeout(
				url,
				{
					method: "GET",
					headers: {
						...gatewayAuthHeaders(credentials),
						Accept: "application/json",
					},
				},
				fetchImpl,
				30_000,
				signal,
			)

			await checkResponse(resp, url)

			const bodyText = await resp.text()
			let data: unknown
			try {
				data = JSON.parse(bodyText)
			} catch {
				console.error(`listWorkspaces: non-JSON response from ${url}: ${bodyText.slice(0, 500)}`)
				throw new RemoteNetworkError(`Unexpected non-JSON response from ${endpoint}`)
			}

			if (typeof data !== "object" || data === null) {
				throw new RemoteNetworkError(`Unexpected response shape from ${endpoint}`)
			}

			const items = (data as { items?: unknown }).items
			if (!Array.isArray(items)) {
				console.error(`listWorkspaces: missing items array from ${url}: ${bodyText.slice(0, 500)}`)
				throw new RemoteNetworkError(`Missing items array in list-workspaces response from ${endpoint}`)
			}

			for (const item of items) {
				results.push(mapWorkspace(item, endpoint))
			}

			const nextCursor = (data as { nextPageCursor?: unknown }).nextPageCursor
			if (typeof nextCursor !== "string" || nextCursor.length === 0) {
				return results
			}
			cursor = nextCursor
		}

		return results
	} catch (err) {
		if (err instanceof RemoteAuthError || err instanceof RemoteNetworkError) {
			throw err
		}
		throw new RemoteNetworkError(err instanceof Error ? err.message : String(err))
	}
}

export async function deleteWorkspace(
	orgId: string,
	workspaceId: string,
	credentials: BearerCredentials,
	options?: AuthenticateOptions,
): Promise<void> {
	const fetchImpl = options?.fetch ?? globalThis.fetch
	const endpoint = resolveEndpoint(options)

	const url = `${endpoint}/ai-optimizer/v1beta/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}`
	const resp = await fetchWithTimeout(
		url,
		{
			method: "DELETE",
			headers: {
				...gatewayAuthHeaders(credentials),
			},
		},
		fetchImpl,
	)

	await checkResponse(resp, url)
}

function mapWorkspace(raw: unknown, endpoint: string): Workspace {
	if (typeof raw !== "object" || raw === null) {
		throw new RemoteNetworkError(`Invalid workspace entry in list-workspaces response from ${endpoint}`)
	}
	const r = raw as Record<string, unknown>

	const id = r.id
	if (typeof id !== "string" || id.length === 0) {
		throw new RemoteNetworkError(`Missing workspace id in list-workspaces response from ${endpoint}`)
	}

	const createTime = r.createTime
	if (typeof createTime !== "string") {
		throw new RemoteNetworkError(`Missing createTime for workspace ${id} from ${endpoint}`)
	}
	const createdAt = new Date(createTime)
	if (Number.isNaN(createdAt.getTime())) {
		throw new RemoteNetworkError(`Invalid createTime "${createTime}" for workspace ${id} from ${endpoint}`)
	}

	const name = typeof r.description === "string" ? r.description : ""
	const status = mapWorkspaceStatus(r.status)

	let host: string | undefined
	if (typeof r.uri === "string") {
		try {
			host = normalizeWsUri(r.uri).host
		} catch {
			host = undefined
		}
	}

	// Resource requests (provisioned sizes) arrive nested under
	// `spec.resources` as Kubernetes quantity strings ("200m", "512Mi",
	// "10Gi") — the WorkspaceSpec contract (workspaces_api.proto).
	// spec is omitted entirely when nothing was provisioned. The deprecated
	// legacy shapes (flat int64 fields, top-level `resources`) are gone from
	// the current proto and are not parsed.
	const spec = typeof r.spec === "object" && r.spec !== null ? (r.spec as Record<string, unknown>) : undefined
	const res =
		spec && typeof spec.resources === "object" && spec.resources !== null
			? (spec.resources as Record<string, unknown>)
			: undefined
	const cpuMillicores = cpuQuantityToMillicores(res?.cpu)
	const ramBytes = byteQuantityToBytes(res?.memory)
	const pvcSizeBytes = byteQuantityToBytes(res?.pvcSize)

	// Server proto has no last_activity_time field yet — placeholder for v1.
	return {
		id,
		name,
		createdAt,
		lastActivityAt: createdAt,
		status,
		host,
		cpuMillicores,
		ramBytes,
		pvcSizeBytes,
	}
}

function mapWorkspaceStatus(raw: unknown): WorkspaceStatus {
	switch (raw) {
		case "ACTIVE":
			return "active"
		case "INITIALIZING":
			return "starting"
		case "SUSPENDED":
			return "hibernated"
		case "ARCHIVED":
			return "archived"
		case "DELETING":
			return "deleting"
		case "TERMINATED":
			return "terminated"
		case "FAILED":
			return "failed"
		default:
			return "idle"
	}
}
