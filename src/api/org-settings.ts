import { type GatewayCredentials, gatewayAuthHeaders } from "../auth/gateway-credentials.js"
import { boundedResponse } from "../utils/http.js"

/**
 * The harness permission modes users may run, one toggle per mode. A set
 * value means exactly the enabled modes may run; the platform guarantees at
 * least one is enabled.
 */
export interface AllowedPermissionModes {
	plan: boolean
	default: boolean
	auto: boolean
	yolo: boolean
}

/**
 * Organization policy for the Kimchi harness, resolved by the platform from
 * org → team → API key (finer scope wins, per field). All fields are
 * optional: an absent field means no restriction applies (all modes allowed,
 * user's choice on reporting, resources keep their client-side defaults).
 */
export const PROMPT_STORAGE_SOURCES = ["ORGANIZATION", "TEAM", "USER", "API_KEY"] as const
export type PromptStorageSource = (typeof PROMPT_STORAGE_SOURCES)[number]

/** Effective storage is supplied by the server; login type must not be used to infer scope. */
export interface PromptStoragePolicy {
	enabled: boolean
	source: PromptStorageSource
}

/** Parse and validate the output-only resolved toggle and provenance pair. */
export function parsePromptStoragePolicy(enabled: unknown, source: unknown): PromptStoragePolicy | undefined {
	if (typeof enabled !== "boolean" || typeof source !== "string") return undefined
	const normalized = source.startsWith("PROMPT_STORAGE_SOURCE_")
		? source.slice("PROMPT_STORAGE_SOURCE_".length)
		: source
	if (!(PROMPT_STORAGE_SOURCES as readonly string[]).includes(normalized)) return undefined
	return { enabled, source: normalized as PromptStorageSource }
}

export interface OrgPolicy {
	/** The permission modes users may run. */
	allowedPermissionModes?: AllowedPermissionModes
	/** Usage reporting (telemetry) control. */
	usageReporting?: "USER_CHOICE" | "FORCE_ON" | "FORCE_OFF"
	/** Effective prompt-text storage and the scope at which the server resolved it. */
	promptStorage?: PromptStoragePolicy
	/**
	 * Per-resource control (resource id → policy) from the platform's
	 * kimchiResources map. FORCE_ON/FORCE_OFF lock the resource; ON/OFF are
	 * soft defaults the user's local choice may override. Ids are free-form
	 * per the API contract: entries for resources this harness does not know
	 * are kept here but treated as inert by the resources store.
	 */
	resources?: Record<string, ResourcePolicy>
	/**
	 * The raw kimchiRedaction wire value (category/entity on-off maps and
	 * user-defined regex entities for the pii-redaction extension). Kept
	 * unvalidated so the cache round-trips it verbatim; the pii-redaction
	 * module's tolerant parser owns normalization (unknown entries drop, the
	 * rest applies) — it knows the entity/category vocabulary, this module
	 * must not.
	 */
	redaction?: Record<string, unknown>
}

/**
 * Per-resource policy carried by the platform's KimchiResourcePolicy enum
 * (proto names minus the KIMCHI_RESOURCE_POLICY_ prefix). UNSPECIFIED means
 * "no restriction" and is dropped at parse time, never surfaced to callers.
 */
export type ResourcePolicy = "ON" | "OFF" | "FORCE_ON" | "FORCE_OFF"

export type OrgPolicyFailureReason =
	| "missing-org"
	| "denied"
	| "http"
	| "malformed"
	| "network"
	| "timeout"
	| "cancelled"
export type OrgPolicyStage = "verify" | "resolve"

export type OrgPolicyFetchOutcome =
	| { kind: "policy"; orgId: string; policy: OrgPolicy | undefined }
	| { kind: "revoked"; stage: "verify"; status: 401 }
	| { kind: "unavailable"; reason: OrgPolicyFailureReason; stage: OrgPolicyStage; status?: number; orgId?: string }

const USAGE_REPORTING = new Set(["USER_CHOICE", "FORCE_ON", "FORCE_OFF"] as const)
const RESOURCE_POLICIES = new Set(["ON", "OFF", "FORCE_ON", "FORCE_OFF"] as const)
const KIMCHI_RESOURCE_POLICY_PREFIX = "KIMCHI_RESOURCE_POLICY_"

function parseEnumName<T extends string>(raw: unknown, prefix: string, known: ReadonlySet<T>): T | undefined {
	if (typeof raw !== "string" || !raw.startsWith(prefix)) return undefined
	const value = raw.slice(prefix.length)
	for (const candidate of known) {
		if (candidate === value) return candidate
	}
	return undefined
}

/**
 * Validate a bare resource policy name ("FORCE_OFF") — the representation
 * OrgPolicy carries and the org-policy cache persists. Returns undefined for
 * anything else; callers drop invalid entries rather than rejecting. The
 * wire form carries the enum-name prefix, so strip that before calling.
 */
export function parseResourcePolicyName(raw: unknown): ResourcePolicy | undefined {
	if (typeof raw !== "string") return undefined
	for (const candidate of RESOURCE_POLICIES) {
		if (candidate === raw) return candidate
	}
	return undefined
}

/**
 * Parse the allowed-modes toggle set. protojson omits false bools, so only the
 * enabled modes appear in the object; a present object with no true mode is
 * invalid on the platform side and treated as unset here. Non-boolean
 * values are ignored (degrade to disabled for that mode).
 */
function parseAllowedModes(raw: unknown): AllowedPermissionModes | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
	const source = raw as Record<string, unknown>
	const modes: AllowedPermissionModes = {
		plan: source.plan === true,
		default: source.defaultMode === true || source.default_mode === true,
		auto: source.auto === true,
		yolo: source.yolo === true,
	}
	if (!modes.plan && !modes.default && !modes.auto && !modes.yolo) return undefined
	return modes
}

/**
 * Shared walker for the resources policy map: validates the JSON object
 * shape, applies a per-value parser, and drops entries whose value does not
 * parse. The wire parser and the cache validator share these rules so their
 * acceptance behavior cannot drift. Dropping is fail-open (an unknown value
 * degrades to "no restriction") and silent: an org pushing an enum this
 * client does not know simply has no effect on the client's decisions.
 */
export function parseResourcePolicyMap(
	raw: unknown,
	parseValue: (value: unknown) => ResourcePolicy | undefined,
): Record<string, ResourcePolicy> | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
	const source = raw as Record<string, unknown>
	const policies: Record<string, ResourcePolicy> = {}
	for (const [id, value] of Object.entries(source)) {
		const policy = parseValue(value)
		if (policy) policies[id] = policy
	}
	return Object.keys(policies).length > 0 ? policies : undefined
}

/** Wire-form value: the proto enum name with its KIMCHI_RESOURCE_POLICY_ prefix. */
function parseWireResourcePolicyValue(value: unknown): ResourcePolicy | undefined {
	if (typeof value !== "string" || !value.startsWith(KIMCHI_RESOURCE_POLICY_PREFIX)) return undefined
	return parseResourcePolicyName(value.slice(KIMCHI_RESOURCE_POLICY_PREFIX.length))
}

/**
 * Parse the kimchiResources map (resource id → policy) from a
 * settings:resolve response. Values are proto enum name strings
 * ("KIMCHI_RESOURCE_POLICY_FORCE_OFF"); UNSPECIFIED, unknown names, and
 * non-string values are dropped — a resource with no surviving entry simply
 * has no restriction. Keys are free-form per the API contract, so ids this
 * harness does not know are kept: a newer platform's entries survive parse
 * and cache round trips, and the resources store treats unknown ids as
 * inert.
 */
function parseResourcePolicies(raw: unknown): Record<string, ResourcePolicy> | undefined {
	return parseResourcePolicyMap(raw, parseWireResourcePolicyValue)
}

/**
 * Parse the harness policy from a settings:resolve response. The policy is
 * carried as three fields on the Settings message
 * (kimchi_allowed_permission_modes / kimchi_usage_reporting /
 * kimchi_resources); the gateway marshals proto3 JSON with camelCase names
 * by default, and snake_case is accepted too so self-hosted gateways
 * configured with UseProtoNames keep working. Unknown or malformed values
 * are dropped rather than rejected, so a policy set by a newer platform
 * version degrades to "no restriction" instead of failing.
 */
export function parseOrgPolicy(settings: unknown): OrgPolicy | undefined {
	if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return undefined
	const source = settings as Record<string, unknown>
	const policy: OrgPolicy = {}

	const modes = parseAllowedModes(source.kimchiAllowedPermissionModes ?? source.kimchi_allowed_permission_modes)
	if (modes) policy.allowedPermissionModes = modes

	const reporting = parseEnumName(
		source.kimchiUsageReporting ?? source.kimchi_usage_reporting,
		"KIMCHI_USAGE_REPORTING_",
		USAGE_REPORTING,
	)
	if (reporting) policy.usageReporting = reporting

	const promptStorage = parsePromptStoragePolicy(
		source.promptStorageEnabled ?? source.prompt_storage_enabled,
		source.promptStorageSource ?? source.prompt_storage_source,
	)
	if (promptStorage) policy.promptStorage = promptStorage

	const resources = parseResourcePolicies(source.kimchiResources ?? source.kimchi_resources)
	if (resources) policy.resources = resources

	// Raw passthrough: shape-checked here, validated on read by the
	// pii-redaction extension's tolerant parser (see OrgPolicy.redaction).
	// An empty object carries no policy, so it must not count as present.
	const redaction = source.kimchiRedaction ?? source.kimchi_redaction
	if (redaction !== null && typeof redaction === "object" && !Array.isArray(redaction)) {
		const entries = redaction as Record<string, unknown>
		if (Object.keys(entries).length > 0) policy.redaction = entries
	}

	if (
		!policy.allowedPermissionModes &&
		policy.usageReporting === undefined &&
		!policy.promptStorage &&
		!policy.resources &&
		!policy.redaction
	)
		return undefined
	return policy
}

const REQUEST_TIMEOUT_MS = 1500
const MAX_RESPONSE_BYTES = 1_000_000

interface OrgPolicyFetchOptions {
	endpoint: string
	fetch?: typeof globalThis.fetch
	signal?: AbortSignal
}

type JsonReply =
	| { kind: "json"; data: unknown }
	| { kind: "status"; status: number }
	| { kind: "failure"; reason: OrgPolicyFailureReason }

async function requestJson(url: string, init: RequestInit, options: OrgPolicyFetchOptions): Promise<JsonReply> {
	const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
	const failed = (reason: OrgPolicyFailureReason): JsonReply => ({
		kind: "failure",
		reason: options.signal?.aborted ? "cancelled" : deadline.aborted ? "timeout" : reason,
	})
	let response: Response
	try {
		signal.throwIfAborted()
		response = await (options.fetch ?? globalThis.fetch)(url, { ...init, signal, redirect: "error" })
	} catch {
		return failed("network")
	}
	if (!response.ok) {
		void response.body?.cancel().catch(() => {
			// The status is sufficient; no error response body is consumed.
		})
		return { kind: "status", status: response.status }
	}
	try {
		const bounded = await boundedResponse(response, MAX_RESPONSE_BYTES, signal, "Org policy response too large")
		return { kind: "json", data: await bounded.json() }
	} catch {
		return failed("malformed")
	}
}

function objectValue(raw: unknown): Record<string, unknown> | undefined {
	return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
}

function unavailable(reply: JsonReply, stage: OrgPolicyStage, orgId?: string): OrgPolicyFetchOutcome {
	if (reply.kind === "status") {
		return {
			kind: "unavailable",
			stage,
			orgId,
			status: reply.status,
			reason: [401, 403, 404].includes(reply.status) ? "denied" : "http",
		}
	}
	return { kind: "unavailable", stage, orgId, reason: reply.kind === "failure" ? reply.reason : "malformed" }
}

/** Resolve a selected SSO org directly; only an API key needs organization verification. */
export async function fetchOrgPolicy(
	credential: GatewayCredentials,
	options: OrgPolicyFetchOptions,
): Promise<OrgPolicyFetchOutcome> {
	const base = `${options.endpoint.replace(/\/+$/, "")}/ai-optimizer/v1beta`
	const selectedOrg = credential.source === "oauth" ? credential.organizationId : undefined
	const headers = {
		...gatewayAuthHeaders({ token: credential.token, organizationId: selectedOrg }),
		Accept: "application/json",
	}
	let orgId: string
	if (credential.source === "api-key") {
		const reply = await requestJson(`${base}/api-keys:verify`, { method: "POST", headers }, options)
		if (reply.kind === "status" && reply.status === 401) return { kind: "revoked", stage: "verify", status: 401 }
		const verified = reply.kind === "json" ? objectValue(reply.data)?.organizationId : undefined
		if (typeof verified !== "string" || !verified.trim()) return unavailable(reply, "verify")
		orgId = verified
	} else {
		if (!selectedOrg?.trim()) return { kind: "unavailable", stage: "resolve", reason: "missing-org" }
		orgId = selectedOrg
	}

	const reply = await requestJson(
		`${base}/organizations/${encodeURIComponent(orgId)}/settings:resolve`,
		{ method: "GET", headers },
		options,
	)
	const settings = reply.kind === "json" ? objectValue(objectValue(reply.data)?.settings) : undefined
	if (!settings) return unavailable(reply, "resolve", orgId)
	return { kind: "policy", orgId, policy: parseOrgPolicy(settings) }
}
