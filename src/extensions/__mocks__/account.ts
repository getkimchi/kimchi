import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import { ACCOUNT_PATH_ENV, type AccountWorkspaces } from "../remote-workspace-prototype-account.js"

/**
 * Pretend the signed-in user has the given workspaces for the prototype's mock account. Returns a
 * cleanup function; call it from afterEach (it also restores any env stubs).
 */
export function stubAccount(state: AccountWorkspaces): () => void {
	const dir = mkdtempSync(join(tmpdir(), "mock-account-"))
	const file = join(dir, "account.json")
	writeFileSync(file, JSON.stringify({ workspaces: state }))
	vi.stubEnv(ACCOUNT_PATH_ENV, file)
	return () => {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
}
