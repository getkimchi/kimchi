import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { withCleanupError } from "../../shared/cleanup-error.js"
import { removeReviewTree } from "../../shared/remove-review-tree.js"
import {
	currentReviewHost,
	currentReviewOwnerIdentity,
	reviewProcessStartIdentity,
} from "../review-command/owner-identity.js"
import { checkReviewDirectory } from "../review-submit/directory-safety.js"
import {
	GIT_NO_TIMEOUT,
	GitProcessGroupCleanupError,
	gitBytes,
	gitResultError,
	gitText,
	REVIEW_CLEANUP_GIT_TIMEOUT_MS,
	repositoryRoot,
	reviewCleanupGitOptions,
} from "../review-targets/git.js"
import { cleanupReviewSnapshot } from "../review-targets/resolve.js"
import { captureReviewWorktreeGitAdmin } from "./git-admin.js"
import type {
	RecoveredReviewWorktrees,
	RecoverReviewWorktreesOptions,
	ReviewCheckoutKind,
	ReviewRevision,
	ReviewWorktree,
	ReviewWorktreeLease,
	ReviewWorktreeOptions,
	ReviewWorktreePool,
} from "./types.js"

const MANIFEST = "review-worktrees.json"
const MANIFEST_VERSION = "review-worktrees/v1"
const DEFAULT_ROOT = join(tmpdir(), "kimchi-review-worktrees")
const repositoryTails = new Map<string, Promise<void>>()

interface WorktreeManifestEntry {
	id: string
	kind: ReviewCheckoutKind
	revision: ReviewRevision
	path: string
	pinnedSha: string
	gitAdminDir?: string
	status: "pending" | "ready"
}

interface WorktreeManifest {
	schema_version: typeof MANIFEST_VERSION
	repository: string
	contextDir: string
	outputDir: string
	baseSha: string
	headSha: string
	snapshotRef?: string
	ownerPid?: number
	ownerHost?: string
	ownerStart?: string
	createdAt: number
	updatedAt: number
	worktrees: WorktreeManifestEntry[]
}

function contained(parent: string, candidate: string): boolean {
	const remainder = relative(parent, candidate)
	return remainder === "" || (!remainder.startsWith("..") && !isAbsolute(remainder))
}

function assertOutside(repository: string, contextDir: string, outputDir: string, candidate: string): void {
	for (const [label, forbidden] of [
		["checkout", repository],
		["review context", contextDir],
		["review output", outputDir],
	] as const) {
		if (contained(forbidden, candidate) || contained(candidate, forbidden)) {
			throw new Error(`Reviewer worktree state ${candidate} must be separate from the ${label} directory ${forbidden}.`)
		}
	}
}

async function checkedDirectory(path: string): Promise<string> {
	const checked = await checkReviewDirectory(path, { isDefault: false, create: true })
	if (checked.kind !== "ready") {
		throw new Error(
			`Reviewer worktree directory ${path} is ${checked.kind}${checked.kind === "unsafe" ? `: ${checked.reason}` : "."}`,
		)
	}
	return checked.path
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path)
		return true
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
		throw error
	}
}

/** Move one validated worktree parent aside before recursive removal. Renaming a
 * replaced parent symlink only moves the link; it never moves or removes its target. */
async function removeOwnedWorktreeFallback(runDir: string, checkoutPath: string): Promise<void> {
	const unsafe = (detail: string) =>
		new Error(`Refusing reviewer worktree fallback removal outside review-owned state: ${detail}`)
	if (!contained(runDir, checkoutPath) || checkoutPath === runDir)
		throw unsafe("the checkout path escapes the run root.")
	const parent = dirname(checkoutPath)
	if (!contained(runDir, parent) || parent === runDir) throw unsafe("the checkout has no owned parent directory.")

	const rootMetadata = await lstat(runDir)
	if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory())
		throw unsafe("the run root is not a real directory.")
	let current = runDir
	for (const component of relative(runDir, checkoutPath).split(/[\\/]/).filter(Boolean)) {
		current = join(current, component)
		const metadata = await lstat(current).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
			throw error
		})
		if (metadata === undefined) return
		if (metadata.isSymbolicLink()) throw unsafe(`${current} is a symlink.`)
		if (current !== checkoutPath && !metadata.isDirectory()) throw unsafe(`${current} is not a directory.`)
	}
	const [resolvedRoot, resolvedParent] = await Promise.all([realpath(runDir), realpath(parent)])
	if (!contained(resolvedRoot, resolvedParent) || resolvedRoot === resolvedParent) {
		throw unsafe("the resolved checkout parent escapes the run root.")
	}

	const quarantine = join(runDir, `.cleanup-${randomUUID()}`)
	await rename(parent, quarantine)
	await removeReviewTree(quarantine)
}

async function reviewOwnerState(manifest: WorktreeManifest): Promise<"live" | "dead" | "unknown"> {
	if (manifest.ownerPid === undefined || manifest.ownerHost === undefined || manifest.ownerStart === undefined) {
		return "unknown"
	}
	if (
		typeof manifest.ownerPid !== "number" ||
		!Number.isSafeInteger(manifest.ownerPid) ||
		manifest.ownerPid < 1 ||
		typeof manifest.ownerHost !== "string" ||
		manifest.ownerHost.length === 0 ||
		typeof manifest.ownerStart !== "string" ||
		manifest.ownerStart.length === 0
	) {
		throw new Error("Reviewer worktree manifest has an unsafe owner identity.")
	}
	// Hostnames can change with the network. Only the caller's age cutoff may
	// authorize reclaiming a foreign host's unverifiable manifest.
	if (manifest.ownerHost !== currentReviewHost()) return "unknown"
	try {
		process.kill(manifest.ownerPid, 0)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return "dead"
		return "unknown"
	}
	try {
		return (await reviewProcessStartIdentity(manifest.ownerPid)) === manifest.ownerStart ? "live" : "dead"
	} catch {
		return "unknown"
	}
}

async function serializeRepository<T>(repository: string, operation: () => Promise<T>): Promise<T> {
	const previous = repositoryTails.get(repository) ?? Promise.resolve()
	let release!: () => void
	const current = new Promise<void>((resolveRelease) => {
		release = resolveRelease
	})
	const tail = previous.catch(() => {}).then(() => current)
	repositoryTails.set(repository, tail)
	await previous.catch(() => {})
	try {
		return await operation()
	} finally {
		release()
		if (repositoryTails.get(repository) === tail) repositoryTails.delete(repository)
	}
}

async function atomicJson(path: string, value: unknown, exclusive = false): Promise<void> {
	const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
	const handle = await open(temporary, "wx", 0o600)
	try {
		await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8")
		await handle.sync()
	} finally {
		await handle.close()
	}
	try {
		if (exclusive) await link(temporary, path)
		else await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true }).catch(() => {})
	}
}

function safeName(id: string): string {
	const readable =
		id
			.replace(/[^A-Za-z0-9_.-]+/g, "-")
			.replace(/^[-.]+|[-.]+$/g, "")
			.slice(0, 48) || "reviewer"
	return `${readable}-${createHash("sha256").update(id).digest("hex").slice(0, 10)}`
}

function revisionSha(revision: ReviewRevision, baseSha: string, headSha: string): string {
	return revision === "base" ? baseSha : headSha
}

export function reviewWorktreeScratchDir(checkoutPath: string): string {
	return join(dirname(checkoutPath), "scratch")
}

class WorktreePool implements ReviewWorktreePool {
	private readonly worktrees = new Map<string, ReviewWorktree>()
	private readonly entries = new Map<string, WorktreeManifestEntry>()
	private readonly pending = new Map<string, Promise<ReviewWorktree>>()
	private readonly waiters: Array<{
		id: string
		signal?: AbortSignal
		onAbort?: () => void
		resolve: (lease: ReviewWorktreeLease) => void
		reject: (error: unknown) => void
	}> = []
	private activeLeases = 0
	private cleaned = false
	private checkoutSettlementFailed = false
	private interruptedDrain?: Promise<void>
	private cleanupPromise?: Promise<void>

	constructor(
		readonly scope: ReviewWorktreeOptions["target"]["scope"],
		readonly runDir: string,
		private readonly repository: string,
		private readonly concurrency: number,
		private readonly releaseTarget: () => Promise<void>,
		private readonly manifest: WorktreeManifest,
		private readonly signal?: AbortSignal,
		private readonly crashPoint?: ReviewWorktreeOptions["worktreeCrashPoint"],
	) {
		this.signal?.addEventListener(
			"abort",
			() => {
				// Git receives this same signal and starts stopping owned checkout writers.
				// Drain them now, but leave deletion to the runner after its agents settle.
				this.interruptedDrain = this.drainPendingCheckouts()
				void this.interruptedDrain.catch(() => {})
			},
			{ once: true },
		)
	}

	async getWorktree(
		id: string,
		options: { kind?: ReviewCheckoutKind; revision?: ReviewRevision } = {},
	): Promise<ReviewWorktree> {
		if (this.cleaned) throw new Error("Reviewer worktrees have already been cleaned up.")
		if (!id) throw new Error("A reviewer or check worktree requires a stable non-empty ID.")
		const kind = options.kind ?? "reviewer"
		const revision = options.revision ?? "head"
		const key = `${kind}:${revision}:${id}`
		const existing = this.worktrees.get(key)
		if (existing) return existing
		const pending = this.pending.get(key)
		if (pending) return pending
		const creation = this.createWorktree(key, id, kind, revision).finally(() => this.pending.delete(key))
		this.pending.set(key, creation)
		return creation
	}

	private async createWorktree(
		key: string,
		id: string,
		kind: ReviewCheckoutKind,
		revision: ReviewRevision,
	): Promise<ReviewWorktree> {
		return serializeRepository(this.repository, async () => {
			const existing = this.worktrees.get(key)
			if (existing) return existing
			const directory = join(this.runDir, safeName(key))
			const path = join(directory, "checkout")
			const worktreeBase = {
				id,
				kind,
				revision,
				path,
				scratchDir: reviewWorktreeScratchDir(path),
				pinnedSha: revisionSha(revision, this.manifest.baseSha, this.manifest.headSha),
			}
			const entry: WorktreeManifestEntry = {
				id,
				kind,
				revision,
				path,
				pinnedSha: worktreeBase.pinnedSha,
				status: "pending",
			}
			try {
				await mkdir(directory, { recursive: true, mode: 0o700 })
				this.entries.set(key, entry)
				this.manifest.worktrees = [...this.entries.values()]
				this.manifest.updatedAt = Date.now()
				await atomicJson(join(this.runDir, MANIFEST), this.manifest)
				await this.crashPoint?.("before-add", { path, runDir: this.runDir })
				await gitText(this.repository, ["worktree", "add", "--quiet", "--detach", path, worktreeBase.pinnedSha], {
					signal: this.signal,
					timeout: GIT_NO_TIMEOUT,
					processGroup: "owned",
				})
				await this.crashPoint?.("after-add", { path, runDir: this.runDir })
				const gitAdminDir = await captureReviewWorktreeGitAdmin(path, this.signal)
				await mkdir(worktreeBase.scratchDir, { recursive: true, mode: 0o700 })
				entry.gitAdminDir = gitAdminDir
				entry.status = "ready"
				this.entries.set(key, entry)
				this.manifest.worktrees = [...this.entries.values()]
				this.manifest.updatedAt = Date.now()
				await atomicJson(join(this.runDir, MANIFEST), this.manifest)
				const worktree: ReviewWorktree = { ...worktreeBase, gitAdminDir }
				this.worktrees.set(key, worktree)
				return worktree
			} catch (error) {
				if (error instanceof GitProcessGroupCleanupError) this.checkoutSettlementFailed = true
				if (!this.signal?.aborted) {
					await removeReviewTree(path).catch(() => {})
					await gitText(this.repository, ["worktree", "prune"], reviewCleanupGitOptions()).catch(() => {})
				}
				throw error
			}
		})
	}

	async leaseReviewer(id: string, options: { signal?: AbortSignal } = {}): Promise<ReviewWorktreeLease> {
		if (this.cleaned) throw new Error("Reviewer worktrees have already been cleaned up.")
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("Reviewer worktree lease was cancelled.")
		await this.getWorktree(id, { kind: "reviewer", revision: "head" })
		if (this.cleaned) throw new Error("Reviewer worktrees have already been cleaned up.")
		if (options.signal?.aborted) throw options.signal.reason ?? new Error("Reviewer worktree lease was cancelled.")
		return new Promise<ReviewWorktreeLease>((resolveLease, reject) => {
			const waiter: (typeof this.waiters)[number] = {
				id,
				signal: options.signal,
				resolve: resolveLease,
				reject,
			}
			if (options.signal) {
				waiter.onAbort = () => {
					const index = this.waiters.indexOf(waiter)
					if (index >= 0) this.waiters.splice(index, 1)
					reject(options.signal?.reason ?? new Error("Reviewer worktree lease was cancelled."))
					this.drainLeases()
				}
				options.signal.addEventListener("abort", waiter.onAbort, { once: true })
			}
			this.waiters.push(waiter)
			this.drainLeases()
		})
	}

	private drainLeases(): void {
		while (!this.cleaned && this.activeLeases < this.concurrency && this.waiters.length) {
			const waiter = this.waiters.shift()
			if (!waiter) continue
			if (waiter.signal?.aborted) {
				waiter.signal.removeEventListener("abort", waiter.onAbort ?? (() => {}))
				waiter.reject(waiter.signal.reason ?? new Error("Reviewer worktree lease was cancelled."))
				continue
			}
			waiter.signal?.removeEventListener("abort", waiter.onAbort ?? (() => {}))
			this.activeLeases += 1
			void this.getWorktree(waiter.id).then(
				(worktree) => {
					let released = false
					waiter.resolve({
						worktree,
						release: () => {
							if (released) return
							released = true
							this.activeLeases = Math.max(0, this.activeLeases - 1)
							this.drainLeases()
						},
					})
				},
				(error) => {
					this.activeLeases = Math.max(0, this.activeLeases - 1)
					waiter.reject(error)
					this.drainLeases()
				},
			)
		}
	}

	private async drainPendingCheckouts(): Promise<void> {
		const creations = [...this.pending.values()]
		if (this.checkoutSettlementFailed) {
			throw new Error("An interrupted reviewer checkout process could not be reaped; its manifest was retained.")
		}
		if (creations.length === 0) return
		const signal = AbortSignal.timeout(REVIEW_CLEANUP_GIT_TIMEOUT_MS)
		let onTimeout!: () => void
		const timeout = new Promise<never>((_resolve, reject) => {
			onTimeout = () => reject(new Error("Timed out draining in-flight reviewer checkout processes."))
			signal.addEventListener("abort", onTimeout, { once: true })
		})
		try {
			if (signal.aborted) onTimeout()
			await Promise.race([Promise.allSettled(creations).then(() => undefined), timeout])
		} finally {
			signal.removeEventListener("abort", onTimeout)
		}
		if (this.checkoutSettlementFailed) {
			throw new Error("An interrupted reviewer checkout process could not be reaped; its manifest was retained.")
		}
	}

	private async removeAfterDrain(): Promise<void> {
		await serializeRepository(this.repository, async () => {
			const failures: unknown[] = []
			for (const entry of [...this.entries.values()].reverse()) {
				const removalErrors: unknown[] = []
				let fallbackFailed = false
				try {
					if (await pathExists(entry.path)) {
						await gitText(this.repository, ["worktree", "remove", "--force", entry.path], {
							...reviewCleanupGitOptions(),
						})
					}
				} catch (error) {
					removalErrors.push(error)
					try {
						await removeOwnedWorktreeFallback(this.runDir, entry.path)
					} catch (fallbackError) {
						fallbackFailed = true
						removalErrors.push(fallbackError)
					}
				}
				try {
					if (fallbackFailed || (await pathExists(entry.path))) {
						failures.push(
							new AggregateError(removalErrors, `Could not remove reviewer worktree checkout ${entry.path}.`),
						)
					}
				} catch (error) {
					removalErrors.push(error)
					failures.push(
						new AggregateError(removalErrors, `Could not verify reviewer worktree checkout removal ${entry.path}.`),
					)
				}
			}
			// Stale registrations alone must not pin the target, but a failed prune
			// remains actionable and retains its manifest for a later recovery sweep.
			let pruneFailure: unknown
			try {
				await gitText(this.repository, ["worktree", "prune"], reviewCleanupGitOptions())
			} catch (error) {
				pruneFailure = error
			}
			if (failures.length === 0 && pruneFailure !== undefined) {
				this.cleaned = false
				const retainedFailures: unknown[] = [
					new AggregateError(
						[pruneFailure],
						"Could not prune reviewer worktree registrations; retry the recovery sweep.",
					),
				]
				try {
					await removeRunContentsExceptManifest(this.runDir)
				} catch (error) {
					retainedFailures.push(error)
				}
				try {
					await this.releaseTarget()
				} catch (error) {
					retainedFailures.push(error)
				}
				throw new AggregateError(
					retainedFailures,
					"Could not finish reviewer worktree cleanup; the run manifest was retained for recovery.",
				)
			}
			if (pruneFailure !== undefined) {
				failures.push(new AggregateError([pruneFailure], "Could not prune reviewer worktree registrations."))
			}
			if (failures.length) {
				this.cleaned = false
				const suffix = this.manifest.snapshotRef ? "; the snapshot ref remains pinned." : "."
				throw new AggregateError(failures, `Could not remove every reviewer worktree${suffix}`)
			}
			await removeRunContentsExceptManifest(this.runDir)
			await this.releaseTarget()
			await removeReviewTree(this.runDir)
		})
	}

	cleanup = (): Promise<void> => {
		if (this.cleanupPromise) return this.cleanupPromise
		this.cleaned = true
		for (const waiter of this.waiters.splice(0)) {
			waiter.signal?.removeEventListener("abort", waiter.onAbort ?? (() => {}))
			waiter.reject(new Error("Reviewer worktrees were cleaned up before a lease became available."))
		}
		const operation = (this.interruptedDrain ?? this.drainPendingCheckouts()).then(() => this.removeAfterDrain())
		this.cleanupPromise = operation.catch((error) => {
			this.cleanupPromise = undefined
			throw error
		})
		return this.cleanupPromise
	}
}

export async function createReviewWorktreePool(options: ReviewWorktreeOptions): Promise<ReviewWorktreePool> {
	let runDir: string | undefined
	try {
		if (!Number.isSafeInteger(options.concurrency ?? 1) || (options.concurrency ?? 1) < 1) {
			throw new Error("Reviewer worktree concurrency must be a positive integer.")
		}
		options.signal?.throwIfAborted()
		const repository = await repositoryRoot(options.target.scope.checkoutPath, options.signal)
		const rootParent = await checkedDirectory(resolve(options.rootDir ?? DEFAULT_ROOT))
		const contextDir = resolve(options.target.scope.contextDir)
		const outputDir = resolve(options.outputDir)
		assertOutside(repository, contextDir, outputDir, rootParent)
		runDir = join(rootParent, `${safeName(basename(repository))}-${randomUUID()}`)
		await mkdir(runDir, { mode: 0o700 })
		const scope = options.target.scope
		const owner = await currentReviewOwnerIdentity()
		const manifest: WorktreeManifest = {
			schema_version: MANIFEST_VERSION,
			repository,
			contextDir,
			outputDir,
			baseSha: scope.pinned.baseSha,
			headSha: scope.pinned.headSha,
			...(scope.pinned.snapshotRef ? { snapshotRef: scope.pinned.snapshotRef } : {}),
			ownerPid: process.pid,
			ownerHost: owner.hostname,
			ownerStart: owner.startIdentity,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			worktrees: [],
		}
		await atomicJson(join(runDir, MANIFEST), manifest, true)
		return new WorktreePool(
			scope,
			runDir,
			repository,
			options.concurrency ?? 1,
			options.target.cleanup,
			manifest,
			options.signal,
			options.worktreeCrashPoint,
		)
	} catch (error) {
		const cleanupErrors: unknown[] = []
		if (runDir) {
			try {
				await removeReviewTree(runDir)
			} catch (cleanupError) {
				cleanupErrors.push(cleanupError)
			}
		}
		try {
			await options.target.cleanup()
		} catch (cleanupError) {
			cleanupErrors.push(cleanupError)
		}
		if (cleanupErrors.length > 0) {
			const cleanup =
				cleanupErrors.length === 1
					? cleanupErrors[0]
					: new AggregateError(cleanupErrors, "Could not clean up the incomplete reviewer worktree pool.")
			throw withCleanupError(error, cleanup)
		}
		throw error
	}
}

function parseManifest(runDir: string, value: unknown): WorktreeManifest {
	if (!value || typeof value !== "object") throw new Error("Reviewer worktree manifest is not an object.")
	const manifest = value as Partial<WorktreeManifest>
	if (manifest.schema_version !== MANIFEST_VERSION || typeof manifest.repository !== "string") {
		throw new Error("Reviewer worktree manifest has an unsupported schema.")
	}
	for (const key of ["contextDir", "outputDir", "baseSha", "headSha"] as const) {
		if (typeof manifest[key] !== "string") throw new Error(`Reviewer worktree manifest has no ${key}.`)
	}
	if (!Array.isArray(manifest.worktrees)) throw new Error("Reviewer worktree manifest has no worktree list.")
	for (const entry of manifest.worktrees) {
		if (!entry || typeof entry.path !== "string" || !contained(runDir, entry.path) || entry.path === runDir) {
			throw new Error("Reviewer worktree manifest contains an unsafe path.")
		}
	}
	return manifest as WorktreeManifest
}

async function removeRunContentsExceptManifest(runDir: string): Promise<void> {
	for (const entry of await readdir(runDir)) {
		if (entry === MANIFEST) continue
		await removeReviewTree(join(runDir, entry))
	}
}

async function ownedReviewWorktreeRegistrations(
	repository: string,
	runDir: string,
	signal?: AbortSignal,
): Promise<string[]> {
	const output = await gitText(repository, ["worktree", "list", "--porcelain"], { signal })
	return output
		.split("\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length))
		.filter((path) => contained(runDir, path))
}

/** Reclaim only manifest-owned runs older than the caller's cutoff. Snapshot refs
 * are released after the old checkouts and their administrative metadata are gone. */
export async function recoverReviewWorktrees(
	options: RecoverReviewWorktreesOptions,
): Promise<RecoveredReviewWorktrees[]> {
	if (!Number.isFinite(options.olderThanMs) || options.olderThanMs < 0) {
		throw new Error("olderThanMs must be a finite, non-negative number.")
	}
	const requestedRoot = resolve(options.rootDir ?? DEFAULT_ROOT)
	if (!(await pathExists(requestedRoot))) return []
	const root = await realpath(requestedRoot)
	const cutoff = Date.now() - options.olderThanMs
	const recovered: RecoveredReviewWorktrees[] = []
	for (const directory of await readdir(root, { withFileTypes: true })) {
		if (!directory.isDirectory()) continue
		const runDir = join(root, directory.name)
		try {
			const manifestPath = join(runDir, MANIFEST)
			if (!(await pathExists(manifestPath))) continue
			const metadata = await stat(manifestPath)
			const manifest = parseManifest(runDir, JSON.parse(await readFile(manifestPath, "utf8")))
			const ownerState = await reviewOwnerState(manifest)
			if (ownerState === "live") continue
			// A zero age threshold is used for local crash recovery, never as evidence
			// that a foreign or otherwise unverifiable owner can be reclaimed.
			if (ownerState === "unknown" && (options.olderThanMs === 0 || metadata.mtimeMs > cutoff)) continue
			await serializeRepository(manifest.repository, async () => {
				if (!(await pathExists(manifest.repository))) {
					await removeReviewTree(runDir)
					recovered.push({
						runDir,
						repository: manifest.repository,
						removedWorktrees: manifest.worktrees.map((entry) => entry.path),
					})
					return
				}
				const ownedPaths = await ownedReviewWorktreeRegistrations(manifest.repository, runDir, options.signal)
				const paths = new Set([...manifest.worktrees.map((entry) => entry.path), ...ownedPaths])
				const removedWorktrees: string[] = []
				for (const path of [...paths].reverse()) {
					if (await pathExists(path)) {
						const args = ["worktree", "remove", "--force", path] as const
						const result = await gitBytes(manifest.repository, args, {
							signal: options.signal,
							allowFailure: true,
							timeout: GIT_NO_TIMEOUT,
						})
						if (result.exitCode !== 0 && (await pathExists(join(path, ".git")))) {
							throw gitResultError(args, result)
						}
						await removeOwnedWorktreeFallback(runDir, path)
					}
					removedWorktrees.push(path)
				}
				await removeRunContentsExceptManifest(runDir)
				await gitText(manifest.repository, ["worktree", "prune"], {
					signal: options.signal,
					timeout: GIT_NO_TIMEOUT,
				})
				if (manifest.snapshotRef) {
					await cleanupReviewSnapshot({
						root: manifest.repository,
						ref: manifest.snapshotRef,
						expectedHeadSha: manifest.headSha,
						signal: options.signal,
					})
				}
				await removeReviewTree(runDir)
				recovered.push({
					runDir,
					repository: manifest.repository,
					removedWorktrees,
					...(manifest.snapshotRef ? { releasedSnapshotRef: manifest.snapshotRef } : {}),
				})
			})
		} catch (error) {
			options.signal?.throwIfAborted()
			console.warn(
				`Could not recover reviewer worktree run ${runDir}: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
	return recovered
}

export const REVIEW_WORKTREE_TESTING = { MANIFEST, MANIFEST_VERSION, DEFAULT_ROOT }
