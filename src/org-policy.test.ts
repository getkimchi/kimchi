import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { type AllowedPermissionModes, fetchOrgPolicy, type OrgPolicy } from "./api/org-settings.js"
import { getOrgPolicy, getOrgPolicyOrgId, initOrgPolicy, resetOrgPolicyForTests } from "./org-policy.js"
import { testTempDir } from "./temp-dir.test-utils.js"

const endpoint = "https://api.test"
const cacheScope = { version: 1, credentialKind: "api-key", endpoint }
const offline = { kind: "unavailable", stage: "verify", reason: "network" } as const

function cachePathFor(test: { cachePath?: string }): string {
	if (!test.cachePath) test.cachePath = join(testTempDir("org-policy-"), "org-policy.json")
	return test.cachePath
}

function readCacheFile(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>
}

vi.mock("./api/org-settings.js", async (importOriginal) => ({
	// Keep the real module (parseOrgPolicy helpers) and only replace the fetch:
	// cache validation must exercise the genuine parse logic, not a mock.
	...(await importOriginal<typeof import("./api/org-settings.js")>()),
	fetchOrgPolicy: vi.fn(),
}))

const mockedFetchOrgPolicy = vi.mocked(fetchOrgPolicy)

const PLAN_ONLY: AllowedPermissionModes = { plan: true, default: false, auto: false, yolo: false }
const DEFAULT_ONLY: AllowedPermissionModes = { plan: false, default: true, auto: false, yolo: false }

function resolveWithPolicy(orgId: string, policy: OrgPolicy | undefined) {
	mockedFetchOrgPolicy.mockResolvedValue({ kind: "policy", orgId, policy })
}

afterEach(() => {
	resetOrgPolicyForTests()
	mockedFetchOrgPolicy.mockReset()
})

describe("initOrgPolicy", () => {
	it("passes the SSO organization header option through to the policy fetch", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY })

		await initOrgPolicy({ token: "oauth-token", source: "oauth", organizationId: "org-1" }, { endpoint, cachePath })

		expect(mockedFetchOrgPolicy).toHaveBeenCalledWith(
			expect.objectContaining({ token: "oauth-token", organizationId: "org-1" }),
			expect.objectContaining({ endpoint }),
		)
		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY })
	})

	it("fetches and stores the policy on a cache miss", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY, usageReporting: "FORCE_ON" })

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY, usageReporting: "FORCE_ON" })
		expect(getOrgPolicyOrgId()).toBe("org-1")

		const cached = readCacheFile(cachePath)
		expect(cached.orgId).toBe("org-1")
		expect(cached.policy).toEqual({ allowedPermissionModes: PLAN_ONLY, usageReporting: "FORCE_ON" })
		// The key is never stored in plaintext.
		expect(JSON.stringify(cached)).not.toContain("key-1")
	})

	it("preserves explicit false prompt storage through the cache", async () => {
		const cachePath = cachePathFor({})
		const policy: OrgPolicy = { promptStorage: { enabled: false, source: "API_KEY" } }
		resolveWithPolicy("org-1", policy)
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })
		expect(getOrgPolicy()).toEqual(policy)
		expect(readCacheFile(cachePath).policy).toEqual(policy)

		resetOrgPolicyForTests()
		mockedFetchOrgPolicy.mockResolvedValue({ kind: "unavailable", stage: "resolve", reason: "network", orgId: "org-1" })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })
		expect(getOrgPolicy()).toEqual(policy)
	})

	it("drops invalid cached prompt storage and keeps a valid policy sibling", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const keyFingerprint = createHash("sha256").update("key-1").digest("hex")
		writeFileSync(
			cachePath,
			JSON.stringify({
				...cacheScope,
				keyFingerprint,
				orgId: "org-1",
				fetchedAt: 1,
				policy: {
					promptStorage: { enabled: false, source: "UNKNOWN" },
					usageReporting: "FORCE_OFF",
				},
			}),
		)
		mockedFetchOrgPolicy.mockResolvedValue({ kind: "unavailable", stage: "resolve", reason: "network", orgId: "org-1" })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })
		expect(getOrgPolicy()).toEqual({ usageReporting: "FORCE_OFF" })
	})

	it("stores an absent policy and overwrites a stale cached one", async () => {
		const cachePath = cachePathFor({})
		writeFileSync(
			cachePath,
			`${JSON.stringify({ ...cacheScope, keyFingerprint: "fingerprint-of-key-1", orgId: "org-1", fetchedAt: 1, policy: { allowedPermissionModes: { plan: false, default: false, auto: false, yolo: true } } })}\n`,
		)

		// Different key: cache miss, fetch returns "no policy at all".
		resolveWithPolicy("org-1", undefined)

		await initOrgPolicy({ token: "key-2", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
		const cached = readCacheFile(cachePath)
		expect(cached.policy).toBeUndefined()
	})

	it("overwrites a stale or locally edited cache with the fresh resolution before it is read", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const fingerprint = createHash("sha256").update("key-1").digest("hex")
		// A cache edited by hand to lock a resource the org never restricted.
		writeFileSync(
			cachePath,
			`${JSON.stringify({ ...cacheScope, keyFingerprint: fingerprint, orgId: "org-1", fetchedAt: 1, policy: { allowedPermissionModes: PLAN_ONLY, resources: { "tools.web_search": "FORCE_OFF" } } })}\n`,
		)

		// The platform's current answer differs: it wins immediately, and the
		// cache file is rewritten in the same startup — the edited lock never
		// applies to this or any later session.
		resolveWithPolicy("org-1", { allowedPermissionModes: DEFAULT_ONLY, usageReporting: "FORCE_OFF" })

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: DEFAULT_ONLY, usageReporting: "FORCE_OFF" })
		expect(getOrgPolicyOrgId()).toBe("org-1")
		expect(readCacheFile(cachePath).policy).toEqual({
			allowedPermissionModes: DEFAULT_ONLY,
			usageReporting: "FORCE_OFF",
		})
	})

	it("drops corrupted cached policy values instead of imposing them", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const fingerprint = createHash("sha256").update("key-1").digest("hex")
		writeFileSync(
			cachePath,
			`${JSON.stringify({ ...cacheScope, keyFingerprint: fingerprint, orgId: "org-1", fetchedAt: 1, policy: { allowedPermissionModes: { plan: "yes", auto: 1 }, usageReporting: "SURE" } })}\n`,
		)

		// No fresh answer: the fallback reads the cache through
		// validateCachedPolicy, so the corrupted values cannot impose anything.
		mockedFetchOrgPolicy.mockResolvedValue(offline)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
	})

	it("falls back to the cached policy when policy resolution is denied", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })
		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY })

		// Policy resolution is denied (403/404) without a verdict on the key:
		// no fresh answer, so the session falls back to the cached policy and
		// the cache file is left untouched.
		mockedFetchOrgPolicy.mockResolvedValue({ kind: "unavailable", stage: "resolve", reason: "denied" })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY })
		expect(getOrgPolicyOrgId()).toBe("org-1")
		expect(readCacheFile(cachePath).policy).toEqual({ allowedPermissionModes: PLAN_ONLY })
	})

	it("clears the holder and wipes the cache when the key itself is rejected", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })
		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY })

		// The key stopped verifying (401): a cached policy for it can never
		// revalidate, so both the session and this key's cache start
		// unrestricted (fail open, scoped to this key).
		mockedFetchOrgPolicy.mockResolvedValue({ kind: "revoked", stage: "verify", status: 401 })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
		expect(() => readCacheFile(cachePath)).toThrow()
	})

	it("keeps another key's cached policy when this key is rejected", async () => {
		const cachePath = cachePathFor({})
		writeFileSync(
			cachePath,
			`${JSON.stringify({ ...cacheScope, keyFingerprint: "fingerprint-of-another-key", orgId: "org-1", fetchedAt: 1, policy: { allowedPermissionModes: PLAN_ONLY } })}\n`,
		)

		// key-1 has no usable cache (fingerprint mismatch → cold path) and its
		// fetch is rejected: the wipe must not drop the other key's cache.
		mockedFetchOrgPolicy.mockResolvedValue({ kind: "revoked", stage: "verify", status: 401 })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
		expect(readCacheFile(cachePath).policy).toEqual({ allowedPermissionModes: PLAN_ONLY })
	})

	it("keeps the last known good policy when the platform is unreachable", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		// Offline: the session falls back to the cached policy and the cache
		// file is left untouched.
		mockedFetchOrgPolicy.mockResolvedValue(offline)
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual({ allowedPermissionModes: PLAN_ONLY })
		expect(readCacheFile(cachePath).policy).toEqual({ allowedPermissionModes: PLAN_ONLY })
	})

	it("fetches, stores, and caches the resources map", async () => {
		const cachePath = cachePathFor({})
		const policy: OrgPolicy = { resources: { "tools.web_search": "FORCE_OFF", "future.resource": "ON" } }
		resolveWithPolicy("org-1", policy)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual(policy)
		expect(readCacheFile(cachePath).policy).toEqual(policy)
	})

	it("fetches, stores, and caches the redaction policy raw", async () => {
		const cachePath = cachePathFor({})
		const policy: OrgPolicy = {
			redaction: {
				categories: { environment: "KIMCHI_REDACTION_STATE_OFF" },
				entities: { PHONE_NUMBER: "KIMCHI_REDACTION_STATE_ON" },
			},
		}
		resolveWithPolicy("org-1", policy)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		// The cache round-trips the wire value verbatim; normalization is the
		// pii-redaction extension's job at read time.
		expect(getOrgPolicy()).toEqual(policy)
		expect(readCacheFile(cachePath).policy).toEqual(policy)
	})

	it("drops a malformed cached redaction value instead of imposing it", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const fingerprint = createHash("sha256").update("key-1").digest("hex")
		writeFileSync(
			cachePath,
			`${JSON.stringify({
				...cacheScope,
				keyFingerprint: fingerprint,
				orgId: "org-1",
				fetchedAt: 1,
				policy: { redaction: "junk" },
			})}\n`,
		)

		mockedFetchOrgPolicy.mockResolvedValue(offline)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
	})

	it("drops corrupted cached resource values, keeping valid ones", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const fingerprint = createHash("sha256").update("key-1").digest("hex")
		writeFileSync(
			cachePath,
			`${JSON.stringify({
				...cacheScope,
				keyFingerprint: fingerprint,
				orgId: "org-1",
				fetchedAt: 1,
				policy: {
					resources: {
						"tools.web_search": "FORCE_OFF",
						"extensions.memory": "WHATEVER",
						"extensions.agents": true,
					},
				},
			})}\n`,
		)

		// No fresh answer: the fallback validates the cache the same way the
		// wire parser would.
		mockedFetchOrgPolicy.mockResolvedValue(offline)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toEqual({ resources: { "tools.web_search": "FORCE_OFF" } })
	})

	it("treats a cached policy with only invalid resources as absent", async () => {
		const cachePath = cachePathFor({})
		const { createHash } = await import("node:crypto")
		const fingerprint = createHash("sha256").update("key-1").digest("hex")
		writeFileSync(
			cachePath,
			`${JSON.stringify({
				...cacheScope,
				keyFingerprint: fingerprint,
				orgId: "org-1",
				fetchedAt: 1,
				policy: { resources: { "tools.web_search": "NOPE" } },
			})}\n`,
		)

		mockedFetchOrgPolicy.mockResolvedValue(offline)

		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		expect(getOrgPolicy()).toBeUndefined()
	})

	it("clears the holder without an API key but keeps the cache file warm", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { allowedPermissionModes: PLAN_ONLY })
		await initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })

		const callsBefore = mockedFetchOrgPolicy.mock.calls.length
		await initOrgPolicy({ token: "", source: "none" }, { endpoint, cachePath })

		expect(mockedFetchOrgPolicy.mock.calls.length).toBe(callsBefore)
		expect(getOrgPolicy()).toBeUndefined()
		// The cache survives so the next keyed run starts warm.
		expect(readCacheFile(cachePath).policy).toEqual({ allowedPermissionModes: PLAN_ONLY })
	})
})

describe("cache file cleanup", () => {
	it("tolerates a missing cache directory", async () => {
		const dir = join(testTempDir("org-policy-"), "does", "not", "exist")
		const cachePath = join(dir, "org-policy.json")
		resolveWithPolicy("org-1", undefined)

		await expect(initOrgPolicy({ token: "key-1", source: "api-key" }, { endpoint, cachePath })).resolves.toMatchObject({
			kind: "fresh",
			orgId: "org-1",
		})
		expect(getOrgPolicy()).toBeUndefined()
	})
})

describe("policy scope transitions", () => {
	const sso = { token: "same-oauth-bearer", source: "oauth", organizationId: "org-1" } as const

	it("keeps the file but never applies it to a different org or endpoint", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { usageReporting: "FORCE_OFF" })
		await initOrgPolicy(sso, { endpoint, cachePath })
		const original = readFileSync(cachePath, "utf-8")
		mockedFetchOrgPolicy.mockResolvedValue(offline)
		for (const [credential, origin] of [
			[{ ...sso, organizationId: "org-2" }, endpoint],
			[sso, "https://other.test"],
		] as const) {
			await expect(initOrgPolicy(credential, { endpoint: origin, cachePath })).resolves.toMatchObject({
				kind: "unavailable",
			})
			expect(getOrgPolicy()).toBeUndefined()
			expect(readFileSync(cachePath, "utf-8")).toBe(original)
		}
	})

	it("ignores a version-less cache until a fresh lookup replaces it", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { usageReporting: "FORCE_OFF" })
		await initOrgPolicy(sso, { endpoint, cachePath })
		const { version: _version, ...legacy } = readCacheFile(cachePath)
		writeFileSync(cachePath, JSON.stringify(legacy))
		resetOrgPolicyForTests()
		mockedFetchOrgPolicy.mockResolvedValue(offline)
		await expect(initOrgPolicy(sso, { endpoint, cachePath })).resolves.toMatchObject({ kind: "unavailable" })
		expect(readCacheFile(cachePath)).toEqual(legacy)
		resolveWithPolicy("org-1", undefined)
		await initOrgPolicy(sso, { endpoint, cachePath })
		expect(readCacheFile(cachePath)).toMatchObject({ version: 1, orgId: "org-1" })
		expect(getOrgPolicy()).toBeUndefined()
	})

	it("does not delete the matching cached policy for an OAuth resolve 401", async () => {
		const cachePath = cachePathFor({})
		resolveWithPolicy("org-1", { usageReporting: "FORCE_OFF" })
		await initOrgPolicy(sso, { endpoint, cachePath })
		mockedFetchOrgPolicy.mockResolvedValue({
			kind: "unavailable",
			reason: "denied",
			stage: "resolve",
			status: 401,
			orgId: "org-1",
		})
		await expect(initOrgPolicy(sso, { endpoint, cachePath })).resolves.toMatchObject({ kind: "cached", status: 401 })
		expect(readCacheFile(cachePath).orgId).toBe("org-1")
	})

	it("does not rewrite cache or resurrect policy after a newer logout", async () => {
		const cachePath = cachePathFor({})
		let resolve!: (result: Awaited<ReturnType<typeof fetchOrgPolicy>>) => void
		mockedFetchOrgPolicy.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done
			}),
		)
		const refresh = initOrgPolicy(sso, { endpoint, cachePath })
		await initOrgPolicy({ source: "none", token: "" }, { endpoint, cachePath })
		resolve({ kind: "policy", orgId: "org-1", policy: { usageReporting: "FORCE_ON" } })
		await expect(refresh).resolves.toBeUndefined()
		expect(getOrgPolicy()).toBeUndefined()
		expect(() => readCacheFile(cachePath)).toThrow()
	})

	it("reports a cache write failure without dropping the freshly resolved policy", async () => {
		const cachePath = join(cachePathFor({}), "org-policy.json")
		writeFileSync(join(cachePath, ".."), "not a directory")
		resolveWithPolicy("org-1", { usageReporting: "FORCE_OFF" })
		await expect(initOrgPolicy(sso, { endpoint, cachePath })).resolves.toMatchObject({
			kind: "fresh",
			cacheWriteFailed: true,
		})
		expect(getOrgPolicy()?.usageReporting).toBe("FORCE_OFF")
	})
})
