import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import { join } from "node:path"
import { wrapReviewCommandEnvironment } from "./boundary-environment.js"
import { validatedReviewWorktreeGitAdmin } from "./git-admin.js"
import type { ReviewWorktree } from "./types.js"

export interface ReviewBoundaryArgv {
	executable: string
	args: string[]
}

export interface ReviewBoundaryWrapOptions {
	preparation?: boolean
	locate?: boolean
	/** Applied inside the sandbox, never to the host launcher process. */
	environment?: NodeJS.ProcessEnv
	/** Reuse transport only for the same invocation's preflight/spawn wrapping. */
	executionId?: string
	/** Use private procfs when the platform probe confirms namespace support. */
	pidNamespace?: boolean
}

export interface ReviewNetworkBoundary {
	kind: "sandbox-exec" | "bwrap" | "unshare-net"
	/** Optional for pre-existing fixtures and non-Linux injected boundaries. */
	preparationPidNamespace?: boolean
	/** Enclose a command in its detected network boundary. The unshare-net
	 * fallback does not provide the other kinds' private-worktree write boundary. */
	wrap: (command: string, worktree: ReviewWorktree, options?: ReviewBoundaryWrapOptions) => string
	/** Direct argv boundary used by trusted locators. Locate mode makes the
	 * pristine checkout and Git admin directory read-only. */
	wrapArgv?: (
		worktree: ReviewWorktree,
		argv: readonly string[],
		options?: { preparation?: boolean; locate?: boolean },
	) => ReviewBoundaryArgv
}

const MACOS_DETECTION_PROFILE = `(version 1)
(allow default)
(deny network-outbound)`
let detection: Promise<ReviewNetworkBoundary | undefined> | undefined

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`
}

function privateWritePaths(worktree: ReviewWorktree, locate = false): string[] {
	const gitAdminDir = locate ? undefined : validatedReviewWorktreeGitAdmin(worktree)
	return [
		...new Set(
			[
				...(locate ? [] : [worktree.path]),
				worktree.scratchDir,
				worktree.buildDir,
				worktree.cacheDir,
				worktree.homeDir,
				...(gitAdminDir ? [gitAdminDir] : []),
			].map((path) => realpathSync(path)),
		),
	]
}

function linuxBoundaryArgv(
	worktree: ReviewWorktree,
	argv: readonly string[],
	options: ReviewBoundaryWrapOptions = {},
): ReviewBoundaryArgv {
	return {
		executable: "bwrap",
		args: [
			"--unshare-net",
			"--ro-bind",
			"/",
			"/",
			"--dev-bind",
			"/dev/null",
			"/dev/null",
			...(options.pidNamespace || options.preparation ? ["--unshare-pid", "--die-with-parent", "--proc", "/proc"] : []),
			...privateWritePaths(worktree, options.locate).flatMap((path) => ["--bind", path, path]),
			...(worktree.readOnlyCachePaths ?? []).flatMap((path) => ["--ro-bind", path, path]),
			...(options.locate ? ["--chdir", worktree.path] : []),
			"--",
			...argv,
		],
	}
}

function linuxBoundaryArguments(
	worktree: ReviewWorktree,
	command: string,
	preparation = false,
	environment?: NodeJS.ProcessEnv,
	executionId?: string,
	pidNamespace?: boolean,
): string[] {
	const wrapped = linuxBoundaryArgv(
		worktree,
		["/bin/sh", "-c", wrapReviewCommandEnvironment(worktree, command, environment, executionId)],
		{ preparation, pidNamespace },
	)
	return [wrapped.executable, ...wrapped.args]
}

function macosEnvironmentPrefix(environment: NodeJS.ProcessEnv | undefined): string {
	return environment ? "/usr/bin/env -i " : ""
}

export const REVIEW_NETWORK_BOUNDARY_TESTING = { linuxBoundaryArguments, detectLinuxBoundary }

function macosProfile(worktree: ReviewWorktree, locate = false): string {
	const writeAllows = privateWritePaths(worktree, locate)
		.map((path) => `(allow file-write* (subpath ${JSON.stringify(path)}))`)
		.join("\n")
	// This final deny is intentional defense in depth: a selected cache may
	// contain a private root, but no earlier broad allow may make it writable.
	const cacheWriteDenies = (worktree.readOnlyCachePaths ?? [])
		.map((path) => `(deny file-write* (subpath ${JSON.stringify(path)}))`)
		.join("\n")
	return `${MACOS_DETECTION_PROFILE}
(deny file-write*)
(allow file-write* (literal "/dev/null"))
${writeAllows}
${cacheWriteDenies}`
}

function succeeds(command: string, args: readonly string[]): Promise<boolean> {
	return new Promise((resolve) => {
		execFile(command, [...args], { timeout: 5000, env: { PATH: process.env.PATH } }, (error) => resolve(!error))
	})
}

async function detectLinuxBoundary(
	probe: (command: string, args: readonly string[]) => Promise<boolean> = succeeds,
): Promise<ReviewNetworkBoundary | undefined> {
	if (await probe("bwrap", ["--unshare-net", "--ro-bind", "/", "/", process.execPath, "--version"])) {
		const preparationPidNamespace = await probe("bwrap", [
			"--unshare-net",
			"--unshare-pid",
			"--die-with-parent",
			"--ro-bind",
			"/",
			"/",
			process.execPath,
			"--version",
		])
		return {
			kind: "bwrap",
			preparationPidNamespace,
			wrap: (command, worktree, options) =>
				linuxBoundaryArguments(
					worktree,
					command,
					options?.preparation === true && preparationPidNamespace,
					options?.environment,
					options?.executionId,
					preparationPidNamespace,
				)
					.map(shellQuote)
					.join(" "),
			wrapArgv: (worktree, argv, options) =>
				linuxBoundaryArgv(worktree, argv, {
					...options,
					preparation: options?.preparation === true && preparationPidNamespace,
					pidNamespace: preparationPidNamespace,
				}),
		}
	}
	if (await probe("unshare", ["--net", "--map-root-user", process.execPath, "--version"])) {
		return {
			kind: "unshare-net",
			preparationPidNamespace: false,
			wrap: (command, worktree, options) => {
				const prefix = options?.environment ? "/usr/bin/env -i " : ""
				const environment = wrapReviewCommandEnvironment(worktree, command, options?.environment, options?.executionId)
				return `unshare --net --map-root-user -- ${prefix}/bin/sh -c ${shellQuote(environment)}`
			},
		}
	}
	return undefined
}

async function detectPlatformBoundary(): Promise<ReviewNetworkBoundary | undefined> {
	if (process.platform === "darwin") {
		if (!(await succeeds("sandbox-exec", ["-p", MACOS_DETECTION_PROFILE, process.execPath, "--version"])))
			return undefined
		return {
			kind: "sandbox-exec",
			preparationPidNamespace: false,
			wrap: (command, worktree, options) =>
				`sandbox-exec -p ${shellQuote(macosProfile(worktree, options?.locate))} ${macosEnvironmentPrefix(options?.environment)}/bin/sh -c ${shellQuote(wrapReviewCommandEnvironment(worktree, command, options?.environment, options?.executionId))}`,
			wrapArgv: (worktree, argv, options) => ({
				executable: "sandbox-exec",
				args: ["-p", macosProfile(worktree, options?.locate), ...argv],
			}),
		}
	}
	if (process.platform === "linux") return detectLinuxBoundary()
	return undefined
}

/** Detect actual enforcement once per process. An unavailable result never
 * degrades to an environment-only "offline" execution. */
export function detectReviewNetworkBoundary(): Promise<ReviewNetworkBoundary | undefined> {
	detection ??= detectPlatformBoundary()
	return detection
}

/** Variables whose values are guaranteed by ReviewWorktree to point into the
 * reviewer's private scratch/HOME/cache directories. */
const PRIVATE_WORKTREE_VARIABLES = new Set([
	"HOME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"npm_config_cache",
	"NPM_CONFIG_USERCONFIG",
	"NPM_CONFIG_GLOBALCONFIG",
	"PNPM_STORE_PATH",
	"YARN_CACHE_FOLDER",
	"COREPACK_HOME",
	"GOPATH",
	"GOMODCACHE",
	"GOCACHE",
	"GOTMPDIR",
	"PIP_CACHE_DIR",
	"UV_CACHE_DIR",
	"POETRY_CACHE_DIR",
	"CARGO_HOME",
	"CARGO_TARGET_DIR",
	"GRADLE_USER_HOME",
	"COMPOSER_HOME",
	"COMPOSER_CACHE_DIR",
	"BUNDLE_PATH",
	"DENO_DIR",
	"KIMCHI_REVIEW_WORKTREE",
	"KIMCHI_REVIEW_SCRATCH_DIR",
])

/** Narrow, non-secret execution/toolchain inputs. Proxy, registry, auth,
 * arbitrary *_OPTS, and command-injection variables are deliberately omitted. */
const SAFE_VARIABLES = new Set([
	"PATH",
	"TERM",
	"LANG",
	"SystemRoot",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"JAVA_HOME",
	"JDK_HOME",
	"GRADLE_JAVA_HOME",
	"VIRTUAL_ENV",
	"RUSTUP_TOOLCHAIN",
	"RUSTUP_HOME",
	"GOFLAGS",
	"CI",
])

/** Apply only mandatory network/no-prompt guarantees. Non-network toolchain
 * choices can be overridden by a trusted environment profile before this pass. */
export function applyOfflineGuarantees(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	environment.NPM_CONFIG_USERCONFIG = join(environment.HOME ?? "", ".npmrc")
	environment.NPM_CONFIG_GLOBALCONFIG = join(environment.HOME ?? "", ".npmrc-global")
	environment.NPM_CONFIG_REGISTRY = "https://registry.npmjs.org/"
	environment.npm_config_offline = "true"
	environment.NPM_CONFIG_OFFLINE = "true"
	environment.NPM_CONFIG_UPDATE_NOTIFIER = "false"
	environment.NPM_CONFIG_FETCH_RETRIES = "0"
	environment.NPM_CONFIG_FETCH_TIMEOUT = "1000"
	environment.YARN_ENABLE_NETWORK = "0"
	environment.BUN_CONFIG_OFFLINE = "true"
	environment.GOPROXY = "off"
	environment.PIP_NO_INDEX = "1"
	environment.PIP_DISABLE_PIP_VERSION_CHECK = "1"
	environment.UV_OFFLINE = "1"
	environment.UV_NO_INDEX = "1"
	environment.CARGO_NET_OFFLINE = "true"
	environment.COMPOSER_DISABLE_NETWORK = "1"
	environment.BUNDLE_ALLOW_OFFLINE_INSTALL = "true"
	environment.BUNDLE_DISABLE_VERSION_CHECK = "1"
	environment.DENO_CACHED_ONLY = "1"
	environment.GIT_CONFIG_NOSYSTEM = "1"
	environment.GIT_TERMINAL_PROMPT = "0"
	return environment
}

/** Build a local offline environment from a narrow allowlist, not from a
 * subtractive scrub of the invoking process. Registry/index/user-config values
 * always use fixed credential-free/public defaults or private paths. */
export function offlineEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {}
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue
		if (SAFE_VARIABLES.has(key) || key.startsWith("LC_") || PRIVATE_WORKTREE_VARIABLES.has(key)) {
			environment[key] = value
		}
	}
	environment.GOTOOLCHAIN = "local"
	environment.GOFLAGS = `${environment.GOFLAGS ?? ""} -mod=mod`.trim()
	return applyOfflineGuarantees(environment)
}
