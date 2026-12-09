/**
 * Authenticated HTTP client for the hosted memory service.
 *
 * Only the three implemented MemoryAPI calls are exposed: ingest, per-
 * ingestion status and prompt lookup. Identity is derived from the gateway
 * credential — OAuth carries its decoded organization, an API key resolves
 * the organization through api-keys:verify — so a caller can never supply a
 * raw tenant id. Nothing here logs or returns the bearer.
 *
 * The client is lazy: constructing it performs no I/O, so a disabled/served-
 * off memory resource cannot make a startup network call.
 */

import { verifyApiKey } from "../../../api/organizations.js"
import { gatewayAuthHeaders, resolveGatewayCredentials } from "../../../auth/gateway-credentials.js"
import { loadConfig, resolveEndpoints } from "../../../config.js"
import { fetchWithRetry, isRetryableStatus } from "../../../utils/http.js"
import {
	buildIngestSessionRequest,
	buildLookupFactsRequest,
	decodeIngestionStatus,
	decodeLookupFactsResponse,
	type RemoteIngestionStatus,
	type RemoteIngestSessionPayload,
	type RemoteLookupFactsPayload,
	type RemoteLookupFactsResponse,
	RemoteProtocolError,
} from "./protocol.js"

export type RemoteMemoryErrorKind =
	| "unauthenticated"
	| "forbidden"
	| "not-found"
	| "conflict"
	| "invalid-request"
	| "rate-limited"
	| "unavailable"
	| "invalid-response"

/** A classified Remote failure. `kind` drives status wording, never a fallback. */
export class RemoteMemoryError extends Error {
	readonly kind: RemoteMemoryErrorKind
	readonly status?: number

	constructor(kind: RemoteMemoryErrorKind, message: string, status?: number) {
		super(message)
		this.name = "RemoteMemoryError"
		this.kind = kind
		if (status !== undefined) this.status = status
	}
}

export interface RemoteMemoryIdentity {
	organizationId: string
	token: string
	source: "api-key" | "oauth"
}

export interface RemoteMemoryGateway {
	/** Resolves identity on first use; safe to call eagerly only when Remote is selected. */
	identity(): Promise<RemoteMemoryIdentity>
	/** Invalidates the cached identity after a credential/selection change. */
	invalidateIdentity(): void
	/** 202 means the server durably accepted the span — never "facts saved". */
	ingestSession(input: RemoteIngestSessionPayload, options?: { signal?: AbortSignal }): Promise<void>
	getIngestionStatus(ingestionId: string, options?: { signal?: AbortSignal }): Promise<RemoteIngestionStatus>
	lookupFactsForPrompt(
		input: RemoteLookupFactsPayload,
		options?: { signal?: AbortSignal },
	): Promise<RemoteLookupFactsResponse>
}

export interface RemoteMemoryGatewayOptions {
	/** Base platform API origin. Defaults to the configured region. */
	endpoint?: string
	/** Test seam; production resolves from credentials. */
	identity?: () => Promise<RemoteMemoryIdentity>
	fetchImpl?: typeof globalThis.fetch
	timeoutMs?: number
	/** Retries AFTER the first attempt for retryable statuses. */
	maxRetries?: number
}

interface RequestContext {
	baseUrl: string
	headers: Record<string, string>
}

function classifyStatus(status: number): RemoteMemoryErrorKind {
	if (status === 401) return "unauthenticated"
	if (status === 403) return "forbidden"
	if (status === 404) return "not-found"
	if (status === 409) return "conflict"
	if (status === 400 || status === 413 || status === 422) return "invalid-request"
	if (status === 429) return "rate-limited"
	if (status >= 500) return "unavailable"
	return "invalid-request"
}

function errorForStatus(status: number, what: string): RemoteMemoryError {
	return new RemoteMemoryError(classifyStatus(status), `${what} failed with HTTP ${status}`, status)
}

function memoryBasePath(organizationId: string): string {
	return `/ai-optimizer/v1beta/organizations/${encodeURIComponent(organizationId)}/memory`
}

export function createHttpRemoteMemoryGateway(options: RemoteMemoryGatewayOptions = {}): RemoteMemoryGateway {
	let cached: Promise<RemoteMemoryIdentity> | undefined
	const endpoint = options.endpoint ?? resolveEndpoints().platformApiUrl
	const maxRetries = options.maxRetries ?? 2

	const resolveIdentity = async (): Promise<RemoteMemoryIdentity> => {
		if (options.identity) return options.identity()
		const config = loadConfig()
		const credentials = resolveGatewayCredentials(config)
		if (!credentials.token) {
			throw new RemoteMemoryError(
				"unauthenticated",
				"Remote memory requires gateway credentials — set KIMCHI_API_KEY or sign in with Kimchi SSO",
			)
		}
		if (credentials.organizationId) {
			return { organizationId: credentials.organizationId, token: credentials.token, source: "oauth" }
		}
		const verified = await verifyApiKey(credentials.token, { endpoint, fetch: options.fetchImpl })
		return { organizationId: verified.organizationId, token: credentials.token, source: "api-key" }
	}

	const identity = (): Promise<RemoteMemoryIdentity> => {
		if (!cached) {
			cached = resolveIdentity().catch((err) => {
				// A failed resolution must not poison the next attempt (credential
				// refresh / transient outage).
				cached = undefined
				throw err
			})
		}
		return cached
	}

	const requestContextFor = (resolved: RemoteMemoryIdentity): RequestContext => ({
		baseUrl: endpoint,
		headers: {
			...gatewayAuthHeaders({ token: resolved.token, organizationId: resolved.organizationId }),
			"Content-Type": "application/json",
			Accept: "application/json",
		},
	})

	const send = async (
		url: string,
		init: RequestInit,
		what: string,
		signal: AbortSignal | undefined,
		/** Retries AFTER the first attempt; defaults to the gateway option. */
		retries: number = maxRetries,
	): Promise<Response> => {
		const response = await fetchWithRetry(url, init, {
			timeoutMs: options.timeoutMs ?? 20_000,
			retry: { maxRetries: retries },
			signal,
			fetchImpl: options.fetchImpl,
		})
		if (response.ok || response.status === 202) return response
		// Drain retryable bodies only; the classification uses the status.
		await response.body?.cancel().catch(() => undefined)
		throw errorForStatus(response.status, what)
	}

	const decode = async <T>(response: Response, what: string, decodeBody: (raw: unknown) => T): Promise<T> => {
		let raw: unknown
		try {
			raw = await response.json()
		} catch {
			throw new RemoteMemoryError("invalid-response", `${what} returned a non-JSON body`, response.status)
		}
		try {
			return decodeBody(raw)
		} catch (err) {
			if (err instanceof RemoteProtocolError) {
				throw new RemoteMemoryError(
					"invalid-response",
					`${what} returned an invalid body: ${err.message}`,
					response.status,
				)
			}
			throw err
		}
	}

	return {
		identity,
		invalidateIdentity: () => {
			cached = undefined
		},
		ingestSession: async (input, requestOptions) => {
			const resolved = await identity()
			const context = requestContextFor(resolved)
			const body = buildIngestSessionRequest({ ...input, organizationId: resolved.organizationId })
			const organizationId = resolved.organizationId
			const response = await send(
				`${context.baseUrl}${memoryBasePath(organizationId)}/sessions:ingest`,
				{
					method: "POST",
					headers: context.headers,
					body: JSON.stringify(body),
				},
				"memory ingest",
				requestOptions?.signal,
				// The ingest scheduler owns the bounded retry budget. A transport
				// retry here would multiply each scheduler attempt into three HTTP
				// requests (nine per span at maxAttempts 3).
				0,
			)
			if (response.status !== 202) {
				throw new RemoteMemoryError(
					"invalid-response",
					`memory ingest was not accepted (HTTP ${response.status})`,
					response.status,
				)
			}
			// Empty body by contract; release it without claiming a fact result.
			await response.body?.cancel().catch(() => undefined)
		},
		getIngestionStatus: async (ingestionId, requestOptions) => {
			if (!ingestionId) throw new RemoteMemoryError("invalid-request", "ingestionId is required")
			const resolved = await identity()
			const context = requestContextFor(resolved)
			const response = await send(
				`${context.baseUrl}${memoryBasePath(resolved.organizationId)}/ingestions/${encodeURIComponent(ingestionId)}`,
				{ method: "GET", headers: context.headers },
				"memory ingestion status",
				requestOptions?.signal,
			)
			return decode(response, "memory ingestion status", decodeIngestionStatus)
		},
		lookupFactsForPrompt: async (input, requestOptions) => {
			const resolved = await identity()
			const context = requestContextFor(resolved)
			// MemoryAPI >= a1eb9c4 derives the opaque scoped key from the
			// canonical owner/name itself, so both ingest and lookup send the
			// canonical project id.
			const body = buildLookupFactsRequest({ ...input, organizationId: resolved.organizationId })
			const response = await send(
				`${context.baseUrl}${memoryBasePath(body.organizationId)}/facts:lookup`,
				{
					method: "POST",
					headers: context.headers,
					body: JSON.stringify(body),
				},
				"memory lookup",
				requestOptions?.signal,
			)
			return decode(response, "memory lookup", decodeLookupFactsResponse)
		},
	}
}

/** Whether a gateway failure is worth retrying (transport or 429/5xx). */
export function isRetryableRemoteError(err: unknown): boolean {
	if (err instanceof RemoteMemoryError) {
		return err.status !== undefined && isRetryableStatus(err.status)
	}
	if (err instanceof RemoteProtocolError) return false
	if (err instanceof Error && err.name === "AbortError") return false
	// Network failures surface as TypeError from fetch.
	return err instanceof TypeError
}
