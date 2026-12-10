import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/**
 * True when `origin/<branch>` exists in the local clone. Offline: it reads the
 * remote-tracking ref and never fetches, so a branch pushed from elsewhere
 * after the last fetch reads as missing.
 */
export async function isBranchOnOrigin(cwd: string, branch: string, signal?: AbortSignal): Promise<boolean> {
	try {
		await execFileAsync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
			encoding: "utf8",
			signal,
		})
		return true
	} catch {
		return false
	}
}
