import { execFile } from "node:child_process"

const GIT_TIMEOUT_MS = 2000

export function git(cwd: string, args: string[], signal: AbortSignal | undefined): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, signal, timeout: GIT_TIMEOUT_MS, encoding: "utf8" }, (error, stdout) => {
			if (error) reject(error)
			else resolve(stdout)
		})
	})
}
