import { execFileSync } from "node:child_process"
import { displayBranch } from "../extensions/remote-workspace-prototype-context.js"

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
