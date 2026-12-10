import { execFile } from "node:child_process"

export const GIT_TIMEOUT_MS = 2000

export function git(
	cwd: string,
	args: string[],
	signal: AbortSignal | undefined,
	options?: { timeout?: number; maxBuffer?: number },
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{ cwd, signal, timeout: options?.timeout ?? GIT_TIMEOUT_MS, maxBuffer: options?.maxBuffer, encoding: "utf8" },
			(error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			},
		)
	})
}
