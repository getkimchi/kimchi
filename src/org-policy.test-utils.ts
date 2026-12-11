// Test-only seeding for the org-policy holder.
//
// Lives outside src/org-policy.ts so the production module carries no
// test-only mutators: this module is a leaf that only *.test.ts files import,
// so it never enters the production bundle and an import from production code
// would be visible in review. Seeding goes through the public initOrgPolicy
// cache-hit path — the same validation the real fetch pipeline uses — instead
// of mutating the holder directly.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { OrgPolicy } from "./api/org-settings.js"
import { initOrgPolicy } from "./org-policy.js"

const endpoint = "https://policy.test"
const seedKey = { source: "api-key", token: "org-policy-seed-key" } as const

/** Seed the holder through the real request/commit path without using home or network. */
export async function setOrgPolicyForTests(policy: OrgPolicy | undefined): Promise<void> {
	if (!policy) {
		await initOrgPolicy({ source: "none", token: "" }, { endpoint })
		return
	}
	const dir = mkdtempSync(join(tmpdir(), "org-policy-seed-"))
	try {
		const fetch: typeof globalThis.fetch = async (url) => {
			if (String(url).endsWith("api-keys:verify")) return Response.json({ organizationId: "test-org" })
			return Response.json({
				settings: {
					kimchiAllowedPermissionModes: policy.allowedPermissionModes && {
						...policy.allowedPermissionModes,
						defaultMode: policy.allowedPermissionModes.default,
					},
					kimchiUsageReporting: policy.usageReporting && `KIMCHI_USAGE_REPORTING_${policy.usageReporting}`,
					kimchiResources:
						policy.resources &&
						Object.fromEntries(
							Object.entries(policy.resources).map(([key, value]) => [key, `KIMCHI_RESOURCE_POLICY_${value}`]),
						),
					kimchiRedaction: policy.redaction,
				},
			})
		}
		await initOrgPolicy(seedKey, { endpoint, cachePath: join(dir, "org-policy.json"), fetch })
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}
