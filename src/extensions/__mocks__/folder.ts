import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import { FOLDER_PATH_ENV, type MockFolder } from "../remote-workspace-prototype-folder.js"

/** Pretend the current folder is (or is not) a git repo, as the demo host's sidebar does. Returns a cleanup. */
export function stubFolder(kind: MockFolder): () => void {
	const dir = mkdtempSync(join(tmpdir(), "mock-folder-"))
	const file = join(dir, "folder.json")
	writeFileSync(file, JSON.stringify({ folder: kind }))
	vi.stubEnv(FOLDER_PATH_ENV, file)
	return () => {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
}
