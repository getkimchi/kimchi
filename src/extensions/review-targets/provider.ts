import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, realpath, rename } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join, basename as pathBasename } from "node:path"
import { promisify } from "node:util"
import { type LockOptions, lock } from "proper-lockfile"
import { removeReviewTree } from "../../shared/remove-review-tree.js"
import {
	errorMessage,
	GIT_NO_TIMEOUT,
	type GitRunOptions,
	gitText,
	optionalCommit,
	repositoryRoot,
	reviewCleanupGitOptions,
	withReviewTargetFetchAuthorization,
} from "./git.js"
import {
	parseProviderReviewUrl,
	reviewRepositoryCachePath,
	sanitizeProviderUrl,
	sanitizeReviewDisplayText,
} from "./provider-url.js"
import type { ProviderReviewRequest, ResolveReviewTargetOptions } from "./types.js"
import { ReviewTargetError } from "./types.js"

const execFileAsync = promisify(execFile)
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const PROVIDER_TIMEOUT_MS = 30_000
const PROVIDER_GIT_TIMEOUT_MS = 15 * 60_000

export interface ProviderReviewMetadata {
	headRefName: string
	headRefOid: string
	baseRefName: string
	url: string
	title: string
	/** Author-supplied Markdown; provider null bodies normalize to an empty string. */
	description: string
	repositoryRelation: "same" | "fork" | "unknown"
	/** True when the provider CLI, not the anonymous API fallback, returned this metadata. */
	viaProviderCli?: true
}

export interface PreparedProviderReview {
	root: string
	remote: string
	repositoryRelation: ProviderReviewMetadata["repositoryRelation"]
	headRef: string
	headRefName: string
	baseRefName: string
	/** Fresh remote-tracking ref for an explicit base in a cached repository. */
	explicitBaseRef?: string
	headSha: string
	metadata: ProviderReviewMetadata
	/** Host-scoped credentials for any later lazy object fetch in this cached resolution. */
	gitOptions?: Pick<GitRunOptions, "config" | "env">
	cleanup: () => Promise<void>
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requiredString(value: Record<string, unknown>, key: string): string {
	const result = value[key]
	if (typeof result !== "string" || !result.trim()) {
		throw new ReviewTargetError("provider_metadata", `Provider metadata has no usable ${key}.`)
	}
	return result
}

function optionalDescription(value: Record<string, unknown>, key: "body" | "description"): string {
	const description = value[key]
	if (description === null || description === undefined) return ""
	if (typeof description !== "string") {
		throw new ReviewTargetError("provider_metadata", `Provider metadata has an invalid ${key}.`)
	}
	return description
}

function validHead(value: string): string {
	if (!OBJECT_ID.test(value)) {
		throw new ReviewTargetError(
			"provider_metadata",
			"Provider metadata did not report a full lowercase head commit ID.",
		)
	}
	return value
}

function unusableCliAuthentication(error: unknown): boolean {
	if (!object(error) || typeof error.stderr !== "string") return false
	return /not logged in|login required|authentication required|requires authentication|unauthorized|invalid credentials|no credentials|\boauth\b|\b401\b/i.test(
		error.stderr,
	)
}

function missingCli(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
}

function canonicalMetadataUrl(value: unknown, request: ProviderReviewRequest): string {
	const parsed = typeof value === "string" ? parseProviderReviewUrl(value) : undefined
	return parsed &&
		parsed.provider === request.provider &&
		parsed.host === request.host &&
		parsed.project === request.project &&
		parsed.number === request.number
		? parsed.url
		: request.url
}

function githubRepositoryName(value: unknown): string | undefined {
	if (!object(value)) return undefined
	const fullName = [value.full_name, value.nameWithOwner].find(
		(candidate) => typeof candidate === "string" && candidate.trim().length > 0,
	)
	if (typeof fullName === "string") return fullName.toLowerCase()
	if (typeof value.name !== "string" || !value.name.trim()) return undefined
	const owner = object(value.owner)
		? [value.owner.login, value.owner.name].find(
				(candidate) => typeof candidate === "string" && candidate.trim().length > 0,
			)
		: typeof value.owner === "string" && value.owner.trim()
			? value.owner
			: undefined
	return typeof owner === "string" ? `${owner}/${value.name}`.toLowerCase() : undefined
}

function githubCliRepositoryRelation(
	value: Record<string, unknown>,
	request: ProviderReviewRequest,
): ProviderReviewMetadata["repositoryRelation"] {
	if (value.isCrossRepository === true) return "fork"
	const project = request.project.toLowerCase()
	const headProject = githubRepositoryName(value.headRepository)
	if (headProject !== undefined && headProject !== project) return "fork"
	if (value.isCrossRepository === false || headProject === project) return "same"
	return "unknown"
}

function githubPublicRepositoryRelation(
	value: Record<string, unknown>,
	request: ProviderReviewRequest,
): ProviderReviewMetadata["repositoryRelation"] {
	if (value.isCrossRepository === true) return "fork"
	const headProject = githubRepositoryName(value.repo)
	if (headProject === undefined) return "unknown"
	return headProject === request.project.toLowerCase() ? "same" : "fork"
}

function gitlabRepositoryRelation(value: Record<string, unknown>): ProviderReviewMetadata["repositoryRelation"] {
	const source = value.source_project_id
	const target = value.target_project_id
	const valid = (id: unknown) =>
		(typeof id === "number" && Number.isSafeInteger(id) && id > 0) || (typeof id === "string" && /^[1-9]\d*$/.test(id))
	if (!valid(source) || !valid(target)) return "unknown"
	return String(source) === String(target) ? "same" : "fork"
}

async function publicJson(url: string, signal?: AbortSignal): Promise<unknown> {
	const deadline = AbortSignal.timeout(PROVIDER_TIMEOUT_MS)
	const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
	try {
		let requestUrl = url
		for (let redirects = 0; redirects <= 3; redirects++) {
			const response = await fetch(requestUrl, {
				headers: { accept: "application/json" },
				redirect: "manual",
				signal: requestSignal,
			})
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("location")?.trim()
				if (redirects === 3 || !location) {
					throw new Error("Public provider metadata redirect could not be followed.")
				}
				const target = sanitizeProviderUrl(new URL(location, requestUrl))
				if (!target || target.origin !== new URL(requestUrl).origin) {
					throw new Error("Public provider metadata redirect could not be followed.")
				}
				requestUrl = target.href
				continue
			}
			if (!response.ok) {
				throw new ReviewTargetError(
					"provider_metadata",
					`Public provider metadata request returned HTTP ${response.status}.`,
				)
			}
			return await response.json()
		}
		throw new Error("Public provider metadata redirect could not be followed.")
	} catch (error) {
		if (deadline.aborted && !signal?.aborted) {
			throw new ReviewTargetError(
				"provider_metadata",
				`Public provider metadata request timed out after ${PROVIDER_TIMEOUT_MS / 1000} seconds.`,
			)
		}
		if (error instanceof ReviewTargetError) throw error
		throw new ReviewTargetError("provider_metadata", `Could not read public provider metadata: ${errorMessage(error)}`)
	}
}

async function githubMetadata(request: ProviderReviewRequest, signal?: AbortSignal): Promise<ProviderReviewMetadata> {
	try {
		const { stdout } = await execFileAsync(
			"gh",
			[
				"pr",
				"view",
				request.url,
				"--json",
				"headRefName,headRefOid,baseRefName,headRepository,isCrossRepository,url,title,body",
			],
			{ timeout: PROVIDER_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8", signal },
		)
		const value = JSON.parse(stdout) as unknown
		if (!object(value)) throw new Error("metadata is not an object")
		return {
			headRefName: requiredString(value, "headRefName"),
			headRefOid: validHead(requiredString(value, "headRefOid")),
			baseRefName: requiredString(value, "baseRefName"),
			url: canonicalMetadataUrl(value.url, request),
			title: sanitizeReviewDisplayText(requiredString(value, "title")),
			description: optionalDescription(value, "body"),
			repositoryRelation: githubCliRepositoryRelation(value, request),
			viaProviderCli: true,
		}
	} catch (error) {
		if (!missingCli(error) && !unusableCliAuthentication(error)) {
			if (error instanceof ReviewTargetError) throw error
			throw new ReviewTargetError("provider_metadata", "Could not read GitHub pull-request metadata with gh.")
		}
	}
	const value = await publicJson(
		`https://api.github.com/repos/${request.project.split("/").map(encodeURIComponent).join("/")}/pulls/${request.number}`,
		signal,
	)
	if (!object(value) || !object(value.head) || !object(value.base)) {
		throw new ReviewTargetError("provider_metadata", "GitHub public metadata has an unexpected shape.")
	}
	return {
		headRefName: requiredString(value.head, "ref"),
		headRefOid: validHead(requiredString(value.head, "sha")),
		baseRefName: requiredString(value.base, "ref"),
		url: canonicalMetadataUrl(value.html_url, request),
		title: sanitizeReviewDisplayText(requiredString(value, "title")),
		description: optionalDescription(value, "body"),
		repositoryRelation: githubPublicRepositoryRelation(value.head, request),
	}
}

function configuredGitlabEnvironmentHost(): string | undefined {
	const value = process.env.GITLAB_HOST ?? process.env.GL_HOST ?? process.env.GITLAB_URI ?? "gitlab.com"
	try {
		const url = new URL(value.includes("://") ? value : `https://${value}`)
		return url.protocol === "https:" && url.pathname === "/" && !url.username && !url.password
			? url.host.toLowerCase()
			: undefined
	} catch {
		return undefined
	}
}

function gitlabCliEnvironment(request: ProviderReviewRequest): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GITLAB_HOST: request.host, GIT_TERMINAL_PROMPT: "0" }
	if (configuredGitlabEnvironmentHost() !== request.host.toLowerCase()) {
		for (const name of ["GITLAB_TOKEN", "GLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"]) delete env[name]
	}
	return env
}

async function gitlabMetadata(request: ProviderReviewRequest, signal?: AbortSignal): Promise<ProviderReviewMetadata> {
	try {
		const { stdout } = await execFileAsync(
			"glab",
			["mr", "view", String(request.number), "-R", request.project, "-F", "json"],
			{
				timeout: PROVIDER_TIMEOUT_MS,
				maxBuffer: 1024 * 1024,
				encoding: "utf8",
				signal,
				env: gitlabCliEnvironment(request),
			},
		)
		const value = JSON.parse(stdout) as unknown
		if (!object(value)) throw new Error("metadata is not an object")
		return {
			headRefName: requiredString(value, "source_branch"),
			headRefOid: validHead(requiredString(value, "sha")),
			baseRefName: requiredString(value, "target_branch"),
			url: canonicalMetadataUrl(value.web_url, request),
			title: sanitizeReviewDisplayText(requiredString(value, "title")),
			description: optionalDescription(value, "description"),
			repositoryRelation: gitlabRepositoryRelation(value),
			viaProviderCli: true,
		}
	} catch (error) {
		if (!missingCli(error) && !unusableCliAuthentication(error)) {
			if (error instanceof ReviewTargetError) throw error
			throw new ReviewTargetError("provider_metadata", "Could not read GitLab merge-request metadata with glab.")
		}
	}
	const value = await publicJson(
		`https://${request.host}/api/v4/projects/${encodeURIComponent(request.project)}/merge_requests/${request.number}`,
		signal,
	)
	if (!object(value))
		throw new ReviewTargetError("provider_metadata", "GitLab public metadata has an unexpected shape.")
	return {
		headRefName: requiredString(value, "source_branch"),
		headRefOid: validHead(requiredString(value, "sha")),
		baseRefName: requiredString(value, "target_branch"),
		url: canonicalMetadataUrl(value.web_url, request),
		title: sanitizeReviewDisplayText(requiredString(value, "title")),
		description: optionalDescription(value, "description"),
		repositoryRelation: gitlabRepositoryRelation(value),
	}
}

export function providerReviewMetadata(
	request: ProviderReviewRequest,
	signal?: AbortSignal,
): Promise<ProviderReviewMetadata> {
	return request.provider === "github" ? githubMetadata(request, signal) : gitlabMetadata(request, signal)
}

/** Select provider-CLI git credentials only after CLI metadata succeeds for this exact host.
 * Both helper config values are process-local `git -c` arguments; credentials never enter argv or a stored remote URL.
 * @internal Test seam for host scoping and the real Git credential-helper contract. */
export async function providerCacheGitOptions(
	request: ProviderReviewRequest,
	metadata: ProviderReviewMetadata,
	signal?: AbortSignal,
): Promise<Pick<GitRunOptions, "config" | "env">> {
	if (!metadata.viaProviderCli) return {}
	const cli = request.provider === "github" ? "gh" : "glab"
	const host = request.host.toLowerCase()
	if (cli === "glab" && configuredGitlabEnvironmentHost() !== host) return {}
	const env = cli === "glab" ? gitlabCliEnvironment(request) : process.env
	try {
		await execFileAsync(cli, ["auth", "status", "--hostname", host], {
			timeout: PROVIDER_TIMEOUT_MS,
			maxBuffer: 1024 * 1024,
			encoding: "utf8",
			signal,
			env,
		})
	} catch {
		return {}
	}
	const helper = `credential.https://${host}.helper`
	return {
		config: [`${helper}=`, `${helper}=!${cli} auth git-credential`],
		...(cli === "glab" ? { env } : {}),
	}
}

function providerGitAuthenticationFailed(error: unknown): boolean {
	return /could not read password|authentication failed|authentication required|access denied|permission denied|invalid credentials|login required|not logged in|unauthorized|could not authenticate|returned error:\s*40[13]/i.test(
		errorMessage(error),
	)
}

function providerGitAuthenticationGuidance(request: ProviderReviewRequest, error: unknown): string {
	if (!providerGitAuthenticationFailed(error)) return ""
	return ` Git authentication failed. Run /review from a checkout of this repository to use its configured remote, or authenticate ${request.provider} for ${sanitizeReviewDisplayText(request.host)}.`
}

function normalizedRemote(value: string): { host: string; project: string } | undefined {
	try {
		if (/^[^/@:]+@[^/:]+:.+$/.test(value)) {
			const separator = value.indexOf(":")
			const host = value.slice(value.indexOf("@") + 1, separator).toLowerCase()
			return { host, project: value.slice(separator + 1).replace(/^\/+|\.git$/g, "") }
		}
		const url = new URL(value)
		const host = url.protocol === "ssh:" ? url.hostname : url.host
		return { host: host.toLowerCase(), project: decodeURIComponent(url.pathname).replace(/^\/+|\.git$/g, "") }
	} catch {
		return undefined
	}
}

async function matchingLocalRemote(
	root: string,
	request: ProviderReviewRequest,
	configured: string | undefined,
	signal?: AbortSignal,
): Promise<string | undefined> {
	let remotes: string[]
	try {
		remotes = (await gitText(root, ["remote"], { signal })).split("\n").filter(Boolean)
	} catch {
		return undefined
	}
	const names = configured ? remotes.filter((remote) => remote === configured) : remotes
	for (const remote of names) {
		let url: string
		try {
			// remote get-url applies insteadOf rewrites; the configured spelling
			// identifies the provider even when traffic is redirected to a mirror.
			url = await gitText(root, ["config", "--get", `remote.${remote}.url`], { signal })
		} catch {
			continue
		}
		const normalized = normalizedRemote(url.trim())
		const projectMatches = normalized && normalized.project.toLowerCase() === request.project.toLowerCase()
		if (normalized?.host.toLowerCase() === request.host.toLowerCase() && projectMatches) return remote
	}
	return undefined
}

const REPOSITORY_CACHE_ORPHAN_STALE_MS = 60_000
const REPOSITORY_CACHE_LOCK_STALE_MS = 60_000
const REPOSITORY_CACHE_LOCK_WAIT_MS = 120_000
const REPOSITORY_CACHE_LOCK_RETRY_OPTIONS: LockOptions["retries"] = {
	retries: 119,
	factor: 1,
	minTimeout: 1_000,
	maxTimeout: 1_000,
	maxRetryTime: REPOSITORY_CACHE_LOCK_WAIT_MS,
	unref: true,
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path)
		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
}

interface ReviewRepositoryLockOptions {
	signal?: AbortSignal
	onCompromised?: (error: ReviewTargetError) => void
	/** @internal Test cleanup following a write failure after lock acquisition. */
	beforeWrite?: () => void | Promise<void>
	/** @internal Test-only override for checking stale takeover quickly. */
	stale?: number
	/** @internal Test-only override for checking compromise quickly. */
	update?: number
	/** @internal Test-only override that avoids a two-minute wait. */
	retries?: LockOptions["retries"]
}

async function waitForCacheLock(
	acquisition: Promise<() => Promise<void>>,
	signal?: AbortSignal,
): Promise<() => Promise<void>> {
	if (!signal) return acquisition
	signal.throwIfAborted()
	const abort = () =>
		rejectWaiting(
			signal.reason instanceof Error
				? signal.reason
				: new Error("Review was cancelled while waiting for its repository cache lock."),
		)
	let rejectWaiting!: (error: Error) => void
	const cancelled = new Promise<never>((_resolve, reject) => {
		rejectWaiting = reject
		signal.addEventListener("abort", abort, { once: true })
	})
	try {
		return await Promise.race([acquisition, cancelled])
	} finally {
		signal.removeEventListener("abort", abort)
	}
}

export async function acquireReviewRepositoryLock(
	cachePath: string,
	options: ReviewRepositoryLockOptions = {},
): Promise<() => Promise<void>> {
	options.signal?.throwIfAborted()
	await mkdir(dirname(cachePath), { recursive: true })
	const stale = options.stale ?? REPOSITORY_CACHE_LOCK_STALE_MS
	let compromised = false
	let releaseOwnedLock: (() => Promise<void>) | undefined
	const acquisition = lock(cachePath, {
		stale,
		update: options.update ?? Math.floor(stale / 2),
		retries: options.retries ?? REPOSITORY_CACHE_LOCK_RETRY_OPTIONS,
		realpath: false,
		onCompromised: (error) => {
			compromised = true
			const failure = new ReviewTargetError(
				"repository_cache_compromised",
				`Repository cache lock was compromised for ${cachePath}. Review cancelled to prevent concurrent cache access. ${errorMessage(error)}`,
			)
			if (options.onCompromised) options.onCompromised(failure)
			else throw failure
		},
	}).catch(async (error: unknown) => {
		if (
			(error as NodeJS.ErrnoException).code === "ELOCKED" ||
			(error instanceof Error && error.message === "RetryOperation timeout occurred")
		) {
			let age = "unknown"
			try {
				const metadata = await lstat(`${cachePath}.lock`)
				age = `${Math.max(0, Math.floor((Date.now() - metadata.mtimeMs) / 1000))} seconds`
			} catch {
				// The owner may have released the lock after the retry budget expired.
			}
			throw new ReviewTargetError(
				"repository_cache_locked",
				`The review repository cache lock remained busy beyond its wait budget: ${cachePath}.lock. Observed lock age: ${age}. It may belong to a live review or have been abandoned by a crashed review; abandoned locks become stale after ${Math.ceil(stale / 1000)} seconds. Retry after the other review finishes.`,
			)
		}
		throw error
	})
	try {
		const acquiredRelease = await waitForCacheLock(acquisition, options.signal)
		const release = async () => {
			try {
				await acquiredRelease()
			} catch (error) {
				if (!(compromised && (error as NodeJS.ErrnoException).code === "ERELEASED")) throw error
			}
		}
		releaseOwnedLock = release
		if (options.signal?.aborted) {
			await release()
			options.signal.throwIfAborted()
		}
		await options.beforeWrite?.()
		return release
	} catch (error) {
		if (options.signal?.aborted) {
			// proper-lockfile has no abort option. It retries on an unref'd timer;
			// release it if this abandoned acquisition eventually succeeds.
			void acquisition.then((lateRelease) => lateRelease()).catch(() => {})
			options.signal.throwIfAborted()
		}
		if (releaseOwnedLock) await releaseOwnedLock()
		throw error
	}
}

function publicCloneUrl(request: ProviderReviewRequest): string {
	return `https://${request.host}/${request.project.split("/").map(encodeURIComponent).join("/")}.git`
}

/** @internal Test seam for cache sibling naming across path separators. */
export function repositoryCacheBasename(cachePath: string): string {
	const basename = pathBasename(cachePath)
	return basename.slice(basename.lastIndexOf("\\") + 1)
}

async function janitorRepositoryCache(cachePath: string, signal?: AbortSignal): Promise<void> {
	const basename = repositoryCacheBasename(cachePath)
	const candidates: Array<{ path: string; age: number; backup: boolean }> = []
	let names: string[]
	try {
		names = await readdir(dirname(cachePath))
	} catch {
		return
	}
	for (const name of names) {
		const backup = name.startsWith(`${basename}.invalid-`)
		if (!backup && !name.startsWith(`${basename}.clone-`)) continue
		const path = join(dirname(cachePath), name)
		try {
			const metadata = await lstat(path)
			const age = Date.now() - metadata.mtimeMs
			if (age >= REPOSITORY_CACHE_ORPHAN_STALE_MS) candidates.push({ path, age, backup })
		} catch {
			// A sibling may already have been collected.
		}
	}
	candidates.sort((left, right) => right.age - left.age)
	if (!(await pathExists(cachePath))) {
		for (const candidate of candidates) {
			if (!candidate.backup) continue
			if (!(await validBareCache(candidate.path, signal))) continue
			await rename(candidate.path, cachePath).catch(() => {})
			break
		}
	}
	for (const candidate of candidates) {
		if (candidate.path === cachePath) continue
		await removeReviewTree(candidate.path).catch(() => {})
	}
}

async function validBareCache(cachePath: string, signal?: AbortSignal): Promise<boolean> {
	if (!(await pathExists(cachePath))) return false
	try {
		const bare = (await gitText(cachePath, ["rev-parse", "--is-bare-repository"], { signal })).trim()
		if (bare !== "true") return false
		await gitText(cachePath, ["config", "--get", "remote.origin.url"], { signal })
		return (await optionalCommit(cachePath, "HEAD", signal)) !== undefined
	} catch {
		return false
	}
}

async function pruneStaleProviderWorktrees(cachePath: string, signal?: AbortSignal): Promise<void> {
	const temporaryRoot = await realpath(tmpdir())
	const cutoff = Date.now() - REPOSITORY_CACHE_ORPHAN_STALE_MS
	const worktrees = await gitText(cachePath, ["worktree", "list", "--porcelain", "-z"], {
		signal,
		lazyFetch: true,
		timeout: GIT_NO_TIMEOUT,
	})
	for (const field of worktrees.split("\0")) {
		if (!field.startsWith("worktree ")) continue
		const parent = dirname(field.slice("worktree ".length))
		if (!pathBasename(parent).startsWith("kimchi-review-provider-")) continue
		let canonicalParent: string
		try {
			canonicalParent = await realpath(parent)
		} catch {
			continue
		}
		if (
			dirname(canonicalParent) !== temporaryRoot ||
			!pathBasename(canonicalParent).startsWith("kimchi-review-provider-")
		)
			continue
		const metadata = await lstat(canonicalParent)
		if (metadata.mtimeMs >= cutoff) continue
		await removeReviewTree(canonicalParent)
	}
	await gitText(cachePath, ["worktree", "prune", "--expire", "now"], {
		signal,
		lazyFetch: true,
		timeout: GIT_NO_TIMEOUT,
	})
}

async function cloneIntoCacheAtomically(
	request: ProviderReviewRequest,
	options: ResolveReviewTargetOptions,
	cachePath: string,
	gitOptions: Pick<GitRunOptions, "config" | "env">,
): Promise<void> {
	const suffix = `${process.pid}-${randomUUID()}`
	const stagingPath = `${cachePath}.clone-${suffix}`
	const backupPath = `${cachePath}.invalid-${suffix}`
	let backedUp = false
	let installed = false
	try {
		await gitText(options.root, ["clone", "--bare", "--filter=blob:none", publicCloneUrl(request), stagingPath], {
			...gitOptions,
			signal: options.signal,
			lazyFetch: true,
			timeout: options.providerNetworkTimeoutMs ?? PROVIDER_GIT_TIMEOUT_MS,
		})
		if (!(await validBareCache(stagingPath, options.signal))) throw new Error("Incomplete clone")
		if (await pathExists(cachePath)) {
			await rename(cachePath, backupPath)
			backedUp = true
		}
		await rename(stagingPath, cachePath)
		installed = true
	} catch (error) {
		if (backedUp && !installed) await rename(backupPath, cachePath).catch(() => {})
		throw new ReviewTargetError(
			"repository_cache_clone",
			`Could not clone the review repository ${sanitizeReviewDisplayText(`${request.host}/${request.project}`)} into the Kimchi cache: ${sanitizeReviewDisplayText(errorMessage(error))}${providerGitAuthenticationGuidance(request, error)}`,
		)
	} finally {
		await removeReviewTree(stagingPath).catch(() => {})
		if (installed) await removeReviewTree(backupPath).catch(() => {})
	}
}

interface ReviewRepositoryLease {
	root: string
	release: () => Promise<void>
	gitOptions: Pick<GitRunOptions, "config" | "env">
}

async function cachedBareRepository(
	request: ProviderReviewRequest,
	options: ResolveReviewTargetOptions,
	metadata: ProviderReviewMetadata,
): Promise<ReviewRepositoryLease> {
	const gitOptions = await providerCacheGitOptions(request, metadata, options.signal)
	const cacheRoot = options.cacheRoot ?? join(homedir(), ".kimchi", "review-repos")
	const cachePath = reviewRepositoryCachePath(request, cacheRoot)
	const release = await acquireReviewRepositoryLock(cachePath, {
		signal: options.signal,
		onCompromised: options.onCacheCompromised,
	})
	try {
		await janitorRepositoryCache(cachePath, options.signal)
		if (await validBareCache(cachePath, options.signal)) {
			try {
				await gitText(
					cachePath,
					["fetch", "--prune", "--no-tags", "--no-recurse-submodules", "origin", "+refs/heads/*:refs/remotes/origin/*"],
					{
						...gitOptions,
						signal: options.signal,
						lazyFetch: true,
						timeout: options.providerNetworkTimeoutMs ?? PROVIDER_GIT_TIMEOUT_MS,
					},
				)
				await pruneStaleProviderWorktrees(cachePath, options.signal)
				return { root: cachePath, release, gitOptions }
			} catch (error) {
				throw new ReviewTargetError(
					"repository_cache_fetch",
					`Could not update the cached review repository for ${sanitizeReviewDisplayText(`${request.host}/${request.project}`)}: ${sanitizeReviewDisplayText(errorMessage(error))}${providerGitAuthenticationGuidance(request, error)}`,
				)
			}
		}
		await cloneIntoCacheAtomically(request, options, cachePath, gitOptions)
		await pruneStaleProviderWorktrees(cachePath, options.signal)
		return { root: cachePath, release, gitOptions }
	} catch (error) {
		await release()
		options.signal?.throwIfAborted()
		throw error
	}
}

function privateHeadRef(request: ProviderReviewRequest): string {
	return `refs/kimchi/review/${request.provider === "github" ? "pr" : "mr"}-${request.number}-${randomUUID()}`
}

export async function fetchProviderHead(
	root: string,
	remote: string,
	request: ProviderReviewRequest,
	ref: string,
	signal?: AbortSignal,
): Promise<string> {
	const source = request.provider === "github" ? `pull/${request.number}/head` : `merge-requests/${request.number}/head`
	try {
		await gitText(root, ["fetch", "--no-tags", "--no-recurse-submodules", remote, `+${source}:${ref}`], {
			signal,
			lazyFetch: true,
		})
		const sha = await optionalCommit(root, ref, signal)
		if (!sha) throw new ReviewTargetError("provider_head_fetch", "The fetched provider head is not a commit.")
		return sha
	} catch (error) {
		await gitText(root, ["update-ref", "-d", ref], reviewCleanupGitOptions()).catch(() => {})
		if (error instanceof ReviewTargetError) throw error
		throw new ReviewTargetError(
			"provider_head_fetch",
			`Could not fetch ${request.provider === "github" ? "pull request" : "merge request"} ${request.number} for ${request.host}/${request.project}: ${sanitizeReviewDisplayText(errorMessage(error))}${providerGitAuthenticationGuidance(request, error)}`,
		)
	}
}

async function ensureProviderBase(
	root: string,
	remote: string,
	baseRefName: string,
	request: ProviderReviewRequest,
	signal?: AbortSignal,
): Promise<void> {
	if (request.base !== undefined) return
	// The implicit PR/MR base must name the provider's current target branch.
	// Refresh it even when a local or remote-tracking ref already exists.
	try {
		await gitText(
			root,
			[
				"fetch",
				"--no-tags",
				"--no-recurse-submodules",
				remote,
				`+refs/heads/${baseRefName}:refs/remotes/${remote}/${baseRefName}`,
			],
			{ signal, lazyFetch: true },
		)
	} catch (error) {
		throw new ReviewTargetError(
			"provider_base_fetch",
			`Could not fetch the provider target branch ${baseRefName} for ${request.host}/${request.project}: ${sanitizeReviewDisplayText(errorMessage(error))}${providerGitAuthenticationGuidance(request, error)}`,
		)
	}
}

async function removeProviderWorktree(cachePath: string, worktreePath: string): Promise<void> {
	let removalError: unknown
	try {
		await gitText(cachePath, ["worktree", "remove", "--force", worktreePath], {
			...reviewCleanupGitOptions(),
			lazyFetch: true,
		})
	} catch (error) {
		removalError = error
	}
	try {
		await removeReviewTree(worktreePath)
	} catch (error) {
		throw new AggregateError([removalError, error], `Could not remove provider review checkout ${worktreePath}.`)
	}
	await gitText(cachePath, ["worktree", "prune"], {
		...reviewCleanupGitOptions(),
		lazyFetch: true,
	}).catch(() => {})
	if (await pathExists(worktreePath)) {
		throw new AggregateError([removalError], `Could not remove provider review checkout ${worktreePath}.`)
	}
}

export async function prepareProviderReview(
	request: ProviderReviewRequest,
	options: ResolveReviewTargetOptions,
): Promise<PreparedProviderReview> {
	const metadata = await providerReviewMetadata(request, options.signal)
	let localRoot: string | undefined
	try {
		localRoot = await repositoryRoot(options.root, options.signal)
	} catch {
		options.signal?.throwIfAborted()
		// An explicit provider URL is allowed outside any checkout.
	}
	const localRemote = localRoot
		? await matchingLocalRemote(localRoot, request, options.remote, options.signal)
		: undefined
	const cached = !localRoot || !localRemote
	const cache = cached ? await cachedBareRepository(request, options, metadata) : undefined
	const root = cache?.root ?? localRoot
	const remote = cached ? "origin" : localRemote
	if (!root || !remote) throw new ReviewTargetError("provider_repository", "Could not select a provider repository.")
	const headRef = privateHeadRef(request)
	let headSha = ""
	let explicitBaseRef: string | undefined
	let worktreePath: string | undefined
	let worktreeParent: string | undefined
	let cleanupPromise: Promise<void> | undefined
	const cleanup = () => {
		cleanupPromise ??= (async () => {
			try {
				try {
					if (cached && worktreePath) await removeProviderWorktree(root, worktreePath)
				} finally {
					if (worktreeParent) await removeReviewTree(worktreeParent).catch(() => {})
					// Expected-SHA deletion makes cleanup unable to remove another resolution's ref.
					await gitText(
						root,
						headSha ? ["update-ref", "-d", headRef, headSha] : ["update-ref", "-d", headRef],
						reviewCleanupGitOptions(),
					)
				}
			} finally {
				await cache?.release()
			}
		})()
		return cleanupPromise
	}
	try {
		await withReviewTargetFetchAuthorization(
			true,
			async () => {
				headSha = await fetchProviderHead(root, remote, request, headRef, options.signal)
				await ensureProviderBase(root, remote, metadata.baseRefName, request, options.signal)
				if (cached && request.base && !request.base.startsWith("refs/") && !OBJECT_ID.test(request.base)) {
					const candidate =
						request.base === remote || request.base.startsWith(`${remote}/`)
							? `refs/remotes/${request.base}`
							: `refs/remotes/${remote}/${request.base}`
					if (await optionalCommit(root, candidate, options.signal)) explicitBaseRef = candidate
				}
				if (cached) {
					worktreeParent = await mkdtemp(join(tmpdir(), "kimchi-review-provider-"))
					worktreePath = join(worktreeParent, "checkout")
					try {
						await gitText(root, ["worktree", "add", "--detach", worktreePath, headSha], {
							signal: options.signal,
							lazyFetch: true,
							timeout: options.providerNetworkTimeoutMs ?? PROVIDER_GIT_TIMEOUT_MS,
						})
					} catch (error) {
						throw new ReviewTargetError(
							"provider_checkout",
							`Could not create the provider review checkout: ${errorMessage(error)}`,
						)
					}
				}
			},
			cache?.gitOptions,
		)
	} catch (error) {
		await cleanup().catch(() => {})
		throw error
	}
	return {
		root: worktreePath ?? root,
		remote,
		repositoryRelation: cached ? "unknown" : metadata.repositoryRelation,
		headRef,
		headRefName: metadata.headRefName,
		baseRefName: metadata.baseRefName,
		...(explicitBaseRef ? { explicitBaseRef } : {}),
		headSha,
		metadata,
		...(cache ? { gitOptions: cache.gitOptions } : {}),
		cleanup,
	}
}
