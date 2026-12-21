import { AsyncLocalStorage } from "node:async_hooks"
import { spawn } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileNoTerminal } from "../../utils/no-terminal-process.js"
import { ReviewTargetError } from "./types.js"

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024
const GIT_TIMEOUT_MS = 120_000
/** Disable the numeric subprocess timeout without disabling cancellation by signal. */
export const GIT_NO_TIMEOUT = 0
/** Fresh bound for cleanup that must outlive an aborted review, not for live Git work. */
export const REVIEW_CLEANUP_GIT_TIMEOUT_MS = 10 * 60_000
export const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
interface ReviewFetchAuthorization {
	authorized: boolean
	config?: readonly string[]
	env?: NodeJS.ProcessEnv
}

const resolutionFetchAuthorization = new AsyncLocalStorage<ReviewFetchAuthorization>()

/** Keep network authorization and provider-scoped credentials local to one resolution. */
export function withReviewTargetFetchAuthorization<T>(
	authorized: boolean,
	operation: () => T,
	authentication: Pick<GitRunOptions, "config" | "env"> = {},
): T {
	const inherited = resolutionFetchAuthorization.getStore()
	if (authentication.config === undefined && authentication.env === undefined && inherited) return operation()
	return resolutionFetchAuthorization.run({ authorized, ...authentication }, operation)
}

function lazyFetchAllowed(explicit: boolean | undefined): boolean {
	return explicit ?? resolutionFetchAuthorization.getStore()?.authorized ?? false
}

type GitProcessError = Error & { code?: number | string; killed?: boolean }

interface RawGitResult {
	stdout: Buffer
	stderr: Buffer
	failure?: GitProcessError
	timedOut?: boolean
}

export interface GitRunOptions {
	input?: Buffer | string
	env?: NodeJS.ProcessEnv
	signal?: AbortSignal
	allowFailure?: boolean
	/** Per-command timeout in milliseconds; 0 disables the numeric timeout, but not signal cancellation. */
	timeout?: number
	/** Additional `git -c` key/value pairs; values are never written to repository config. */
	config?: readonly string[]
	/** Per-command override; resolution-scoped authorization normally supplies this. */
	lazyFetch?: boolean
	/** On POSIX, own a process group and stop all checkout writers when the signal aborts. */
	processGroup?: "owned"
}

/** Fresh, consistently paired signal and numeric timeout for post-cancellation cleanup Git commands. */
export function reviewCleanupGitOptions(): Pick<GitRunOptions, "signal" | "timeout"> {
	return {
		signal: AbortSignal.timeout(REVIEW_CLEANUP_GIT_TIMEOUT_MS),
		timeout: REVIEW_CLEANUP_GIT_TIMEOUT_MS,
	}
}

export interface GitResult {
	stdout: Buffer
	exitCode: number
	stderr: string
	failure?: GitProcessError
	timedOut?: boolean
}

function sanitizeGitStderr(stderr: string): string {
	const progress = /^(?:remote:\s+)?[A-Za-z][A-Za-z ]*:\s*\d{1,3}%\s+\(\d+\/\d+\)/
	return stderr
		.split(/[\r\n]/)
		.map((line) => line.trim())
		.filter((line) => line && !progress.test(line))
		.join("\n")
}

export class GitCommandError extends Error {
	constructor(
		readonly args: readonly string[],
		readonly exitCode: number | undefined,
		readonly stderr: string,
		options?: { cause?: unknown; detail?: string },
	) {
		const detail = sanitizeGitStderr(options?.detail ?? stderr)
		super(`git ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`, { cause: options?.cause })
	}
}

export class GitProcessGroupCleanupError extends Error {
	constructor(readonly processGroupId: number) {
		super(`Git checkout process group ${processGroupId} did not exit within the post-cancellation cleanup bound.`)
	}
}

function missingObjectOutput(value: string): boolean {
	return /missing (?:blob|tree|commit|object)|unable to read (?:tree )?[0-9a-f]{7,64}|could not fetch .+ from promisor remote|object not found|no such object/i.test(
		value,
	)
}

function exitCode(failure: GitProcessError | undefined): number {
	return typeof failure?.code === "number" ? failure.code : failure ? 1 : 0
}

/** Turn a failed result back into the error that permissive callers must not mistake for absence. */
export function gitResultError(args: readonly string[], result: GitResult, lazyFetch?: boolean): Error {
	const diagnostic =
		sanitizeGitStderr(result.stderr) || sanitizeGitStderr(result.failure?.message ?? "") || "unknown Git failure"
	const detail = result.timedOut ? `Git command timed out. ${diagnostic}` : diagnostic
	if (!lazyFetchAllowed(lazyFetch) && missingObjectOutput(detail)) {
		return new ReviewTargetError(
			"missing_object",
			`${detail}. An object is unavailable locally and lazy fetching is disabled. Make the promisor reachable and retry with --fetch.`,
		)
	}
	return new GitCommandError(args, exitCode(result.failure), result.stderr, { cause: result.failure, detail })
}

function finished(raw: RawGitResult): GitResult {
	return {
		stdout: raw.stdout,
		stderr: raw.stderr.toString("utf8"),
		exitCode: exitCode(raw.failure),
		...(raw.failure ? { failure: raw.failure } : {}),
		...(raw.timedOut ? { timedOut: true } : {}),
	}
}

async function awaitOwnedProcessGroupExit(processGroupId: number): Promise<void> {
	const deadline = Date.now() + REVIEW_CLEANUP_GIT_TIMEOUT_MS
	for (;;) {
		try {
			process.kill(-processGroupId, 0)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return
		}
		if (Date.now() >= deadline) throw new GitProcessGroupCleanupError(processGroupId)
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
}

function runOwnedRaw(
	commandArgs: readonly string[],
	env: NodeJS.ProcessEnv,
	options: GitRunOptions,
): Promise<RawGitResult> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", commandArgs, {
			env,
			signal: options.signal,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		})
		const processGroupId = child.pid
		const stdout: Buffer[] = []
		const stderr: Buffer[] = []
		let failure: GitProcessError | undefined
		let timedOut = false
		let outputBytes = 0
		let timer: NodeJS.Timeout | undefined
		const stop = () => {
			if (processGroupId === undefined) return
			try {
				process.kill(-processGroupId, "SIGTERM")
			} catch {
				// A concurrently exiting group is drained by the close handler below.
			}
		}
		options.signal?.addEventListener("abort", stop, { once: true })
		const timeoutMs = options.timeout ?? GIT_TIMEOUT_MS
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true
				failure = Object.assign(new Error(`Git command timed out after ${timeoutMs}ms`), {
					killed: true,
				})
				stop()
			}, timeoutMs)
		}
		const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
			chunks.push(chunk)
			outputBytes += chunk.byteLength
			if (outputBytes > MAX_GIT_OUTPUT_BYTES && !failure) {
				failure = Object.assign(new Error("Git command output exceeded the maximum buffer size."), {
					code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
				})
				stop()
			}
		}
		child.stdout.on("data", collect(stdout))
		child.stderr.on("data", collect(stderr))
		child.once("error", (error) => {
			failure ??= error as GitProcessError
		})
		child.once("close", (code, signal) => {
			if (timer) clearTimeout(timer)
			options.signal?.removeEventListener("abort", stop)
			if (!failure && (code !== 0 || signal !== null)) {
				failure = Object.assign(
					new Error(signal ? `Git process received ${signal}.` : `Git process exited with ${code}.`),
					{
						code: code ?? signal ?? 1,
						killed: signal !== null,
					},
				)
			}
			const result = {
				stdout: Buffer.concat(stdout),
				stderr: Buffer.concat(stderr),
				...(failure ? { failure } : {}),
				...(timedOut && !options.signal?.aborted ? { timedOut: true } : {}),
			}
			if (processGroupId === undefined) {
				resolve(result)
				return
			}
			void awaitOwnedProcessGroupExit(processGroupId).then(
				() => resolve(result),
				(error) => reject(error),
			)
		})
		child.stdin.on("error", () => {})
		child.stdin.end(options.input)
	})
}

function runRaw(
	cwd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	hooksDir: string,
	extraConfig: readonly string[],
	options: GitRunOptions,
): Promise<RawGitResult> {
	const commandArgs = [
		"-c",
		"core.fsmonitor=false",
		"-c",
		`core.hooksPath=${hooksDir}`,
		...extraConfig,
		"-C",
		cwd,
		...args,
	]
	if (options.processGroup === "owned" && process.platform !== "win32") {
		return runOwnedRaw(commandArgs, env, options)
	}
	return new Promise((resolve) => {
		const child = execFileNoTerminal(
			"git",
			commandArgs,
			{
				encoding: "buffer",
				timeout: options.timeout ?? GIT_TIMEOUT_MS,
				maxBuffer: MAX_GIT_OUTPUT_BYTES,
				env,
				signal: options.signal,
			},
			(error, stdout, stderr) => {
				const failure = error as GitProcessError | null
				const timedOut = failure?.killed === true && !options.signal?.aborted
				resolve({
					stdout,
					stderr,
					...(failure ? { failure } : {}),
					...(timedOut ? { timedOut: true } : {}),
				})
			},
		)
		child.stdin?.on("error", () => {})
		child.stdin?.end(options.input)
	})
}

export function parseConfiguredFilterDrivers(output: Buffer): Set<string> {
	const drivers = new Set<string>()
	for (const key of output.toString("utf8").split("\0")) {
		if (!key.startsWith("filter.")) continue
		const suffix = key.lastIndexOf(".")
		if (suffix <= "filter.".length) continue
		const capability = key.slice(suffix + 1)
		if (capability === "clean" || capability === "smudge" || capability === "process") {
			drivers.add(key.slice("filter.".length, suffix))
		}
	}
	return drivers
}

function filterOverrides(output: Buffer): string[] {
	return [...parseConfiguredFilterDrivers(output)]
		.sort()
		.flatMap((driver) => [
			"-c",
			`filter.${driver}.clean=`,
			"-c",
			`filter.${driver}.smudge=`,
			"-c",
			`filter.${driver}.process=`,
			"-c",
			`filter.${driver}.required=false`,
		])
}

/** Run Git with process-owned empty hooks, disabled configured content filters, and no implicit object fetching. */
export async function gitBytes(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_OPTIONAL_LOCKS: "0",
		// No call relies on glob expansion, including stdin pathspec files.
		GIT_LITERAL_PATHSPECS: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_PAGER: "cat",
		LC_ALL: "C",
	}
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	])
		delete env[key]
	if (!lazyFetchAllowed(options.lazyFetch)) env.GIT_NO_LAZY_FETCH = "1"
	else env.GIT_NO_LAZY_FETCH = undefined
	Object.assign(env, resolutionFetchAuthorization.getStore()?.env)
	Object.assign(env, options.env)

	const hooksDir = await mkdtemp(join(tmpdir(), "kimchi-review-no-hooks-"))
	try {
		// Config inspection cannot invoke hooks or content conversion. Discover driver
		// names so actual commands override every configured executable with an empty,
		// pass-through value instead of running it, even if a call site forgets preflight.
		const filters = await runRaw(
			cwd,
			["config", "--name-only", "--null", "--get-regexp", "^filter\\."],
			env,
			hooksDir,
			[],
			{ ...options, input: undefined, allowFailure: true },
		)
		if (filters.failure && filters.failure.code !== 1) {
			const result = finished(filters)
			if (!options.allowFailure) throw gitResultError(args, result, options.lazyFetch)
			return result
		}
		const raw = await runRaw(
			cwd,
			args,
			env,
			hooksDir,
			[
				...[...(resolutionFetchAuthorization.getStore()?.config ?? []), ...(options.config ?? [])].flatMap((value) => [
					"-c",
					value,
				]),
				...filterOverrides(filters.stdout),
			],
			options,
		)
		const result = finished(raw)
		if (raw.failure && !options.allowFailure) throw gitResultError(args, result, options.lazyFetch)
		return result
	} finally {
		await rm(hooksDir, { recursive: true, force: true })
	}
}

export async function gitText(cwd: string, args: readonly string[], options: GitRunOptions = {}): Promise<string> {
	return (await gitBytes(cwd, args, options)).stdout.toString("utf8").trimEnd()
}

export async function resolveCommit(cwd: string, ref: string, signal?: AbortSignal): Promise<string> {
	try {
		const value = await gitText(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { signal })
		if (!OBJECT_ID.test(value)) throw new Error("unexpected object ID")
		return value
	} catch (error) {
		if (error instanceof ReviewTargetError && error.code === "missing_object") throw error
		throw new ReviewTargetError("unknown_revision", `Cannot resolve "${ref}" to a commit: ${errorMessage(error)}`)
	}
}

export async function optionalCommit(cwd: string, ref: string, signal?: AbortSignal): Promise<string | undefined> {
	const args = ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`] as const
	const result = await gitBytes(cwd, args, { signal, allowFailure: true })
	if (result.exitCode !== 0) {
		if ((result.failure && typeof result.failure.code !== "number") || missingObjectOutput(result.stderr))
			throw gitResultError(args, result)
		return undefined
	}
	const value = result.stdout.toString("utf8").trim()
	return OBJECT_ID.test(value) ? value : undefined
}

export async function repositoryRoot(cwd: string, signal?: AbortSignal): Promise<string> {
	try {
		const root = await gitText(cwd, ["rev-parse", "--show-toplevel"], { signal })
		if (!root) throw new Error("no worktree root")
		return await realpath(root)
	} catch (error) {
		signal?.throwIfAborted()
		if (error instanceof ReviewTargetError && error.code === "missing_object") throw error
		throw new ReviewTargetError("not_a_worktree", `${cwd} is not inside a Git working tree: ${errorMessage(error)}`)
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}
