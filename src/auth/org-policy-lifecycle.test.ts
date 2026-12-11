import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getOrgPolicy, getOrgPolicyStatus, getOrgReportingRevision, resetOrgPolicyForTests } from "../org-policy.js"
import { OrgPolicyLifecycle } from "./org-policy-lifecycle.js"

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
			expect(await lifecycle.startup()).toEqual({ resolution: result })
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

	it("keeps reporting identity across confirmed rotation and a subsequent same-bearer recheck", async () => {
		const { lifecycle, agentDir, cleanup } = fixture()
		const authPath = join(agentDir, "auth.json")
		const persist = (access: string, refresh: string) => {
			writeFileSync(
				authPath,
				JSON.stringify({
					"kimchi-dev": { type: "oauth", access, refresh, expires: Date.now() + 3_600_000, orgId: "chosen" },
				}),
			)
		}
		try {
			vi.stubGlobal(
				"fetch",
				vi.fn(async () => Response.json({ settings: {} })),
			)
			persist("initial-bearer", "initial-refresh")
			await lifecycle.refresh()
			const revision = getOrgReportingRevision()
			persist("renewed-bearer", "renewed-refresh")
			await lifecycle.refresh({ rotation: { previousAccessToken: "initial-bearer", accessToken: "renewed-bearer" } })
			expect(getOrgReportingRevision()).toBe(revision)
			await lifecycle.refresh({ failure: "oauth-refresh" })
			await lifecycle.refresh({ onlyIfChanged: true })
			expect(getOrgReportingRevision()).toBe(revision)
			persist("different-bearer", "different-refresh")
			await lifecycle.refresh({ onlyIfChanged: true })
			expect(getOrgReportingRevision()).toBeGreaterThan(revision)
		} finally {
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
