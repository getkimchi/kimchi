import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fakeOAuthDeps } from "../modes/acp/ext-methods/oauth-test-utils.js"
import { handleSsoCredential } from "../modes/acp/ext-methods/sso-credential.js"
import { getOrgPolicy, getOrgPolicyStatus, getOrgReportingRevision, resetOrgPolicyForTests } from "../org-policy.js"
import { OrgPolicyLifecycle } from "./org-policy-lifecycle.js"
import { oauthCredentialFingerprint, type resolveRefreshAwareKimchiAuth } from "./refresh-aware-credential.js"

const { config, renew } = vi.hoisted(() => ({
	config: { key: "" },
	renew: vi.fn(),
}))
vi.mock("../config.js", async (original) => ({
	...(await original<typeof import("../config.js")>()),
	resolveEffectiveApiKey: () => config.key,
	resolveEndpoints: () => ({ platformApiUrl: "https://platform.test" }),
}))
vi.mock("./refresh-aware-credential.js", async (original) => ({
	...(await original<typeof import("./refresh-aware-credential.js")>()),
	resolveRefreshAwareKimchiAuth: renew,
}))

function fixture() {
	const agentDir = mkdtempSync(join(tmpdir(), "org-policy-lifecycle-"))
	const lifecycle = new OrgPolicyLifecycle(
		{ agentDir, cwd: agentDir, cachePath: join(agentDir, "policy.json") },
		vi.fn(),
	)
	return { lifecycle, agentDir, cleanup: () => rmSync(agentDir, { recursive: true, force: true }) }
}

afterEach(() => {
	vi.unstubAllGlobals()
	renew.mockReset()
	config.key = ""
	resetOrgPolicyForTests()
})

describe("org policy credential lifecycle", () => {
	it("does not renew expired OAuth for informational startup", async () => {
		const { lifecycle, agentDir, cleanup } = fixture()
		try {
			writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({
					"kimchi-dev": { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1, orgId: "chosen" },
				}),
			)
			const fetch = vi.fn<typeof globalThis.fetch>()
			vi.stubGlobal("fetch", fetch)
			await expect(lifecycle.startup({ renewOAuth: false })).resolves.toBeUndefined()
			expect(renew).not.toHaveBeenCalled()
			expect(fetch).not.toHaveBeenCalled()
			expect(getOrgPolicyStatus()).toMatchObject({ kind: "unavailable", reason: "oauth-refresh", orgId: "chosen" })
		} finally {
			cleanup()
		}
	})

	it("waits for durable SSO renewal and passes the same preflight back to catalog discovery", async () => {
		const { lifecycle, agentDir, cleanup } = fixture()
		try {
			const authPath = join(agentDir, "auth.json")
			const saved = {
				type: "oauth",
				access: "old-access",
				refresh: "refresh",
				expires: Date.now() - 1,
				orgId: "chosen",
			}
			writeFileSync(authPath, JSON.stringify({ "kimchi-dev": saved }))
			const renewed = { ...saved, access: "replacement", expires: Date.now() + 3_600_000 }
			const result = { credential: renewed, refreshed: true, previousAccessToken: saved.access }
			renew.mockImplementation(async () => {
				writeFileSync(authPath, JSON.stringify({ "kimchi-dev": renewed }))
				return result
			})
			const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ settings: {} }))
			vi.stubGlobal("fetch", fetch)
			expect(await lifecycle.startup()).toEqual({
				authPath,
				fingerprint: oauthCredentialFingerprint(renewed),
				resolution: result,
			})
			expect(renew).toHaveBeenCalledOnce()
			expect(fetch).toHaveBeenCalledExactlyOnceWith(
				"https://platform.test/ai-optimizer/v1beta/organizations/chosen/settings:resolve",
				expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer replacement" }) }),
			)
			expect(getOrgPolicyStatus()).toMatchObject({ kind: "fresh", orgId: "chosen" })
		} finally {
			cleanup()
		}
	})

	it("preserves reporting identity when credential export rotates both tokens before overlapping admissions", async () => {
		const { resolveRefreshAwareKimchiAuth: realResolve } = await vi.importActual<{
			resolveRefreshAwareKimchiAuth: typeof resolveRefreshAwareKimchiAuth
		}>("./refresh-aware-credential.js")
		const { lifecycle, agentDir, cleanup } = fixture()
		const authPath = join(agentDir, "auth.json")
		const modelsPath = join(agentDir, "models.json")
		const configPath = join(agentDir, "config.json")
		const persist = (access: string, refresh: string, expires: number) => {
			writeFileSync(
				authPath,
				JSON.stringify({ "kimchi-dev": { type: "oauth", access, refresh, expires, orgId: "chosen" } }),
				{ mode: 0o600 },
			)
		}
		try {
			vi.stubEnv("KIMCHI_API_KEY", undefined)
			writeFileSync(
				modelsPath,
				JSON.stringify({ providers: { "kimchi-dev": { baseUrl: "https://platform.test/v1" } } }),
			)
			writeFileSync(configPath, "{}", { mode: 0o600 })
			const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ settings: {} }))
			vi.stubGlobal("fetch", fetch)
			persist("initial-bearer", "initial-refresh", Date.now() + 60_000)
			await lifecycle.refresh()
			const revision = getOrgReportingRevision()
			const deps = fakeOAuthDeps((credential) => ({
				...credential,
				access: "renewed-bearer",
				refresh: "renewed-refresh",
				expires: Date.now() + 3_600_000,
			}))
			// Admission starts after canonical persistence but before export
			// finishes, just as it can before a prompt's provider fan-out settles.
			renew.mockImplementation(async (...args: Parameters<typeof realResolve>) => {
				const resolution = await realResolve(...args)
				await Promise.all([lifecycle.refresh({ onlyIfChanged: true }), lifecycle.refresh({ onlyIfChanged: true })])
				return resolution
			})
			await expect(handleSsoCredential(deps, { authPath, modelsPath, configPath })).resolves.toMatchObject({
				credential: "renewed-bearer",
			})
			expect(deps.refreshCalls).toHaveLength(1)
			expect(fetch).toHaveBeenCalledTimes(2)
			expect(getOrgReportingRevision()).toBe(revision)
			await lifecycle.refresh({ failure: "oauth-refresh" })
			await lifecycle.refresh({ onlyIfChanged: true })
			expect(getOrgReportingRevision()).toBe(revision)
			persist("different-bearer", "different-refresh", Date.now() + 3_600_000)
			await lifecycle.refresh({ onlyIfChanged: true })
			expect(getOrgReportingRevision()).toBeGreaterThan(revision)
		} finally {
			vi.unstubAllEnvs()
			cleanup()
		}
	})

	it("reads an externally changed effective key at admission and does no HTTP when unchanged", async () => {
		const { lifecycle, cleanup } = fixture()
		try {
			const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
				const key = new Headers(init?.headers).get("Authorization")
				if (String(url).endsWith(":verify"))
					return Response.json({ organizationId: key === "Bearer first" ? "first-org" : "second-org" })
				return Response.json({
					settings: {
						kimchiUsageReporting:
							key === "Bearer first" ? "KIMCHI_USAGE_REPORTING_FORCE_ON" : "KIMCHI_USAGE_REPORTING_FORCE_OFF",
					},
				})
			})
			vi.stubGlobal("fetch", fetch)
			await lifecycle.startup()
			expect(fetch).not.toHaveBeenCalled()
			config.key = "first"
			await lifecycle.refresh()
			await lifecycle.refresh({ onlyIfChanged: true })
			expect(fetch).toHaveBeenCalledTimes(2)
			expect(getOrgPolicy()?.usageReporting).toBe("FORCE_ON")
			config.key = "second"
			await Promise.all([lifecycle.refresh({ onlyIfChanged: true }), lifecycle.refresh({ onlyIfChanged: true })])
			expect(fetch).toHaveBeenCalledTimes(4)
			expect(getOrgPolicyStatus()).toMatchObject({ kind: "fresh", orgId: "second-org" })
			expect(getOrgPolicy()?.usageReporting).toBe("FORCE_OFF")
		} finally {
			cleanup()
		}
	})
})
