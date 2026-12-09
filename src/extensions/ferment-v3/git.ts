import { execFile } from "node:child_process"

export const GIT_TIMEOUT_MS = 2000

/** A signal that never fires, for lookups that nothing cancels. */
export const NEVER_ABORTED: AbortSignal = new AbortController().signal

/** The deadline for resolving a run's checkout or branch, counted from now. */
export function lookupDeadline(): number {
	return Date.now() + GIT_TIMEOUT_MS
}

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
