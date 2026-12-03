import { existsSync, readFileSync } from "node:fs"

/** Browser host page: file the sidebar uses to pretend the current folder is, or is not, a git repo. */
export const FOLDER_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_FOLDER"

/**
 * - `git`: act as if the folder is a git repo with an origin remote.
 * - `not-git`: act as if the folder is not a git repo.
 */
export type MockFolder = "git" | "not-git"

/** Branches offered when the mock folder is "git" but the real folder has none of its own. */
export const MOCK_GIT_BRANCHES = ["main", "feature/checkout"] as const
export const MOCK_GIT_ORIGIN = "https://github.com/acme/shop.git"

/**
 * Prototype-only override of what kind of folder Kimchi was started in, so a demo can show both cases
 * without moving to another directory. Returns undefined when nothing is set: the real folder is used.
 */
export function mockFolder(filePath = process.env[FOLDER_PATH_ENV]): MockFolder | undefined {
	if (!filePath || !existsSync(filePath)) return undefined
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { folder?: unknown }).folder : undefined
		return value === "git" || value === "not-git" ? value : undefined
	} catch {
		return undefined
	}
}

/** Browser host page: file the sidebar uses to choose where a Remote session starts. */
export const START_FOLDER_PATH_ENV = "KIMCHI_REMOTE_PROTOTYPE_STARTFOLDER"

/**
 * - `project`: start in the project's folder on the workspace (a git repo is cloned and cd'd into).
 * - `home`: start in the workspace's home folder, whatever the local folder is.
 */
export type StartFolder = "project" | "home"

/** Prototype-only setting. Defaults to `project`, the behaviour that needs the git questions. */
export function startFolder(filePath = process.env[START_FOLDER_PATH_ENV]): StartFolder {
	if (!filePath || !existsSync(filePath)) return "project"
	try {
		const data: unknown = JSON.parse(readFileSync(filePath, "utf8"))
		const value = data && typeof data === "object" ? (data as { startFolder?: unknown }).startFolder : undefined
		return value === "home" ? "home" : "project"
	} catch {
		return "project"
	}
}
