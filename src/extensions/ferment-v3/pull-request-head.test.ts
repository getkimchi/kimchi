import { execFileSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { WorkPullRequest } from "../pull-request-status/pull-requests.js"
import { verifyFermentRunPullRequest } from "./pull-request.js"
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
		baseline: { head, branch: "main" },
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
		} finally {
			await rm(repo, { recursive: true, force: true })
		}
	})
})
