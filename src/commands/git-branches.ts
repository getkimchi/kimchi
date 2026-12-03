import { execFileSync } from "node:child_process"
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
 * - `home`: anything else (not a git folder, or a repo without an origin). Nothing is cloned or copied;
 *   the session starts in the workspace's home folder.
 */
export type RemoteFolderPlan =
	| { kind: "repo"; originUrl: string; branches: string[]; current: string | undefined }
	| { kind: "home"; reason: "not-git" | "no-origin" }

/** Same test the real clone path applies (isGitRepo + origin), so the prototype never promises more than it can do. */
export function planRemoteFolder(cwd: string): RemoteFolderPlan {
	// The demo host can pretend the folder is, or is not, a git repo (see remote-workspace-prototype-folder.ts).
	const pretend = mockFolder()
	if (pretend === "not-git") return { kind: "home", reason: "not-git" }
	if (pretend === "git") {
		const real = listLocalBranches(cwd)
		const branches = real.branches.length > 0 ? real.branches : [...MOCK_GIT_BRANCHES]
		return { kind: "repo", originUrl: MOCK_GIT_ORIGIN, branches, current: real.current ?? branches[0] }
	}
	if (!isGitRepo(cwd)) return { kind: "home", reason: "not-git" }
	const originUrl = getGitRemoteUrl(cwd)
	if (!originUrl) return { kind: "home", reason: "no-origin" }
	const { branches, current } = listLocalBranches(cwd)
	return { kind: "repo", originUrl, branches, current }
}

/** Where a Remote session starts when there is no repo to clone. Shown to the user and used in the header. */
export const WORKSPACE_HOME_FOLDER = "~"

/** The clear message for the home-folder case. Names the reason, so it never reads like an error. */
export function homeFolderMessage(reason: "not-git" | "no-origin"): string {
	const why =
		reason === "not-git"
			? "This isn't a git folder, so there's no repository to bring to the workspace."
			: "This git folder has no remote (origin), so there's no repository to bring to the workspace."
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
