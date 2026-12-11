import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as noTerminalProcess from "../../utils/no-terminal-process.js"
import {
	GIT_NO_TIMEOUT,
	GitCommandError,
	gitResultError,
	gitText,
	REVIEW_CLEANUP_GIT_TIMEOUT_MS,
	repositoryRoot,
	reviewCleanupGitOptions,
	withReviewTargetFetchAuthorization,
} from "./git.js"

vi.mock("../../utils/no-terminal-process.js", async (importOriginal) => {
	const actual = await importOriginal<typeof noTerminalProcess>()
	return { ...actual, execFileNoTerminal: vi.fn(actual.execFileNoTerminal) }
})

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

describe("review target Git execution", () => {
	let sandbox: string
	let repo: string

	beforeEach(() => {
		sandbox = mkdtempSync(join(tmpdir(), "review-git-test-"))
		repo = join(sandbox, "repository")
		mkdirSync(repo)
		const home = join(sandbox, "home")
		mkdirSync(home)
		const globalConfig = join(sandbox, "global.gitconfig")
		writeFileSync(globalConfig, "")
		for (const [name, value] of Object.entries({
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: globalConfig,
			HOME: home,
			XDG_CONFIG_HOME: join(sandbox, "config"),
		}))
			vi.stubEnv(name, value)
		git(repo, "init", "--initial-branch=main")
		git(repo, "config", "user.name", "Example Test")
		git(repo, "config", "user.email", "review@example.invalid")
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(sandbox, { recursive: true, force: true })
	})

	it("creates an unfiltered worktree when a configured filter is required", async () => {
		writeFileSync(join(repo, ".gitattributes"), "*.dat filter=example-filter\n")
		writeFileSync(join(repo, "data.dat"), "original blob\n")
		git(repo, "add", ".gitattributes", "data.dat")
		git(repo, "commit", "-m", "base")
		git(repo, "config", "filter.example-filter.smudge", "printf transformed")
		git(repo, "config", "filter.example-filter.required", "true")

		const checkout = join(sandbox, "checkout")
		await gitText(repo, ["worktree", "add", "--quiet", "--detach", checkout, "HEAD"])

		expect(readFileSync(join(checkout, "data.dat"), "utf8")).toBe("original blob\n")
	})

	it("starts non-owned Git processes through the no-terminal helper", async () => {
		const exec = vi.mocked(noTerminalProcess.execFileNoTerminal)
		exec.mockClear()

		await gitText(repo, ["status", "--porcelain"])

		expect(exec).toHaveBeenCalledWith(
			"git",
			expect.arrayContaining(["status", "--porcelain"]),
			expect.objectContaining({
				encoding: "buffer",
				env: expect.objectContaining({ GIT_TERMINAL_PROMPT: "0" }),
			}),
			expect.any(Function),
		)
	})

	it("preserves scoped credentials through nested resolution wrappers", async () => {
		const key = "credential.https://github.com.helper"
		const result = await withReviewTargetFetchAuthorization(true, () =>
			withReviewTargetFetchAuthorization(false, () =>
				gitText(repo, ["config", "--get-all", key], {
					config: [key, `${key}=!gh auth git-credential`],
				}),
			),
		)
		expect(result.split("\n")).toEqual(["", "!gh auth git-credential"])
	})

	it("omits carriage-return and percentage progress from Git errors", () => {
		const stderr =
			"Updating files: 0% (0/2)\rUpdating files: 50% (1/2)\rUpdating files: 100% (2/2), done.\n" +
			"Receiving objects: 99% (100/145), 1.20 MiB | 1.05 MiB/s\n" +
			"remote: Compressing objects: 45% (5/11), 1.00 MiB | 2.00 MiB/s\n" +
			"Receiving objects: 100% (2/2), done.\n" +
			"fatal: destination already exists\n"
		const error = new GitCommandError(["worktree", "add"], 128, stderr)

		expect(error.stderr).toBe(stderr)
		expect(error.message).toBe("git worktree add failed: fatal: destination already exists")
	})

	it("preserves the process failure when stderr contains only progress", () => {
		const stderr = "Receiving objects: 50% (1/2), 1.00 MiB | 1.00 MiB/s\r"
		const error = gitResultError(["fetch"], {
			stdout: Buffer.alloc(0),
			stderr,
			exitCode: 1,
			failure: Object.assign(new Error("git timed out after 30000ms"), { code: 1 }),
		})

		expect(error.message).toBe("git fetch failed: git timed out after 30000ms")
		expect(error).toMatchObject({ stderr })
	})

	it("preserves cancellation from repository-root resolution", async () => {
		const controller = new AbortController()
		const reason = new Error("Escape during repository root resolution")
		controller.abort(reason)

		await expect(repositoryRoot(repo, controller.signal)).rejects.toBe(reason)
	})

	it("pairs a fresh cleanup signal with its numeric timeout", () => {
		const first = reviewCleanupGitOptions()
		const second = reviewCleanupGitOptions()

		expect(first).toEqual({ signal: expect.any(AbortSignal), timeout: REVIEW_CLEANUP_GIT_TIMEOUT_MS })
		expect(second).toEqual({ signal: expect.any(AbortSignal), timeout: REVIEW_CLEANUP_GIT_TIMEOUT_MS })
		expect(first.signal).not.toBe(second.signal)
		expect(GIT_NO_TIMEOUT).toBe(0)
	})
})
