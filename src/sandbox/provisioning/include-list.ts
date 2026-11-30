import { type ChildProcess, spawn as defaultSpawn, type spawn } from "node:child_process"

/**
 * Basenames excluded outright regardless of where they appear in the tree.
 * Derived from the file-shape (non-directory) entries of `BASE_EXCLUDE_GLOBS`
 * in `rsync-runner.ts`. Kept in sync by construction — see the test in
 * `include-list.test.ts`.
 */
const BASE_FILE_PATTERN_EXACT: ReadonlySet<string> = new Set([".env", ".envrc", ".DS_Store"])
const BASE_FILE_PATTERN_PREFIX: readonly string[] = [".env."] // matches .env.local, .env.production, etc.
const BASE_FILE_PATTERN_EXT: readonly string[] = [".log", ".tmp"]

/**
 * Returns true if the relative path's basename matches one of the
 * file-shape `BASE_EXCLUDE_GLOBS`. Used to filter the explicit include
 * list so behaviour mirrors the legacy `--exclude-from` flow for these
 * patterns.
 */
export function excludesBaseFilePattern(relPath: string): boolean {
	const slash = relPath.lastIndexOf("/")
	const base = slash === -1 ? relPath : relPath.slice(slash + 1)
	if (BASE_FILE_PATTERN_EXACT.has(base)) return true
	for (const prefix of BASE_FILE_PATTERN_PREFIX) {
		if (base.startsWith(prefix)) return true
	}
	for (const ext of BASE_FILE_PATTERN_EXT) {
		if (base.endsWith(ext)) return true
	}
	return false
}

/**
 * Run `git ls-files` with the given mode flags in `cwd`. Always uses `-z`
 * so paths with newlines / special chars survive intact. Returns the
 * NUL-split paths, or `[]` if git fails (not a repo, git missing, etc.).
 */
function runGitLsFiles(
	cwd: string,
	modeArgs: readonly string[],
	signal: AbortSignal | undefined,
	spawner: typeof spawn,
): Promise<string[]> {
	return new Promise((resolve) => {
		let stdout = Buffer.alloc(0)
		let child: ChildProcess
		try {
			child = spawner("git", ["ls-files", ...modeArgs, "-z"], {
				cwd,
				signal,
				stdio: ["ignore", "pipe", "pipe"],
			})
		} catch {
			resolve([])
			return
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = Buffer.concat([stdout, chunk])
		})
		child.on("error", () => resolve([]))
		child.on("close", (code) => {
			if (code !== 0) {
				resolve([])
				return
			}
			const list = stdout
				.toString("utf-8")
				.split("\0")
				.filter((s) => s.length > 0)
			resolve(list)
		})
	})
}

/**
 * Untracked files that git would otherwise see (i.e. not gitignored).
 * The caller is expected to apply `excludesBaseFilePattern()` to this
 * list — these are the candidates for the "accidental .env / .DS_Store"
 * safety net.
 */
export async function listGitUntrackedFiles(
	cwd: string,
	signal?: AbortSignal,
	spawner: typeof spawn = defaultSpawn,
): Promise<string[]> {
	return runGitLsFiles(cwd, ["--others", "--exclude-standard"], signal, spawner)
}

/**
 * Files that differ from the upstream tracking ref — only what the diff
 * rsync actually needs to transfer after a server-side clone. Uses
 * `git diff @{upstream}` to capture both unpushed commits AND uncommitted
 * changes. Falls back to `git diff HEAD` (uncommitted only) when no
 * upstream is set (unpushed branch with no tracking ref).
 *
 * On a clean tree with no unpushed commits, this returns ~0 files.
 */
export async function buildChangedFilesList(
	cwd: string,
	signal?: AbortSignal,
	spawner: typeof spawn = defaultSpawn,
): Promise<string[]> {
	const [changed, others] = await Promise.all([
		listGitChangedFiles(cwd, signal, spawner),
		listGitUntrackedFiles(cwd, signal, spawner),
	])
	const safeOthers = others.filter((p) => !excludesBaseFilePattern(p))
	return [...changed, ...safeOthers]
}

function listGitChangedFiles(cwd: string, signal: AbortSignal | undefined, spawner: typeof spawn): Promise<string[]> {
	return new Promise((resolve) => {
		let stdout = Buffer.alloc(0)
		let child: ChildProcess
		try {
			// @{upstream} = origin/<branch>. Captures both unpushed commits
			// and uncommitted changes in one diff.
			child = spawner("git", ["-C", cwd, "diff", "--name-only", "--diff-filter=ACMRTUXB", "@{upstream}", "-z"], {
				cwd,
				signal,
				stdio: ["ignore", "pipe", "pipe"],
			})
		} catch {
			resolve([])
			return
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = Buffer.concat([stdout, chunk])
		})
		child.on("error", () => resolve([]))
		child.on("close", (code) => {
			if (code !== 0) {
				// No upstream set (unpushed branch) — fall back to HEAD + local-only commits.
				resolve(listGitChangedFilesFallback(cwd, signal, spawner))
				return
			}
			resolve(
				stdout
					.toString("utf-8")
					.split("\0")
					.filter((s) => s.length > 0),
			)
		})
	})
}

/**
 * Fallback when no upstream tracking ref is set (unpushed branch).
 * Combines:
 *   1. `git diff HEAD` — uncommitted changes (staged + unstaged).
 *   2. `git log --branches --not --remotes --name-only` — files changed in
 *      commits that exist locally but not on any remote (unpushed commits).
 * Together these capture everything the remote clone is missing.
 */
async function listGitChangedFilesFallback(
	cwd: string,
	signal: AbortSignal | undefined,
	spawner: typeof spawn,
): Promise<string[]> {
	const [uncommitted, localOnly] = await Promise.all([
		runGitDiffHEAD(cwd, signal, spawner),
		runGitLogLocalOnly(cwd, signal, spawner),
	])
	return [...new Set([...uncommitted, ...localOnly])]
}

function runGitDiffHEAD(cwd: string, signal: AbortSignal | undefined, spawner: typeof spawn): Promise<string[]> {
	return new Promise((resolve) => {
		let stdout = Buffer.alloc(0)
		let child: ChildProcess
		try {
			child = spawner("git", ["-C", cwd, "diff", "--name-only", "--diff-filter=ACMRTUXB", "HEAD", "-z"], {
				cwd,
				signal,
				stdio: ["ignore", "pipe", "pipe"],
			})
		} catch {
			resolve([])
			return
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = Buffer.concat([stdout, chunk])
		})
		child.on("error", () => resolve([]))
		child.on("close", (code) => {
			if (code !== 0) {
				resolve([])
				return
			}
			resolve(
				stdout
					.toString("utf-8")
					.split("\0")
					.filter((s) => s.length > 0),
			)
		})
	})
}

function runGitLogLocalOnly(cwd: string, signal: AbortSignal | undefined, spawner: typeof spawn): Promise<string[]> {
	return new Promise((resolve) => {
		let stdout = Buffer.alloc(0)
		let child: ChildProcess
		try {
			// List files changed in commits that exist on local branches
			// but not on any remote — i.e. unpushed commits.
			child = spawner(
				"git",
				["-C", cwd, "log", "--branches", "--not", "--remotes", "--name-only", "--pretty=format:", "-z"],
				{
					cwd,
					signal,
					stdio: ["ignore", "pipe", "pipe"],
				},
			)
		} catch {
			resolve([])
			return
		}
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = Buffer.concat([stdout, chunk])
		})
		child.on("error", () => resolve([]))
		child.on("close", (code) => {
			if (code !== 0) {
				resolve([])
				return
			}
			resolve(
				stdout
					.toString("utf-8")
					.split("\0")
					.filter((s) => s.length > 0),
			)
		})
	})
}
