import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LookupError, type WorkPullRequest } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { describePullRequestFailure, verifyFermentRunPullRequest } from "./pull-request.js"
import type { FermentRun } from "./state.js"

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
}

function pullRequest(headSha: string): WorkPullRequest {
	return {
		provider: "github",
		url: "https://github.com/acme/widgets/pull/42",
		number: 42,
		state: "open",
		repository: "acme/widgets",
		host: "github.com",
		headSha,
		mergeCommitSha: null,
		mergedAt: null,
		closedAt: null,
		checkedAt: "2026-12-09T00:00:00.000Z",
	}
}

function run(head: string): FermentRun {
	return {
		id: "run-1",
		objective: "Test local head proof",
		trigger: "command",
		startedAt: "2026-12-09T00:00:00.000Z",
		baseline: { head, branch: "main", root: "/repo", fingerprint: "baseline" },
		phase: "opening_pr",
		switchedToAuto: true,
	}
}

async function commit(cwd: string, contents: string, message: string): Promise<string> {
	await writeFile(join(cwd, "answer.txt"), contents)
	git(cwd, "add", "answer.txt")
	git(cwd, "commit", "-qm", message)
	return git(cwd, "rev-parse", "HEAD")
}

describe("verifyFermentRunPullRequest", () => {
	it("accepts the moved local head, but not baseline or a different head", async () => {
		const repo = await mkdtemp(join(tmpdir(), "ferment-v3-head-proof-"))
		try {
			git(repo, "init", "-q")
			git(repo, "config", "user.email", "test@example.com")
			git(repo, "config", "user.name", "Test")
			const baseline = await commit(repo, "before\n", "baseline")
			const candidate = (headSha: string) => ({
				url: "https://github.com/acme/widgets/pull/42",
				cwd: repo,
				branch: "main",
				pullRequest: pullRequest(headSha),
			})

			expect(await verifyFermentRunPullRequest(run(baseline), candidate(baseline))).toBe(false)
			const pushed = await commit(repo, "after\n", "published change")
			expect(await verifyFermentRunPullRequest(run(baseline), candidate(pushed))).toBe(true)
			expect(await verifyFermentRunPullRequest(run(baseline), candidate(baseline))).toBe(false)
			expect(await verifyFermentRunPullRequest(run(baseline), candidate("not-the-current-tip"))).toBe(false)
			expect(await verifyFermentRunPullRequest(run(baseline), candidate(""))).toBe(false)
		} finally {
			await rm(repo, { recursive: true, force: true })
		}
	})
})

describe("describePullRequestFailure", () => {
	let root: string
	let repo: string

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "ferment-v3-pr-failure-"))
		repo = join(root, "work")
		git(root, "init", "-q", "--bare", "remote.git")
		git(root, "init", "-q", "work")
		git(repo, "config", "user.email", "test@example.com")
		git(repo, "config", "user.name", "Test")
		git(repo, "remote", "add", "origin", join(root, "remote.git"))
		git(repo, "checkout", "-qb", "feat/green-theme")
		await commit(repo, "after\n", "feat: green theme")
	})
	afterEach(async () => {
		await rm(root, { recursive: true, force: true })
	})

	it("names an unsupported remote from the lookup", async () => {
		const lookupError = new LookupError("This repository has no unambiguous GitHub or GitLab remote.", "unsupported")

		expect(await describePullRequestFailure({ cwd: repo, branch: "feat/green-theme", lookupError })).toBe(
			"unsupported remote: This repository has no unambiguous GitHub or GitLab remote",
		)
	})

	it("names another lookup failure", async () => {
		const lookupError = new Error("GitHub returned 502.")

		expect(await describePullRequestFailure({ cwd: repo, branch: "feat/green-theme", lookupError })).toBe(
			"the PR lookup failed: GitHub returned 502",
		)
	})

	it("names a failed push when no remote branch has the commits", async () => {
		expect(
			await describePullRequestFailure({ cwd: repo, branch: "feat/green-theme", lastAssistantText: "Pushed it." }),
		).toBe("pushing failed: no remote branch has the commits on `feat/green-theme`")
	})

	it("quotes the first line of the agent's last message when the branch is pushed but no PR exists", async () => {
		git(repo, "push", "-q", "origin", "HEAD")

		expect(
			await describePullRequestFailure({
				cwd: repo,
				branch: "feat/green-theme",
				lastAssistantText:
					"\nThe branch is pushed. Before I create the PR description, the skill requires approval.\n\n**Scenario**",
			}),
		).toBe(
			"`feat/green-theme` is pushed, but no open PR with its commits was found after the agent's turn. The agent's last message: \"The branch is pushed. Before I create the PR description, the skill requires approval.\"",
		)
	})
})
