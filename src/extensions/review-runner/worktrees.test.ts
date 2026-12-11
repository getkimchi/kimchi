import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { reviewProcessStartIdentity } from "../review-command/owner-identity.js"
import { REVIEW_CLEANUP_GIT_TIMEOUT_MS } from "../review-targets/git.js"
import { parseReviewTargetArgs } from "../review-targets/parser.js"
import { resolveReviewTarget } from "../review-targets/resolve.js"
import type { ExplicitReviewRequest, ResolvedReviewTarget } from "../review-targets/types.js"
import { createReviewWorktreePool, REVIEW_WORKTREE_TESTING, recoverReviewWorktrees } from "./worktrees.js"

const CRASH_FIXTURE = fileURLToPath(new URL("./worktrees-crash-fixture.ts", import.meta.url))

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function installGitWrapper(sandbox: string, script: string): void {
	const bin = join(sandbox, "git-wrapper")
	mkdirSync(bin, { recursive: true })
	const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
	const wrapper = join(bin, "git")
	writeFileSync(wrapper, `#!/bin/sh\n${script}\nexec "$REVIEW_TEST_REAL_GIT" "$@"\n`)
	execFileSync("chmod", ["+x", wrapper])
	vi.stubEnv("REVIEW_TEST_REAL_GIT", realGit)
	vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`)
}

function refExists(root: string, ref: string): boolean {
	try {
		git(root, "rev-parse", "--verify", ref)
		return true
	} catch {
		return false
	}
}

async function markManifestProcessExited(runDir: string): Promise<void> {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"])
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject)
		child.once("spawn", resolve)
	})
	if (child.pid === undefined) throw new Error("PID fixture did not expose a process ID")
	const ownerStart = await reviewProcessStartIdentity(child.pid)
	const closed = new Promise<void>((resolve, reject) => {
		child.once("error", reject)
		child.once("close", () => resolve())
	})
	child.kill("SIGKILL")
	await closed
	const manifestPath = join(runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
	writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, ownerPid: child.pid, ownerStart }, null, 2)}\n`)
}

function checkoutState(root: string) {
	return {
		head: git(root, "rev-parse", "HEAD"),
		branch: git(root, "symbolic-ref", "HEAD"),
		index: createHash("sha256")
			.update(readFileSync(git(root, "rev-parse", "--path-format=absolute", "--git-path", "index")))
			.digest("hex"),
		status: git(root, "status", "--porcelain=v2", "--untracked-files=all"),
		stash: git(root, "stash", "list", "--format=%H"),
	}
}

describe("review worktree lifecycle", () => {
	let sandbox: string
	let repo: string
	let contextDir: string
	let outputDir: string
	let rootDir: string
	let baseSha: string

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "review-worktrees-test-"))
		repo = join(sandbox, "repo")
		contextDir = join(sandbox, "review-context")
		outputDir = join(sandbox, "review-output")
		rootDir = join(sandbox, "worktrees")
		mkdirSync(repo)
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Reviewer Test")
		git(repo, "config", "user.email", "review@localhost")
		writeFileSync(join(repo, "file.txt"), "base\n")
		git(repo, "add", "file.txt")
		git(repo, "commit", "-m", "base")
		baseSha = git(repo, "rev-parse", "HEAD")
		writeFileSync(join(repo, "file.txt"), "base\nhead\n")
		git(repo, "add", "file.txt")
		git(repo, "commit", "-m", "head")
		writeFileSync(join(repo, "stash.txt"), "stash base\n")
		git(repo, "add", "stash.txt")
		git(repo, "stash", "push", "-m", "preserve")
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
		await recoverReviewWorktrees({ rootDir, olderThanMs: 0 }).catch(() => {})
		rmSync(sandbox, { recursive: true, force: true })
	})

	async function branchTarget(): Promise<ResolvedReviewTarget> {
		return resolveReviewTarget(parseReviewTargetArgs(["branch", "main", "--base", baseSha]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
	}

	it("isolates same-path edits, runs no checkout hook, and bounds leases", async () => {
		const hookMarker = join(sandbox, "post-checkout-ran")
		mkdirSync(join(repo, ".githooks"))
		writeFileSync(join(repo, ".githooks", "post-checkout"), `#!/bin/sh\nprintf ran > ${hookMarker}\n`)
		execFileSync("chmod", ["+x", join(repo, ".githooks", "post-checkout")])
		git(repo, "config", "core.hooksPath", ".githooks")
		const target = await branchTarget()
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir, concurrency: 1 })
		const before = checkoutState(repo)
		const [first, second] = await Promise.all([pool.getWorktree("one"), pool.getWorktree("two")])
		expect(first.path).not.toBe(second.path)
		expect(first.path.startsWith(repo)).toBe(false)
		expect(first).not.toHaveProperty("env")
		expect(first).not.toHaveProperty("homeDir")
		expect(first.scratchDir).toBe(join(dirname(first.path), "scratch"))
		expect(existsSync(first.scratchDir)).toBe(true)
		expect(first.gitAdminDir).toBe(realpathSync(resolve(first.path, git(first.path, "rev-parse", "--git-dir"))))
		const readyManifest = JSON.parse(readFileSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST), "utf8")) as {
			worktrees: Array<{ path: string; gitAdminDir?: string }>
		}
		expect(readyManifest.worktrees.find((entry) => entry.path === first.path)?.gitAdminDir).toBe(first.gitAdminDir)
		expect(git(first.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD")
		expect(git(first.path, "rev-parse", "HEAD")).toBe(target.scope.pinned.headSha)
		expect(existsSync(hookMarker)).toBe(false)

		writeFileSync(join(first.path, "focused.test"), "one")
		writeFileSync(join(second.path, "focused.test"), "two")
		expect(readFileSync(join(first.path, "focused.test"), "utf8")).toBe("one")
		expect(readFileSync(join(second.path, "focused.test"), "utf8")).toBe("two")

		const lease = await pool.leaseReviewer("one")
		const queued = pool.leaseReviewer("two")
		let acquired = false
		void queued.then(() => {
			acquired = true
		})
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(acquired).toBe(false)
		lease.release()
		const secondLease = await queued
		secondLease.release()
		expect(acquired).toBe(true)
		expect(checkoutState(repo)).toEqual(before)
		writeFileSync(join(first.scratchDir, "focused-output.txt"), "scratch output")
		await pool.cleanup()
		expect(existsSync(first.scratchDir)).toBe(false)
		expect(checkoutState(repo)).toEqual(before)
	})

	it("keeps every worktree outside the invoking checkout and its parent node_modules", async () => {
		const marker = join(repo, "node_modules", "review-parent-marker")
		mkdirSync(marker, { recursive: true })
		writeFileSync(join(marker, "package.json"), JSON.stringify({ name: "review-parent-marker", main: "index.js" }))
		writeFileSync(join(marker, "index.js"), "module.exports = 'from invoking checkout'\n")
		const invokingRequire = createRequire(join(repo, "package.json"))
		expect(invokingRequire("review-parent-marker")).toBe("from invoking checkout")
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktrees = await Promise.all([pool.getWorktree("one"), pool.getWorktree("two")])
		for (const worktree of worktrees) {
			expect(relative(realpathSync(repo), realpathSync(worktree.path)).startsWith("..")).toBe(true)
			const reviewRequire = createRequire(join(worktree.path, "package.json"))
			expect(() => reviewRequire("review-parent-marker")).toThrow(/Cannot find module 'review-parent-marker'/)
		}
		await pool.cleanup()
	})

	it("captures git admin paths when the repository path contains a newline", async () => {
		const newlineRepo = join(sandbox, "repo\nwith-newline")
		renameSync(repo, newlineRepo)
		repo = newlineRepo
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("newline-repository")
		const expectedAdminDir = git(worktree.path, "rev-parse", "--path-format=absolute", "--git-dir")
		expect(worktree.gitAdminDir).toBe(realpathSync(expectedAdminDir))
		expect(worktree.gitAdminDir).toContain("\n")
		await pool.cleanup()
	})

	it("allows slow worktree add and remove to finish without a live timeout", async () => {
		installGitWrapper(sandbox, `case " $* " in\n *" worktree add "*|*" worktree remove "*) sleep 0.1 ;;\nesac`)
		const cleanupTimeout = AbortSignal.timeout.bind(AbortSignal)
		const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
			if (milliseconds !== REVIEW_CLEANUP_GIT_TIMEOUT_MS) {
				throw new Error(`Unexpected live Git timeout: ${milliseconds}`)
			}
			return cleanupTimeout(milliseconds)
		})
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("slow")
		expect(existsSync(worktree.path)).toBe(true)
		await pool.cleanup()
		expect(existsSync(worktree.path)).toBe(false)
		expect(timeout).toHaveBeenCalled()
	})

	it("falls back to direct directory removal and continues after Git remove failures", async () => {
		const attempts = join(sandbox, "remove-attempts")
		installGitWrapper(
			sandbox,
			`case " $* " in\n *" worktree remove "*) printf '%s\\n' "$*" >> "$REVIEW_TEST_REMOVE_ATTEMPTS"; exit 86 ;;\nesac`,
		)
		vi.stubEnv("REVIEW_TEST_REMOVE_ATTEMPTS", attempts)
		const resolved = await branchTarget()
		const release = vi.fn(resolved.cleanup)
		const pool = await createReviewWorktreePool({
			target: { ...resolved, cleanup: release },
			outputDir,
			rootDir,
			concurrency: 2,
		})
		const worktrees = await Promise.all([pool.getWorktree("one"), pool.getWorktree("two")])
		await expect(pool.cleanup()).resolves.toBeUndefined()
		expect(release).toHaveBeenCalledTimes(1)
		expect(readFileSync(attempts, "utf8").trim().split("\n")).toHaveLength(2)
		for (const worktree of worktrees) expect(existsSync(worktree.path)).toBe(false)
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(worktrees[0]?.path ?? "")
		expect(existsSync(pool.runDir)).toBe(false)
	})

	it.skipIf(process.platform === "win32")("refuses fallback removal through a replaced parent symlink", async () => {
		installGitWrapper(sandbox, `case " $* " in\n *" worktree remove "*) exit 86 ;;\nesac`)
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("replaced-parent")
		const parent = dirname(worktree.path)
		const originalParent = `${parent}-original`
		const unrelated = join(sandbox, "unrelated")
		const victim = join(unrelated, "checkout", "valuable.txt")
		mkdirSync(dirname(victim), { recursive: true })
		writeFileSync(victim, "must survive review cleanup\n")
		renameSync(parent, originalParent)
		symlinkSync(unrelated, parent, "dir")

		try {
			await expect(pool.cleanup()).rejects.toThrow("Could not remove every reviewer worktree")
			expect(readFileSync(victim, "utf8")).toBe("must survive review cleanup\n")
		} finally {
			rmSync(parent, { force: true })
			if (existsSync(originalParent)) renameSync(originalParent, parent)
			await pool.cleanup().catch(() => {})
		}
	})

	it.skipIf(process.platform === "win32")(
		"removes reviewer scratch trees containing nested read-only module-cache directories",
		async () => {
			const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
			const worktree = await pool.getWorktree("read-only-scratch")
			const moduleCache = join(worktree.scratchDir, "pkg", "mod", "cache", "download")
			mkdirSync(moduleCache, { recursive: true })
			writeFileSync(join(moduleCache, "module.zip"), "read-only module content")
			chmodSync(moduleCache, 0o555)
			try {
				await expect(pool.cleanup()).resolves.toBeUndefined()
				expect(existsSync(worktree.scratchDir)).toBe(false)
				expect(existsSync(pool.runDir)).toBe(false)
			} finally {
				if (existsSync(moduleCache)) chmodSync(moduleCache, 0o755)
				await pool.cleanup().catch(() => {})
			}
		},
	)

	it("retains the run manifest for prune retry after checkout removal succeeds", async () => {
		const pruneAttempts = join(sandbox, "prune-attempts")
		installGitWrapper(
			sandbox,
			`case " $* " in\n *" worktree prune "*) printf '%s\\n' "$*" >> "$REVIEW_TEST_PRUNE_ATTEMPTS"; if [ ! -f "$REVIEW_TEST_PRUNE_FAILED" ]; then touch "$REVIEW_TEST_PRUNE_FAILED"; printf '%s\\n' 'fatal: prune locked' >&2; exit 87; fi ;;\nesac`,
		)
		vi.stubEnv("REVIEW_TEST_PRUNE_ATTEMPTS", pruneAttempts)
		vi.stubEnv("REVIEW_TEST_PRUNE_FAILED", join(sandbox, "prune-failed"))
		const resolved = await branchTarget()
		const release = vi.fn(resolved.cleanup)
		const pool = await createReviewWorktreePool({
			target: { ...resolved, cleanup: release },
			outputDir,
			rootDir,
		})
		const worktree = await pool.getWorktree("prune-retry")

		await expect(pool.cleanup()).rejects.toThrow("run manifest was retained for recovery")
		expect(existsSync(worktree.path)).toBe(false)
		expect(existsSync(worktree.scratchDir)).toBe(false)
		expect(existsSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST))).toBe(true)
		expect(release).toHaveBeenCalledTimes(1)
		expect(readFileSync(pruneAttempts, "utf8").trim().split("\n")).toHaveLength(1)

		await markManifestProcessExited(pool.runDir)
		await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 0 })).resolves.toEqual([
			expect.objectContaining({ runDir: pool.runDir, removedWorktrees: [worktree.path] }),
		])
		expect(existsSync(pool.runDir)).toBe(false)
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(worktree.path)
	})

	it("skips creation prune after abort and leaves pruning to bounded cleanup", async () => {
		const pruneCalled = join(sandbox, "creation-prune-called")
		installGitWrapper(
			sandbox,
			`case " $* " in\n *" worktree prune "*) printf called > "$REVIEW_TEST_CREATION_PRUNE_CALLED";;\nesac`,
		)
		vi.stubEnv("REVIEW_TEST_CREATION_PRUNE_CALLED", pruneCalled)
		const controller = new AbortController()
		const pool = await createReviewWorktreePool({
			target: await branchTarget(),
			outputDir,
			rootDir,
			signal: controller.signal,
			worktreeCrashPoint: (point) => {
				if (point !== "before-add") return
				const reason = new Error("initial checkout cancelled")
				controller.abort(reason)
				throw reason
			},
		})
		try {
			await expect(pool.getWorktree("aborted")).rejects.toThrow("initial checkout cancelled")
			expect(existsSync(pruneCalled)).toBe(false)
		} finally {
			await pool.cleanup()
		}
	})

	it("removes a pending entry whose interrupted add left a partial checkout", async () => {
		writeFileSync(join(repo, "file.txt"), "pending working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		let pendingPath = ""
		const pool = await createReviewWorktreePool({
			target,
			outputDir,
			rootDir,
			worktreeCrashPoint: (point, details) => {
				if (point !== "before-add") return
				pendingPath = details.path
				throw new Error("add interrupted")
			},
		})
		await expect(pool.getWorktree("pending")).rejects.toThrow("add interrupted")
		const manifest = JSON.parse(readFileSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST), "utf8")) as {
			worktrees: Array<{ path: string; status: string }>
		}
		expect(manifest.worktrees).toEqual([expect.objectContaining({ path: pendingPath, status: "pending" })])
		mkdirSync(pendingPath, { recursive: true })
		writeFileSync(join(pendingPath, "partial.txt"), "incomplete checkout\n")
		await expect(pool.cleanup()).resolves.toBeUndefined()
		expect(existsSync(pendingPath)).toBe(false)
		expect(existsSync(pool.runDir)).toBe(false)
		expect(refExists(repo, target.scope.pinned.snapshotRef ?? "")).toBe(false)
	})

	it("drains an interrupted add before removing its pending checkout and manifest", async () => {
		const startedMarker = join(sandbox, "pool-add-started")
		const finishedMarker = join(sandbox, "pool-add-finished")
		installGitWrapper(
			sandbox,
			`case " $* " in\n *" worktree add "*)\n  ( trap 'printf interrupted > "$REVIEW_TEST_POOL_ADD_FINISHED"; exit 143' TERM; printf started > "$REVIEW_TEST_POOL_ADD_STARTED"; sleep 0.3; "$REVIEW_TEST_REAL_GIT" "$@"; printf finished > "$REVIEW_TEST_POOL_ADD_FINISHED" ) > /dev/null 2>&1 &\n  child=$!\n  trap 'exit 143' TERM INT HUP\n  wait "$child"\n  exit $?\n ;;\nesac`,
		)
		vi.stubEnv("REVIEW_TEST_POOL_ADD_STARTED", startedMarker)
		vi.stubEnv("REVIEW_TEST_POOL_ADD_FINISHED", finishedMarker)
		const controller = new AbortController()
		const pool = await createReviewWorktreePool({
			target: await branchTarget(),
			outputDir,
			rootDir,
			signal: controller.signal,
		})
		const creating = pool.getWorktree("interrupted")
		const deadline = Date.now() + 5_000
		while (!existsSync(startedMarker)) {
			if (Date.now() > deadline) throw new Error("Timed out starting the worktree add")
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		const manifest = JSON.parse(readFileSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST), "utf8")) as {
			worktrees: Array<{ path: string; status: string }>
		}
		const pendingPath = manifest.worktrees[0]?.path
		expect(manifest.worktrees).toEqual([expect.objectContaining({ path: pendingPath, status: "pending" })])
		controller.abort(new Error("interrupt checkout setup"))
		await expect(creating).rejects.toThrow()
		await expect(pool.cleanup()).resolves.toBeUndefined()
		while (!existsSync(finishedMarker)) {
			if (Date.now() > deadline) throw new Error("Timed out draining the worktree add")
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		expect(pendingPath).toBeDefined()
		expect(existsSync(pendingPath ?? "")).toBe(false)
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(pendingPath)
		expect(existsSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST))).toBe(false)
		expect(existsSync(pool.runDir)).toBe(false)
	})

	it("removes worktrees before the snapshot ref and makes cleanup idempotent", async () => {
		writeFileSync(join(repo, "file.txt"), "working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		let releaseCalls = 0
		const pool = await createReviewWorktreePool({
			target: {
				...target,
				cleanup: async () => {
					releaseCalls++
					for (const entry of [first, verifier]) {
						expect(existsSync(entry.path)).toBe(false)
						expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(entry.path)
					}
					await target.cleanup()
				},
			},
			outputDir,
			rootDir,
		})
		const first = await pool.getWorktree("writer")
		const verifier = await pool.getWorktree("comparison-head", { kind: "orchestrator" })
		expect(target.scope.pinned.snapshotRef).toBeDefined()
		await Promise.all([pool.cleanup(), pool.cleanup()])
		expect(releaseCalls).toBe(1)
		expect(existsSync(pool.runDir)).toBe(false)
		expect(refExists(repo, target.scope.pinned.snapshotRef ?? "")).toBe(false)
		expect(checkoutState(repo).stash).not.toBe("")
	})

	it("recovers a crashed run and releases its snapshot after the old worktree", async () => {
		writeFileSync(join(repo, "file.txt"), "interrupted working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const worktree = await pool.getWorktree("crashed")
		const snapshotRef = target.scope.pinned.snapshotRef
		expect(snapshotRef).toBeDefined()
		await markManifestProcessExited(pool.runDir)
		const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 0 })
		expect(recovered).toHaveLength(1)
		expect(recovered[0]).toMatchObject({
			runDir: pool.runDir,
			removedWorktrees: [worktree.path],
			releasedSnapshotRef: snapshotRef,
		})
		expect(existsSync(worktree.path)).toBe(false)
		expect(existsSync(pool.runDir)).toBe(false)
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(worktree.path)
		expect(refExists(repo, snapshotRef ?? "")).toBe(false)
	})

	it("reclaims a fresh dead-owner manifest while preserving live and unverifiable owners", async () => {
		const deadPool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const livePool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const unknownPool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const deadWorktree = await deadPool.getWorktree("dead")
		const liveWorktree = await livePool.getWorktree("live")
		const unknownWorktree = await unknownPool.getWorktree("unknown")
		try {
			await markManifestProcessExited(deadPool.runDir)
			const unknownManifestPath = join(unknownPool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
			const unknownManifest = JSON.parse(readFileSync(unknownManifestPath, "utf8")) as Record<string, unknown>
			writeFileSync(
				unknownManifestPath,
				`${JSON.stringify({ ...unknownManifest, ownerHost: "other-host" }, null, 2)}\n`,
			)

			const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 24 * 60 * 60 * 1000 })

			expect(recovered.map((run) => run.runDir)).toEqual([deadPool.runDir])
			expect(existsSync(deadWorktree.path)).toBe(false)
			expect(existsSync(deadPool.runDir)).toBe(false)
			expect(existsSync(liveWorktree.path)).toBe(true)
			expect(existsSync(livePool.runDir)).toBe(true)
			expect(existsSync(unknownWorktree.path)).toBe(true)
			expect(existsSync(unknownPool.runDir)).toBe(true)
		} finally {
			await deadPool.cleanup().catch(() => {})
			await livePool.cleanup()
			await unknownPool.cleanup()
		}
	})

	it("treats a matching PID with a different start identity as a dead owner", async () => {
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("reused-pid")
		const manifestPath = join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
		writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, ownerStart: "different-start" }, null, 2)}\n`)
		try {
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 24 * 60 * 60 * 1000 })).resolves.toEqual([
				expect.objectContaining({ runDir: pool.runDir, removedWorktrees: [worktree.path] }),
			])
			expect(existsSync(worktree.path)).toBe(false)
			expect(existsSync(pool.runDir)).toBe(false)
		} finally {
			await pool.cleanup().catch(() => {})
		}
	})

	it("reclaims an age-expired manifest when its owner cannot be verified", async () => {
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("missing-owner-old")
		const manifestPath = join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
		manifest.ownerStart = undefined
		writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
		const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
		utimesSync(manifestPath, old, old)
		try {
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 24 * 60 * 60 * 1000 })).resolves.toEqual([
				expect.objectContaining({ runDir: pool.runDir, removedWorktrees: [worktree.path] }),
			])
			expect(existsSync(worktree.path)).toBe(false)
			expect(existsSync(pool.runDir)).toBe(false)
		} finally {
			if (existsSync(pool.runDir)) await pool.cleanup()
		}
	})

	it("reclaims dead manifest state after its repository is deleted", async () => {
		writeFileSync(join(repo, "file.txt"), "deleted repository\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const worktree = await pool.getWorktree("writer")
		await markManifestProcessExited(pool.runDir)
		const canonicalRepository = realpathSync(repo)
		rmSync(repo, { recursive: true, force: true })
		const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 0 })
		expect(recovered).toHaveLength(1)
		expect(recovered[0]).toMatchObject({ runDir: pool.runDir, repository: canonicalRepository })
		expect(existsSync(pool.runDir)).toBe(false)
		expect(existsSync(worktree.path)).toBe(false)
	})

	it("preserves worktrees and snapshot refs owned by another live process", async () => {
		writeFileSync(join(repo, "file.txt"), "other live review\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const worktree = await pool.getWorktree("writer")
		const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
		const holderPid = holder.pid
		if (holderPid === undefined) throw new Error("Live-holder process has no PID")
		try {
			const ownerStart = await reviewProcessStartIdentity(holderPid)
			const manifestPath = join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
			manifest.ownerPid = holderPid
			manifest.ownerStart = ownerStart
			writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 0 })).resolves.toEqual([])
			expect(existsSync(pool.runDir)).toBe(true)
			expect(existsSync(worktree.path)).toBe(true)
			expect(refExists(repo, target.scope.pinned.snapshotRef ?? "")).toBe(true)
		} finally {
			await pool.cleanup()
			holder.kill("SIGKILL")
			await new Promise<void>((resolve) => holder.once("close", () => resolve()))
		}
	})

	it("preserves live worktrees for a foreign or unknown owner during wrap-up", async () => {
		writeFileSync(join(repo, "file.txt"), "hostname changed\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const worktree = await pool.getWorktree("writer")
		const manifestPath = join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST)
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
		try {
			manifest.ownerHost = "old-hostname.local"
			writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 0 })).resolves.toEqual([])
			expect(existsSync(worktree.path)).toBe(true)

			for (const key of ["ownerPid", "ownerHost", "ownerStart"]) delete manifest[key]
			writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 0 })).resolves.toEqual([])
			expect(existsSync(worktree.path)).toBe(true)
			expect(refExists(repo, target.scope.pinned.snapshotRef ?? "")).toBe(true)
		} finally {
			await pool.cleanup()
		}
	})

	it.each(["before-add", "after-add"] as const)("recovers a real crash %s registration", async (point) => {
		writeFileSync(join(repo, "file.txt"), `crash ${point}\n`)
		const child = spawn(process.execPath, ["--import", "tsx", CRASH_FIXTURE], {
			env: {
				...process.env,
				REVIEW_CRASH_REPOSITORY: repo,
				REVIEW_CRASH_OUTPUT: outputDir,
				REVIEW_CRASH_ROOT: rootDir,
				REVIEW_CRASH_CONTEXT: contextDir,
				REVIEW_CRASH_POINT: point,
			},
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		})
		let stderr = ""
		child.stderr?.setEncoding("utf8").on("data", (chunk) => {
			stderr = `${stderr}${chunk}`.slice(-8192)
		})
		const interrupted = await new Promise<{ path: string; runDir: string }>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error(`crash fixture timed out: ${stderr}`)), 20_000)
			child.once("message", (message: { path: string; runDir: string }) => {
				clearTimeout(timeout)
				resolve(message)
			})
			child.once("error", (error) => {
				clearTimeout(timeout)
				reject(error)
			})
			child.once("exit", (code) => {
				clearTimeout(timeout)
				reject(new Error(`crash fixture exited early (${code}): ${stderr}`))
			})
		})
		child.kill("SIGKILL")
		await new Promise<void>((resolve) => child.once("close", () => resolve()))
		const manifest = JSON.parse(readFileSync(join(interrupted.runDir, REVIEW_WORKTREE_TESTING.MANIFEST), "utf8")) as {
			worktrees: Array<{ path: string; status: string }>
		}
		expect(manifest.worktrees).toEqual([expect.objectContaining({ path: interrupted.path, status: "pending" })])
		const registrations = git(repo, "worktree", "list", "--porcelain")
		expect(registrations.includes(interrupted.path)).toBe(point === "after-add")
		const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 0 })
		expect(recovered).toHaveLength(1)
		expect(recovered[0]?.removedWorktrees).toContain(interrupted.path)
		expect(existsSync(interrupted.runDir)).toBe(false)
		expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(interrupted.path)
		expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/kimchi/review/snapshots/")).toBe("")
	}, 30_000)

	it("keeps the crash manifest when snapshot cleanup fails so recovery can retry", async () => {
		writeFileSync(join(repo, "file.txt"), "ref cleanup interruption\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const worktree = await pool.getWorktree("interrupted")
		const snapshotRef = target.scope.pinned.snapshotRef
		if (!snapshotRef) throw new Error("expected a snapshot ref")
		await markManifestProcessExited(pool.runDir)
		git(repo, "update-ref", snapshotRef, baseSha)
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 0 })).resolves.toEqual([])
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("no longer points"))
		expect(existsSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST))).toBe(true)
		expect(refExists(repo, snapshotRef)).toBe(true)

		git(repo, "update-ref", snapshotRef, target.scope.pinned.headSha)
		const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 0 })
		expect(recovered).toHaveLength(1)
		expect(recovered[0]?.removedWorktrees).toContain(worktree.path)
		expect(existsSync(pool.runDir)).toBe(false)
		expect(refExists(repo, snapshotRef)).toBe(false)
	})

	it("settles a lease when cleanup races checkout creation", async () => {
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const lease = pool.leaseReviewer("racing-reviewer")
		const outcome = lease.then(
			() => "resolved",
			() => "rejected",
		)
		await pool.cleanup()
		const settled = await Promise.race([
			outcome,
			new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 500)),
		])
		expect(settled).toBe("rejected")
	})

	it("continues recovery past a corrupt manifest", async () => {
		const pool = await createReviewWorktreePool({ target: await branchTarget(), outputDir, rootDir })
		const worktree = await pool.getWorktree("recoverable")
		await markManifestProcessExited(pool.runDir)
		const broken = join(rootDir, "aaa-broken")
		mkdirSync(broken, { recursive: true })
		writeFileSync(join(broken, REVIEW_WORKTREE_TESTING.MANIFEST), "")
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
		try {
			const recovered = await recoverReviewWorktrees({ rootDir, olderThanMs: 0 })
			expect(recovered.map((run) => run.runDir)).toEqual([pool.runDir])
			expect(existsSync(worktree.path)).toBe(false)
			expect(warning).toHaveBeenCalledWith(expect.stringContaining(broken))
		} finally {
			rmSync(broken, { recursive: true, force: true })
		}
	})

	it("does not reclaim an old manifest while its process is alive", async () => {
		writeFileSync(join(repo, "file.txt"), "live working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const snapshotRef = target.scope.pinned.snapshotRef ?? ""
		const pool = await createReviewWorktreePool({ target, outputDir, rootDir })
		const lease = await pool.leaseReviewer("live-reviewer")
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
		utimesSync(join(pool.runDir, REVIEW_WORKTREE_TESTING.MANIFEST), old, old)
		try {
			await expect(recoverReviewWorktrees({ rootDir, olderThanMs: 60 * 60 * 1000 })).resolves.toEqual([])
			expect(existsSync(lease.worktree.path)).toBe(true)
			expect(refExists(repo, snapshotRef)).toBe(true)
		} finally {
			lease.release()
			await pool.cleanup().catch(() => {})
		}
	})

	it("releases the target when pool creation fails before manifest setup", async () => {
		writeFileSync(join(repo, "file.txt"), "uncommitted working tree\n")
		const target = await resolveReviewTarget(parseReviewTargetArgs(["working-tree"]) as ExplicitReviewRequest, {
			root: repo,
			contextDir,
		})
		const snapshotRef = target.scope.pinned.snapshotRef ?? ""
		expect(snapshotRef).not.toBe("")
		try {
			await expect(createReviewWorktreePool({ target, outputDir, rootDir: join(repo, "nested") })).rejects.toThrow(
				"must be separate from the checkout",
			)
			expect(refExists(repo, snapshotRef)).toBe(false)
		} finally {
			await target.cleanup()
		}
	})
})
