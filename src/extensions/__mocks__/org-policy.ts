import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import { type AllowedPermissionModes, fetchOrgPolicy } from "../../api/org-settings.js"
import { initOrgPolicy } from "../../org-policy.js"

/**
 * Install a policy in the startup holder through the public API (mocked fetch,
 * throwaway cache file — never the real ~/.config one — removed once the policy
 * is installed). The test file must
 * `vi.mock("../../api/org-settings.js", () => ({ fetchOrgPolicy: vi.fn() }))`
 * first; pair with `resetOrgPolicyForTests()` in afterEach.
 */
export async function seedOrgPolicy(modes: AllowedPermissionModes | undefined): Promise<void> {
	vi.mocked(fetchOrgPolicy).mockResolvedValue({
		kind: "policy",
		orgId: "org-policy-test",
		policy: { allowedPermissionModes: modes },
	})
	const cacheDir = mkdtempSync(join(tmpdir(), "org-policy-test-"))
	try {
		await initOrgPolicy(
			{ source: "api-key", token: "key" },
			{ endpoint: "https://policy.test", cachePath: join(cacheDir, "org-policy.json") },
		)
	} finally {
		rmSync(cacheDir, { recursive: true, force: true })
	}
}
