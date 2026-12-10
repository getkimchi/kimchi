import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { vi } from "vitest"
import {
	FOLDER_PATH_ENV,
	type MockFolder,
	START_FOLDER_PATH_ENV,
	type StartFolder,
} from "../remote-workspace-prototype-folder.js"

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

/** Set the prototype's "Remote starts in" option (project folder or home folder). Returns a cleanup. */
export function stubStartFolder(kind: StartFolder): () => void {
	const dir = mkdtempSync(join(tmpdir(), "mock-start-folder-"))
	const file = join(dir, "startfolder.json")
	writeFileSync(file, JSON.stringify({ startFolder: kind }))
	vi.stubEnv(START_FOLDER_PATH_ENV, file)
	return () => {
		vi.unstubAllEnvs()
		rmSync(dir, { recursive: true, force: true })
	}
}
