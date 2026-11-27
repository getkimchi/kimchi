import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path"
import type { ReviewEnvironmentSettings } from "./environment.js"
import type { ReviewNetworkBoundary } from "./network-boundary.js"
import { REVIEW_PREPARATION_ID_ENV, withPreparationDescendantCleanup } from "./preparation-process.js"
import type { ReviewWorktree } from "./types.js"

export const REVIEW_ENVIRONMENT_LOCATE_TIMEOUT_MS = 5_000
const LOCATE_OUTPUT_LIMIT = 4096

export interface ReviewEnvironmentExecutableIdentity {
	path: string
	mtimeMs: number
	size: number
}

export interface ReviewEnvironmentLocateResult {
	path: string
	executable: ReviewEnvironmentExecutableIdentity
}

interface LocateExecuteOptions {
	cwd: string
	env: NodeJS.ProcessEnv
	timeout: number
	maxBuffer: number
	pidFile?: string
	signal?: AbortSignal
}

export interface ReviewEnvironmentLocateOptions {
	argv: readonly string[]
	baseWorktree: ReviewWorktree
	repository: string
	protectedPaths?: readonly string[]
	settings: ReviewEnvironmentSettings
	boundary?: ReviewNetworkBoundary
	baseEnv?: NodeJS.ProcessEnv
	timeoutMs?: number
	signal?: AbortSignal
	execute?: (
		executable: string,
		args: readonly string[],
		options: LocateExecuteOptions,
	) => Promise<{ stdout: string; stderr: string }>
}

function contained(parent: string, candidate: string): boolean {
	const remainder = relative(parent, candidate)
	return remainder === "" || (!remainder.startsWith("..") && !isAbsolute(remainder))
}

function outsideProtected(candidate: string, protectedPaths: readonly string[]): boolean {
	return protectedPaths.every(
		(protectedPath) => !contained(protectedPath, candidate) && !contained(candidate, protectedPath),
	)
}

function trustedPath(settings: ReviewEnvironmentSettings, baseEnv: NodeJS.ProcessEnv): string {
	return [...settings.toolchains.flatMap((toolchain) => toolchain.bin), ...(baseEnv.PATH ? [baseEnv.PATH] : [])].join(
		delimiter,
	)
}

function locateEnvironment(
	realHome: string,
	path: string,
	temporary: string,
	base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {
		HOME: realHome,
		PATH: path,
		TMPDIR: temporary,
		TMP: temporary,
		TEMP: temporary,
	}
	for (const [name, value] of Object.entries(base)) {
		if (
			value !== undefined &&
			!value.includes("\0") &&
			(name === "TERM" || name === "LANG" || name.startsWith("LC_"))
		) {
			environment[name] = value
		}
	}
	return environment
}

async function canonicalProtectedPaths(paths: readonly string[]): Promise<string[]> {
	return Promise.all(paths.map(async (path) => realpath(path).catch(() => resolve(path))))
}

async function trustedDirectories(
	settings: ReviewEnvironmentSettings,
	baseEnv: NodeJS.ProcessEnv,
	protectedPaths: readonly string[],
): Promise<string[]> {
	const result: string[] = []
	for (const entry of trustedPath(settings, baseEnv).split(delimiter).filter(Boolean)) {
		if (!isAbsolute(entry)) continue
		const canonical = await realpath(entry).catch(() => undefined)
		if (!canonical || !(await stat(canonical)).isDirectory()) continue
		if (!outsideProtected(canonical, protectedPaths)) {
			throw new Error(`Trusted PATH directory ${canonical} overlaps a protected review root.`)
		}
		if (!result.includes(canonical)) result.push(canonical)
	}
	return result
}

async function canonicalExecutable(
	path: string,
	trustedDirectoryPaths: readonly string[],
	protectedPaths: readonly string[],
): Promise<ReviewEnvironmentExecutableIdentity> {
	const suppliedParent = resolve(dirname(path))
	if (!trustedDirectoryPaths.includes(suppliedParent)) {
		throw new Error(`Executable ${path} is not directly inside a trusted PATH directory.`)
	}
	const canonical = await realpath(path)
	const metadata = await stat(canonical)
	if (!metadata.isFile()) throw new Error(`Located executable ${canonical} is not a regular file.`)
	await access(canonical, constants.X_OK)
	if (!outsideProtected(canonical, protectedPaths)) {
		throw new Error(`Executable ${canonical} resolves inside a protected review root.`)
	}
	return { path: canonical, mtimeMs: metadata.mtimeMs, size: metadata.size }
}

export async function resolveReviewEnvironmentExecutable(
	argv0: string,
	settings: ReviewEnvironmentSettings,
	repository: string,
	checkoutPath: string,
	additionalProtectedPaths: readonly string[] = [],
	baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<ReviewEnvironmentExecutableIdentity> {
	if (!argv0 || argv0.includes("\0")) throw new Error("Locate executable must be a non-empty argv entry.")
	const protectedPaths = await canonicalProtectedPaths([repository, checkoutPath, ...additionalProtectedPaths])
	const trustedDirectoryPaths = await trustedDirectories(settings, baseEnv, protectedPaths)
	if (isAbsolute(argv0) || /[\\/]/.test(argv0)) {
		return canonicalExecutable(
			isAbsolute(argv0) ? argv0 : resolve(checkoutPath, argv0),
			trustedDirectoryPaths,
			protectedPaths,
		)
	}
	for (const directory of trustedDirectoryPaths) {
		try {
			return await canonicalExecutable(join(directory, argv0), trustedDirectoryPaths, protectedPaths)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "EACCES")
				continue
			throw error
		}
	}
	throw new Error(`Executable ${JSON.stringify(argv0)} was not found in the trusted toolchain PATH.`)
}

async function defaultExecute(
	executable: string,
	args: readonly string[],
	options: LocateExecuteOptions,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolveResult, rejectResult) => {
		const child = execFile(
			executable,
			[...args],
			{
				cwd: options.cwd,
				env: options.env,
				timeout: options.timeout,
				maxBuffer: options.maxBuffer,
				killSignal: "SIGKILL",
				windowsHide: true,
				encoding: "utf8",
				...(options.signal ? { signal: options.signal } : {}),
			},
			(error, stdout, stderr) => {
				if (error) {
					const code = error.code === undefined ? "unknown" : String(error.code)
					rejectResult(
						new Error(`Locate command failed or timed out (code ${code}, signal ${error.signal ?? "none"}).`),
					)
					return
				}
				resolveResult({ stdout, stderr })
			},
		)
		if (options.pidFile && child.pid !== undefined) {
			void writeFile(options.pidFile, String(child.pid), { mode: 0o600 }).catch(rejectResult)
		}
	})
}

function parseLocatedPath(stdout: string, stderr: string): string {
	if (stderr.trim()) throw new Error("Locate command produced stderr instead of exactly one stdout path.")
	const value = stdout.trim()
	if (!value || value.includes("\n") || value.includes("\r") || value.includes("\0") || !isAbsolute(value)) {
		throw new Error("Locate command output must be exactly one absolute path with optional surrounding whitespace.")
	}
	return value
}

/** Execute a locator directly as argv with marker-based descendant containment.
 * Real HOME/config is readable, but only private TMPDIR gets env redirection. */
export async function locateReviewEnvironmentPath(
	options: ReviewEnvironmentLocateOptions,
): Promise<ReviewEnvironmentLocateResult> {
	const { boundary } = options
	options.signal?.throwIfAborted()
	if (!boundary?.wrapArgv || boundary.kind === "unshare-net") {
		throw new Error(
			"No sandbox boundary guarantees both no-network and no writes outside a private locate temp directory.",
		)
	}
	const protectedPaths = [options.repository, options.baseWorktree.path, ...(options.protectedPaths ?? [])]
	const identity = await resolveReviewEnvironmentExecutable(
		options.argv[0] ?? "",
		options.settings,
		options.repository,
		options.baseWorktree.path,
		protectedPaths,
		options.baseEnv,
	)
	const temporary = await mkdtemp(join(tmpdir(), "kimchi-review-locate-"))
	const timeout = new AbortController()
	const timer = setTimeout(
		() => timeout.abort(new Error("Locate command timed out.")),
		Math.min(options.timeoutMs ?? REVIEW_ENVIRONMENT_LOCATE_TIMEOUT_MS, REVIEW_ENVIRONMENT_LOCATE_TIMEOUT_MS),
	)
	timer.unref()
	try {
		const privatePaths = {
			scratchDir: join(temporary, "scratch"),
			buildDir: join(temporary, "build"),
			cacheDir: join(temporary, "cache"),
			homeDir: join(temporary, "home"),
		}
		await Promise.all(Object.values(privatePaths).map((path) => mkdir(path, { recursive: true, mode: 0o700 })))
		const worktree: ReviewWorktree = {
			...options.baseWorktree,
			...privatePaths,
			readOnlyCachePaths: [],
		}
		const base = options.baseEnv ?? process.env
		const realHome = base.HOME || homedir()
		const trusted = await trustedDirectories(options.settings, base, await canonicalProtectedPaths(protectedPaths))
		const systemDirectories = await trustedDirectories(
			{ caches: [], toolchains: [], profiles: { repositories: {} } },
			process.env,
			await canonicalProtectedPaths(protectedPaths),
		)
		const path = [...new Set([...trusted, ...systemDirectories])].join(delimiter)
		const environment = locateEnvironment(realHome, path, privatePaths.scratchDir, base)
		const wrapped = boundary.wrapArgv(worktree, [identity.path, ...options.argv.slice(1)], {
			preparation: true,
			locate: true,
		})
		const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal
		const result = await withPreparationDescendantCleanup({
			pidFile: join(privatePaths.scratchDir, `.locate-${randomUUID()}.pid`),
			signal,
			privatePidNamespace: boundary.preparationPidNamespace === true,
			execute: ({ pidFile, signal: executionSignal, preparationId }) =>
				(options.execute ?? defaultExecute)(wrapped.executable, wrapped.args, {
					cwd: worktree.path,
					env: { ...environment, [REVIEW_PREPARATION_ID_ENV]: preparationId },
					timeout: Math.min(
						options.timeoutMs ?? REVIEW_ENVIRONMENT_LOCATE_TIMEOUT_MS,
						REVIEW_ENVIRONMENT_LOCATE_TIMEOUT_MS,
					),
					maxBuffer: LOCATE_OUTPUT_LIMIT,
					pidFile,
					signal: executionSignal,
				}),
		})
		options.signal?.throwIfAborted()
		return { path: parseLocatedPath(result.stdout, result.stderr), executable: identity }
	} finally {
		clearTimeout(timer)
		await rm(temporary, { recursive: true, force: true }).catch(() => {})
	}
}

export const REVIEW_ENVIRONMENT_LOCATE_TESTING = { parseLocatedPath, trustedPath, trustedDirectories }
