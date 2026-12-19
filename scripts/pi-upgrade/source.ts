/**
 * What a verify or live run tested: commit, content and the master commit it is based on. Evidence
 * compares it with the branch as it is now, so a rebase or a later change cannot keep old results.
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface SourceStamp {
	commit: string
	/** Git tree of the working copy, uncommitted files included. */
	tree: string
	/** Merge base with origin/master. */
	base: string
}

/** Written after the checks by the upgrade flow itself (lock, decisions) or never executed. */
const NOT_TESTED = [":(exclude)scripts/pi-upgrade/**", ":(exclude)docs/**", ":(exclude,glob)**/*.md"]

function git(repoRoot: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
	return execFileSync("git", args, { cwd: repoRoot, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
}

/** Writes the working copy as a git tree through a throwaway index; the real index is untouched. */
function workingTree(repoRoot: string): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-upgrade-index-"))
	try {
		const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") }
		git(repoRoot, ["read-tree", "HEAD"], env)
		git(repoRoot, ["add", "-A"], env)
		return git(repoRoot, ["write-tree"], env)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

export function stampSource(repoRoot: string): SourceStamp {
	return {
		commit: git(repoRoot, ["rev-parse", "HEAD"]),
		tree: workingTree(repoRoot),
		base: git(repoRoot, ["merge-base", "HEAD", "origin/master"]),
	}
}

/** Files that differ between the stamped content and the working copy now. */
export function changedSince(repoRoot: string, stamp: SourceStamp): string[] {
	try {
		git(repoRoot, ["cat-file", "-e", `${stamp.tree}^{tree}`])
	} catch {
		return ["(tested tree is no longer in this repository)"]
	}
	const out = git(repoRoot, ["diff", "--name-only", stamp.tree, workingTree(repoRoot), "--", ".", ...NOT_TESTED])
	return out ? out.split("\n") : []
}

/** Commits on origin/master that the branch does not contain yet. */
export function commitsBehindMaster(repoRoot: string): number {
	return Number(git(repoRoot, ["rev-list", "--count", "HEAD..origin/master"]))
}
