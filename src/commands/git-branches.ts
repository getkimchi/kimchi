import { execFileSync } from "node:child_process"
import { basename } from "node:path"
import { displayBranch } from "../extensions/remote-workspace-prototype-context.js"
import { MOCK_GIT_BRANCHES, MOCK_GIT_ORIGIN, mockFolder } from "../extensions/remote-workspace-prototype-folder.js"
import { getGitRemoteUrl, isGitRepo } from "../extensions/teleport/preflight/git.js"

export interface LocalBranches {
	/** Local branches, current one first, the rest alphabetical. Empty outside a git repo. */
	branches: string[]
	/** Checked-out branch; undefined on a detached HEAD or outside a git repo. */
	current: string | undefined
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 5_000,
	}).trim()
}

/** Branches "seen in the folder": local branches only, never remote-tracking ones. */
export function listLocalBranches(cwd: string): LocalBranches {
	try {
		const all = git(cwd, ["branch", "--format=%(refname:short)"])
			.split("\n")
			.map((line) => line.trim())
			// A detached HEAD shows up as "(HEAD detached at …)"; it is not a branch to pick.
			.filter((line) => line.length > 0 && !line.startsWith("("))
		const current = git(cwd, ["branch", "--show-current"]) || undefined
		const rest = all.filter((name) => name !== current).sort((a, b) => a.localeCompare(b))
		return { branches: current && all.includes(current) ? [current, ...rest] : rest, current }
	} catch {
		return { branches: [], current: undefined }
	}
}

/**
 * What a Remote session gets from the current folder. Nothing is ever copied from the laptop:
 * - `repo`: a git repo with an `origin` remote. That repository is cloned on the workspace.
 * - `empty`: not a git folder. Nothing is cloned or copied; the session starts in an empty folder
 *   named after the local one as `~/sandbox/kimchi/<name>` (nested under the sandbox home).
 * - `home`: a git repo without an `origin`. Nothing is cloned or copied; the session starts in
 *   the workspace's home folder (`~/sandbox`).
 */
export type RemoteFolderPlan =
	| { kind: "repo"; originUrl: string; branches: string[]; current: string | undefined }
	| { kind: "empty"; folder: string }
	| { kind: "home"; reason: "no-origin" }

/** Same test the real clone path applies (isGitRepo + origin), so the prototype never promises more than it can do. */
export function planRemoteFolder(cwd: string): RemoteFolderPlan {
	// The demo host can pretend the folder is, or is not, a git repo (see remote-workspace-prototype-folder.ts).
	const pretend = mockFolder()
	if (pretend === "not-git") return { kind: "empty", folder: basename(cwd) }
	if (pretend === "git") {
		const real = listLocalBranches(cwd)
		const branches = real.branches.length > 0 ? real.branches : [...MOCK_GIT_BRANCHES]
		return { kind: "repo", originUrl: MOCK_GIT_ORIGIN, branches, current: real.current ?? branches[0] }
	}
	if (!isGitRepo(cwd)) return { kind: "empty", folder: basename(cwd) }
	const originUrl = getGitRemoteUrl(cwd)
	if (!originUrl) return { kind: "home", reason: "no-origin" }
	const { branches, current } = listLocalBranches(cwd)
	return { kind: "repo", originUrl, branches, current }
}

/** User home on the workspace. Cloned repos live directly under this (`~/shop`). */
export const WORKSPACE_USER_HOME = "~"

/**
 * Where a Remote session starts when there is no repo to clone (home-folder start).
 * The home folder itself is named `sandbox`.
 */
export const WORKSPACE_HOME_FOLDER = `${WORKSPACE_USER_HOME}/sandbox`

/** Nested path under the sandbox home for an empty-folder start from a non-git project folder. */
export const EMPTY_FOLDER_DIR = "sandbox/kimchi"

/** Safe single path segment from a local folder name. */
function sandboxFolderSegment(folder: string): string {
	return (
		folder
			.replace(/[^A-Za-z0-9._-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "folder"
	)
}

/** The empty folder a not-a-git-folder start runs in, e.g. "~/sandbox/kimchi/notes". */
export function emptyFolderLabel(folder: string): string {
	return `${WORKSPACE_USER_HOME}/${EMPTY_FOLDER_DIR}/${sandboxFolderSegment(folder)}`
}

/** The clear message for the not-a-git-folder case: an empty folder named after theirs, nothing copied. */
export function emptyFolderMessage(folder: string): string {
	return `This isn't a git folder, so there's no repository to bring to the workspace. Nothing from your computer is copied. The session will start in an empty folder (${emptyFolderLabel(folder)}).`
}

/** The clear message for the home-folder case. Names the reason, so it never reads like an error. */
export function homeFolderMessage(): string {
	const why = "This git folder has no remote (origin), so there's no repository to bring to the workspace."
	return `${why} Nothing from your computer is copied. The session will start in the workspace's home folder (${WORKSPACE_HOME_FOLDER}).`
}

/** Label for a branch in a picker; marks the checked-out one. */
export function branchLabel(name: string, current: string | undefined): string {
	const shown = displayBranch(name)
	return name === current ? `${shown} (current)` : shown
}

/**
 * Pick the real branch behind the label a picker returned. Labels are display text, so go back to the
 * list of real names instead of parsing the label.
 */
export function branchFromLabel(label: string, branches: string[], current: string | undefined): string | undefined {
	return branches.find((branch) => branchLabel(branch, current) === label)
}
