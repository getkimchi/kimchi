import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it, onTestFinished } from "vitest"
import { createAssistantEntry } from "../__mocks__/session-entries.js"
import { decideCompletion, readBaseline, readPublishState } from "./completion.js"

function assistant(text: string): AssistantMessage {
	const entry = createAssistantEntry([{ type: "text", text }])
	if (entry.message.role !== "assistant") throw new Error("Expected an assistant fixture")
	return entry.message
}

const stopped = assistant("Implemented the requested change.")

function decision(overrides?: Partial<Parameters<typeof decideCompletion>[0]>) {
	return decideCompletion({
		outcome: "completed",
		lastAssistant: stopped,
		planMode: false,
		pendingInput: false,
		hasWork: true,
		...overrides,
	})
}

describe("decideCompletion", () => {
	it("opens the PR only for an ordinary completed run with changes", () => {
		expect(decision()).toEqual({ kind: "complete" })
	})

	it("ends without a PR when there is no work to publish", () => {
		expect(decision({ hasWork: false })).toEqual({ kind: "no_changes" })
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

describe("readBaseline", () => {
	it("records only head, branch and root", async () => {
		const repo = await committedRepo()

		const baseline = await readBaseline(repo)
		expect(Object.keys(baseline).sort()).toEqual(["branch", "head", "root"])
		expect(baseline).toMatchObject({ head: run(repo, "rev-parse", "HEAD"), branch: "main" })
	})

	it("records a null branch for a detached HEAD", async () => {
		const repo = await committedRepo()
		run(repo, "checkout", "-q", "--detach")

		await expect(readBaseline(repo)).resolves.toMatchObject({ branch: null })
	})
})

describe("readBaseline without a usable repository", () => {
	it("throws outside git", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-not-git-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))

		await expect(readBaseline(dir)).rejects.toThrow()
	})

	it("throws before the first commit", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-unborn-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))
		run(dir, "init", "-q")

		await expect(readBaseline(dir)).rejects.toThrow()
	})
})

describe("readPublishState", () => {
	it("publishes when HEAD moved since the baseline, even on the default branch", async () => {
		const repo = await committedRepo()
		const baseline = await readBaseline(repo)
		await writeFile(join(repo, "file.txt"), "after\n")
		run(repo, "commit", "-qam", "work")

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "publish" })
	})

	it("publishes a feature branch with commits ahead of the default branch, with no baseline", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")
		await writeFile(join(repo, "file.txt"), "after\n")
		run(repo, "commit", "-qam", "work")

		await expect(readPublishState(repo, null)).resolves.toEqual({ kind: "publish" })
	})

	it("publishes uncommitted changes, including untracked files", async () => {
		const repo = await committedRepo()
		const baseline = await readBaseline(repo)
		await writeFile(join(repo, "new.txt"), "untracked\n")

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "publish" })
	})

	it("counts changes that were uncommitted before the run (accepted limitation)", async () => {
		const repo = await committedRepo()
		await writeFile(join(repo, "file.txt"), "dirty before the run\n")
		const baseline = await readBaseline(repo)

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "publish" })
	})

	it("has nothing to publish on the default branch with nothing ahead and a clean tree", async () => {
		const repo = await committedRepo()
		const baseline = await readBaseline(repo)

		await expect(readPublishState(repo, baseline)).resolves.toEqual({ kind: "nothing" })
	})

	it("has nothing to publish on a clean feature branch that matches the default branch", async () => {
		const repo = await committedRepo()
		run(repo, "switch", "-qc", "feat/work")

		await expect(readPublishState(repo, null)).resolves.toEqual({ kind: "nothing" })
	})

	it("honours origin's default branch name", async () => {
		const repo = await committedRepo()
		run(repo, "branch", "-m", "trunk")
		run(repo, "update-ref", "refs/remotes/origin/trunk", "HEAD")
		run(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")

		await expect(readPublishState(repo, null)).resolves.toEqual({ kind: "nothing" })
	})
})

describe("readPublishState without a usable repository", () => {
	it("reports no repository outside git", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-not-git-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))

		await expect(readPublishState(dir, null)).resolves.toEqual({ kind: "no_repository" })
	})

	it("reports no repository before the first commit", async () => {
		const dir = await mkdtemp(join(tmpdir(), "ferment-v3-unborn-"))
		onTestFinished(() => rm(dir, { recursive: true, force: true }))
		run(dir, "init", "-q")

		await expect(readPublishState(dir, null)).resolves.toEqual({ kind: "no_repository" })
	})

	it("reports unreadable, not no_repository, when the read is aborted", async () => {
		const repo = await committedRepo()

		await expect(readPublishState(repo, null, AbortSignal.abort())).resolves.toEqual({ kind: "unreadable" })
	})
})
