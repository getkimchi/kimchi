import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { lock } from "proper-lockfile"
import {
	fetchOrgPolicy,
	type OrgPolicy,
	type OrgPolicyFailureReason,
	type OrgPolicyStage,
	parsePromptStoragePolicy,
	parseResourcePolicyMap,
	parseResourcePolicyName,
} from "./api/org-settings.js"
import type { GatewayCredentials } from "./auth/gateway-credentials.js"
import { writeJson } from "./config/json.js"

const ORG_POLICY_CACHE_PATH = resolve(homedir(), ".config", "kimchi", "org-policy.json")
const CACHE_VERSION = 1

type PreflightFailure = "oauth-refresh" | "oauth-revoked"
type PolicyFailure = {
	reason: OrgPolicyFailureReason | PreflightFailure | "key-revoked" | "endpoint"
	stage?: OrgPolicyStage
	status?: number
}

export type OrgPolicyResult =
	| { kind: "fresh"; orgId: string; fetchedAt: number; cacheWriteFailed?: true }
	| ({ kind: "cached"; orgId: string; fetchedAt: number } & PolicyFailure)
	| ({ kind: "unavailable"; orgId?: string; cacheWriteFailed?: true } & PolicyFailure)
	| { kind: "no-credential" }

interface Scope {
	credentialKind: "api-key" | "oauth"
	keyFingerprint: string
	endpoint: string
}

interface OrgPolicyCacheFile extends Scope {
	version: typeof CACHE_VERSION
	orgId: string
	fetchedAt: number
	policy?: OrgPolicy
}

interface InitOptions {
	endpoint: string
	cachePath?: string
	fetch?: typeof globalThis.fetch
	preflightFailure?: PreflightFailure
	/** Stable across an ordinary rotation of the same SSO grant. */
	reportingIdentity?: string
	/** Check again after the request and after obtaining the disk lock. */
	isCurrent?: () => boolean
}

let current: OrgPolicyCacheFile | undefined
let status: OrgPolicyResult = { kind: "no-credential" }
let generation = 0
let reportingRevision = 0
let reportingIdentity: string | undefined
const policyListeners = new Set<() => void>()

export function getOrgReportingRevision(): number {
	return reportingRevision
}

export function getOrgReportingIdentity(): string | undefined {
	return reportingIdentity
}

export function onOrgPolicyChange(listener: () => void): () => void {
	policyListeners.add(listener)
	return () => {
		policyListeners.delete(listener)
	}
}

function transition(next: OrgPolicyCacheFile | undefined, identity = reportingIdentity): void {
	if (reportingIdentity !== identity || current?.policy?.usageReporting !== next?.policy?.usageReporting)
		reportingRevision++
	reportingIdentity = identity
	current = next
}

function publish(result: OrgPolicyResult): OrgPolicyResult {
	status = result
	for (const listener of [...policyListeners]) {
		try {
			listener()
		} catch {
			console.error("[policy] Could not reapply org policy to a running session.")
		}
	}
	return result
}

export function getOrgPolicy(): OrgPolicy | undefined {
	return current?.policy
}

export function getOrgPolicyOrgId(): string | undefined {
	return current?.orgId
}

export function getOrgPolicyStatus(): OrgPolicyResult {
	return status
}

const KNOWN_USAGE_REPORTING = new Set(["USER_CHOICE", "FORCE_ON", "FORCE_OFF"])

/**
 * Validate a policy read from the cache file: a corrupted or future-format
 * cache must not impose bogus restrictions, so unknown values are dropped.
 * A cached allowed-modes set must enable at least one mode, mirroring the
 * platform-side constraint.
 */
function validateCachedPolicy(raw: unknown): OrgPolicy | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
	const source = raw as Record<string, unknown>

	const policy: OrgPolicy = {}
	const modes = source.allowedPermissionModes
	if (modes !== null && typeof modes === "object" && !Array.isArray(modes)) {
		const modeFields = modes as Record<string, unknown>
		if (
			modeFields.plan === true ||
			modeFields.default === true ||
			modeFields.auto === true ||
			modeFields.yolo === true
		) {
			policy.allowedPermissionModes = {
				plan: modeFields.plan === true,
				default: modeFields.default === true,
				auto: modeFields.auto === true,
				yolo: modeFields.yolo === true,
			}
		}
	}
	if (typeof source.usageReporting === "string" && KNOWN_USAGE_REPORTING.has(source.usageReporting)) {
		policy.usageReporting = source.usageReporting as OrgPolicy["usageReporting"]
	}
	if (
		source.promptStorage !== null &&
		typeof source.promptStorage === "object" &&
		!Array.isArray(source.promptStorage)
	) {
		const cachedStorage = source.promptStorage as Record<string, unknown>
		const promptStorage = parsePromptStoragePolicy(cachedStorage.enabled, cachedStorage.source)
		if (promptStorage) policy.promptStorage = promptStorage
	}
	// Same rules as the wire parser (shared walker): unknown policy values are
	// dropped, unknown resource ids are kept (they are inert — the store only
	// resolves ids it is asked about) so a newer platform's entries survive
	// the cache round trip.
	const resources = parseResourcePolicyMap(source.resources, parseResourcePolicyName)
	if (resources) policy.resources = resources
	// Raw passthrough like the wire parser: shape-checked, validated on read.
	const redaction = source.redaction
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

function readCache(cachePath: string): OrgPolicyCacheFile | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(cachePath, "utf-8"))
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
		const candidate = parsed as Partial<OrgPolicyCacheFile>
		if (
			candidate.version !== CACHE_VERSION ||
			(candidate.credentialKind !== "api-key" && candidate.credentialKind !== "oauth") ||
			typeof candidate.endpoint !== "string" ||
			typeof candidate.keyFingerprint !== "string" ||
			typeof candidate.orgId !== "string" ||
			!candidate.orgId ||
			typeof candidate.fetchedAt !== "number" ||
			!Number.isFinite(candidate.fetchedAt)
		)
			return undefined
		return {
			...candidate,
			version: CACHE_VERSION,
			credentialKind: candidate.credentialKind,
			endpoint: candidate.endpoint,
			keyFingerprint: candidate.keyFingerprint,
			orgId: candidate.orgId,
			fetchedAt: candidate.fetchedAt,
			policy: validateCachedPolicy(candidate.policy),
		}
	} catch {
		return undefined // Missing, inaccessible, or malformed cache: no trusted fallback.
	}
}

function matches(record: OrgPolicyCacheFile | undefined, scope: Scope, orgId?: string): record is OrgPolicyCacheFile {
	return (
		record?.keyFingerprint === scope.keyFingerprint &&
		record.credentialKind === scope.credentialKind &&
		record.endpoint === scope.endpoint &&
		(orgId === undefined || record.orgId === orgId)
	)
}

async function mutateCache(path: string, stillCurrent: () => boolean, mutate: () => void): Promise<boolean> {
	try {
		mkdirSync(dirname(path), { recursive: true })
		const release = await lock(path, { realpath: false, retries: 0 })
		try {
			if (stillCurrent()) mutate()
		} finally {
			await release()
		}
		return true
	} catch {
		return false // Report the cache failure without failing login or printing filesystem details.
	}
}

export function normalizePolicyEndpoint(endpoint: string): string {
	return endpoint.replace(/\/+$/, "")
}

/** Fetch first; only an exact credential/endpoint/org match can use the offline fallback. */
export async function initOrgPolicy(
	credential: GatewayCredentials,
	options: InitOptions,
): Promise<OrgPolicyResult | undefined> {
	if (options.isCurrent?.() === false) return undefined
	const request = ++generation
	const stillCurrent = () => request === generation && (options.isCurrent?.() ?? true)
	const path = options.cachePath ?? ORG_POLICY_CACHE_PATH
	if (!credential.token || credential.source === "none") {
		transition(undefined, "")
		return publish({ kind: "no-credential" })
	}

	const endpoint = normalizePolicyEndpoint(options.endpoint)
	const scope: Scope = {
		credentialKind: credential.source,
		keyFingerprint: createHash("sha256").update(credential.token).digest("hex"),
		endpoint,
	}
	const org = credential.source === "oauth" ? credential.organizationId : undefined
	const previous = current
	// A newly selected account must not see the previous account's directives
	// while its fetch is in flight. Admission waits for this fetch to settle.
	const identity = options.reportingIdentity ?? JSON.stringify([scope, org])
	// Keep same-grant directives during an access token rotation until the
	// lookup settles. They are not eligible as fallback for a different bearer.
	if (reportingIdentity !== identity) transition(undefined, identity)
	if (credential.source === "oauth" && !org?.trim()) {
		transition(undefined)
		return publish({ kind: "unavailable", reason: "missing-org" })
	}
	const outcome =
		options.preflightFailure || !endpoint
			? undefined
			: await fetchOrgPolicy(credential, { endpoint, fetch: options.fetch })
	if (!stillCurrent()) return undefined
	if (outcome?.kind === "policy") {
		const record: OrgPolicyCacheFile = {
			...scope,
			version: CACHE_VERSION,
			orgId: outcome.orgId,
			fetchedAt: Date.now(),
			policy: outcome.policy,
		}
		const written = await mutateCache(path, stillCurrent, () => writeJson(path, record))
		if (!stillCurrent()) return undefined
		transition(record)
		return publish({
			kind: "fresh",
			orgId: record.orgId,
			fetchedAt: record.fetchedAt,
			...(written ? {} : { cacheWriteFailed: true }),
		})
	}
	if (outcome?.kind === "revoked" || options.preflightFailure === "oauth-revoked") {
		transition(undefined)
		const removed =
			outcome?.kind !== "revoked" ||
			(await mutateCache(path, stillCurrent, () => {
				if (matches(readCache(path), scope)) rmSync(path, { force: true })
			}))
		if (!stillCurrent()) return undefined
		return publish(
			outcome?.kind === "revoked"
				? {
						kind: "unavailable",
						reason: "key-revoked",
						stage: outcome.stage,
						status: outcome.status,
						...(removed ? {} : { cacheWriteFailed: true }),
					}
				: { kind: "unavailable", reason: "oauth-revoked", orgId: org },
		)
	}

	const expectedOrg = outcome?.orgId ?? org
	const failure: PolicyFailure = outcome
		? { reason: outcome.reason, stage: outcome.stage, status: outcome.status }
		: { reason: options.preflightFailure ?? "endpoint" }
	const cached = readCache(path)
	const fallback = matches(cached, scope, expectedOrg)
		? cached
		: matches(previous, scope, expectedOrg)
			? previous
			: undefined
	transition(fallback)
	return publish(
		fallback
			? { kind: "cached", orgId: fallback.orgId, fetchedAt: fallback.fetchedAt, ...failure }
			: { kind: "unavailable", orgId: expectedOrg, ...failure },
	)
}

/** Reset the in-memory holder. Test-only. */
export function resetOrgPolicyForTests(): void {
	++generation
	transition(undefined, "")
	status = { kind: "no-credential" }
}
