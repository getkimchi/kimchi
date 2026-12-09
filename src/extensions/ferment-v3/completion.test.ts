import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest"
import { createAssistantEntry } from "../__mocks__/session-entries.js"
import { decideCompletion, readBaseline, readGitDelta, readRepositoryState } from "./completion.js"

function assistant(text: string): AssistantMessage {
	const entry = createAssistantEntry([{ type: "text", text }])
	if (entry.message.role !== "assistant") throw new Error("Expected an assistant fixture")
	return entry.message
}

const changed = { headMoved: false, dirty: true }
const stopped = assistant("Implemented the requested change.")

function decision(overrides?: Partial<Parameters<typeof decideCompletion>[0]>) {
	return decideCompletion({
		outcome: "completed",
		lastAssistant: stopped,
		planMode: false,
		pendingInput: false,
		delta: changed,
		...overrides,
	})
}

describe("decideCompletion", () => {
	it("opens the PR only for an ordinary completed run with changes", () => {
		expect(decision()).toEqual({ kind: "complete" })
		expect(decision({ delta: { headMoved: true, dirty: false } })).toEqual({ kind: "complete" })
	})

	it("ends without a PR when neither HEAD nor the working tree changed", () => {
		expect(decision({ delta: { headMoved: false, dirty: false } })).toEqual({ kind: "no_changes" })
	})

	it.each([
		["error", { outcome: "error" as const }, "not_completed"],
		["aborted", { outcome: "aborted" as const }, "not_completed"],
		["a missing assistant response", { lastAssistant: undefined }, "awaiting_user"],
		[
			"an unfinished assistant response",
			{ lastAssistant: { ...stopped, stopReason: "length" as const } },
			"awaiting_user",
		],
		["queued input", { pendingInput: true }, "pending_input"],
		["Plan mode", { planMode: true }, "plan_mode"],
	])("skips for %s", (_name, input, reason) => {
		expect(decision(input)).toEqual({ kind: "skip", reason })
	})

	it("skips a response that waits on the user, then permits one retry at the next settle", () => {
		const question = assistant("Changed the parser. Does that cover it?")

		expect(decision({ lastAssistant: question })).toEqual({ kind: "skip", reason: "awaiting_user" })
		expect(decision({ lastAssistant: question, retryAwaitingUser: true })).toEqual({ kind: "complete" })
	})

	it.each([
		"Completed https://example.test/pr/42?checks=passed without awaiting an answer.",
		"Handled `response.ok ? continue : stop` and completed the diff. Let me know if you want another pass.",
		"```ts\nconst state = needsWork ? build : skip\n```\nThe implementation is complete.",
		"The PR needs reviewer approval before it can merge; that is up to the repository owners.",
	])("does not mistake summary punctuation or an offer for a blocking question: %s", (text) => {
		expect(decision({ lastAssistant: assistant(text) })).toEqual({ kind: "complete" })
	})

	it.each([
		"Which option should I choose?",
		"I'm waiting for your decision.",
		"The branch is pushed. Please approve this evidence scenario so I can record it and finish opening the PR.",
		"Recording the demo needs your approval.",
		"Once you confirm the label, I'll open the PR.",
	])("keeps genuine user waits: %s", (text) => {
		expect(decision({ lastAssistant: assistant(text) })).toEqual({ kind: "skip", reason: "awaiting_user" })
	})
})

describe("readGitDelta", () => {
	it("reports HEAD movement and dirty files independently of the session cwd", async () => {
		const repo = await mkdtemp(join(tmpdir(), "ferment-v3-completion-"))
		try {
			execFileSync("git", ["init", "-q"], { cwd: repo })
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo })
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo })
			await writeFile(join(repo, "file.txt"), "before\n")
			execFileSync("git", ["add", "file.txt"], { cwd: repo })
			execFileSync("git", ["commit", "-qm", "initial"], { cwd: repo })
			const baseline = await readBaseline(repo)

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: false,
			})
			await writeFile(join(repo, "file.txt"), "after\n")
			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
			execFileSync("git", ["add", "file.txt"], { cwd: repo })
			execFileSync("git", ["commit", "-qm", "change"], { cwd: repo })
			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: true,
				dirty: false,
			})
		} finally {
			await rm(repo, { recursive: true, force: true })
		}
	})

	describe("with changes already in the checkout when the run started", () => {
		async function dirtyRepo(): Promise<string> {
			const repo = await mkdtemp(join(tmpdir(), "ferment-v3-fingerprint-"))
			execFileSync("git", ["init", "-q"], { cwd: repo })
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo })
			execFileSync("git", ["config", "user.name", "Test"], { cwd: repo })
			await mkdir(join(repo, "pkg"))
			await writeFile(join(repo, "pkg", "tracked.txt"), "committed\n")
			execFileSync("git", ["add", "."], { cwd: repo })
			execFileSync("git", ["commit", "-qm", "initial"], { cwd: repo })
			await writeFile(join(repo, "pkg", "tracked.txt"), "pre-existing edit\n")
			await writeFile(join(repo, "notes.txt"), "pre-existing untracked\n")
			return repo
		}

		let repo: string
		beforeEach(async () => {
			repo = await dirtyRepo()
		})
		afterEach(async () => {
			await rm(repo, { recursive: true, force: true })
		})

		it("does not count the existing tracked and untracked changes", async () => {
			const baseline = await readBaseline(repo)

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: false,
			})
		})

		it("counts a same-size rewrite of an existing untracked file", async () => {
			const baseline = await readBaseline(repo)
			await writeFile(join(repo, "notes.txt"), "rewritten by the run!!\n")

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
		})

		it("counts a further edit to an already-modified tracked file", async () => {
			const baseline = await readBaseline(repo)
			await writeFile(join(repo, "pkg", "tracked.txt"), "pre-existing edit\nplus the run\n")

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
		})

		it("compares the whole checkout when started from a subdirectory", async () => {
			const baseline = await readBaseline(join(repo, "pkg"))

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: false,
			})
			await writeFile(join(repo, "new-at-root.txt"), "run output\n")
			expect(await readGitDelta(join(repo, "pkg"), baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
		})

		it("handles nested repositories, symlinks and large untracked files", async () => {
			await mkdir(join(repo, "nested"))
			execFileSync("git", ["init", "-q"], { cwd: join(repo, "nested") })
			await writeFile(join(repo, "nested", "inner.txt"), "inner\n")
			await symlink("notes.txt", join(repo, "link.txt"))
			await writeFile(join(repo, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 1))
			const baseline = await readBaseline(repo)

			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: false,
			})
			await writeFile(join(repo, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 1))
			expect(await readGitDelta(repo, baseline, new AbortController().signal)).toEqual({
				headMoved: false,
				dirty: true,
			})
		})

		it("counts any uncommitted change in a different worktree the agent moved into", async () => {
			const baseline = await readBaseline(repo)
			const worktree = `${repo}-wt`
			execFileSync("git", ["worktree", "add", "-q", "-b", "feature", worktree], { cwd: repo })
			try {
				expect(await readGitDelta(worktree, baseline, new AbortController().signal)).toEqual({
					headMoved: false,
					dirty: false,
				})
				await writeFile(join(worktree, "feature.txt"), "run output\n")
				expect(await readGitDelta(worktree, baseline, new AbortController().signal)).toEqual({
					headMoved: false,
					dirty: true,
				})
			} finally {
				await rm(worktree, { recursive: true, force: true })
			}
		})
	})
})

function run(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

async function committedRepo(): Promise<string> {
	const repo = await mkdtemp(join(tmpdir(), "ferment-v3-repo-state-"))
	onTestFinished(() => rm(repo, { recursive: true, force: true }))
	run(repo, "init", "-q", "-b", "main")
	run(repo, "config", "user.email", "test@example.com")
	run(repo, "config", "user.name", "Test")
	run(repo, "config", "commit.gpgSign", "false")
	await writeFile(join(repo, "file.txt"), "before\n")
	run(repo, "add", "file.txt")
	run(repo, "commit", "-qm", "initial")
	return repo
}

describe("readRepositoryState", () => {
	it("publishes a feature branch with commits past the default branch", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")
		await writeFile(join(repo, "file.txt"), "after\n")
		run(repo, "commit", "-qam", "work")

		await expect(readRepositoryState(repo)).resolves.toEqual({ kind: "repository", publishable: true })
	})

	it("publishes a feature branch with uncommitted changes", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")
		await writeFile(join(repo, "new.txt"), "untracked\n")

		await expect(readRepositoryState(repo)).resolves.toEqual({ kind: "repository", publishable: true })
	})

	it("has nothing to publish on a feature branch that matches the default branch", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")

		await expect(readRepositoryState(repo)).resolves.toEqual({ kind: "repository", publishable: false })
	})

	it("has nothing to publish on the default branch, even with uncommitted changes", async () => {
		const repo = await committedRepo()
		await writeFile(join(repo, "file.txt"), "dirty\n")

		await expect(readRepositoryState(repo)).resolves.toEqual({ kind: "repository", publishable: false })
	})

	it("honours origin's default branch name", async () => {
		const repo = await committedRepo()
		run(repo, "branch", "-m", "trunk")
		run(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD")
		run(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
		await writeFile(join(repo, "file.txt"), "dirty\n")

		await expect(readRepositoryState(repo)).resolves.toEqual({ kind: "repository", publishable: false })
	})
})

describe("readRepositoryState without a usable repository", () => {
	it("reports no repository outside git", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-not-git-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))

		await expect(readRepositoryState(dir)).resolves.toEqual({ kind: "no_repository" })
	})

	it("reports no repository before the first commit", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-unborn-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))
		run(dir, "init", "-q")

		await expect(readRepositoryState(dir)).resolves.toEqual({ kind: "no_repository" })
	})

	it("throws instead of hanging when the read is aborted", async () => {
		const repo = await committedRepo()

		await expect(readRepositoryState(repo, AbortSignal.abort())).rejects.toThrow()
	})
})
