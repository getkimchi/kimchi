import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, waitForText } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { createPRWatchTargets, git } from "./support/pr-watch-targets.js"
import { chatRequests } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const PR_URL = "https://github.com/example/kimchi-lab/pull/42"

type ScriptedResponses = Parameters<typeof runKimchiSession>[1]["responses"]

/** A clone of a GitHub-shaped fixture repo, a fake `gh` that logs calls, and the PR Watch API fixture. */
function pullRequestFixture(root: string, options: { deferPullRequest?: boolean } = {}) {
	const [target] = createPRWatchTargets(root, [42])
	const stateFile = join(root, "state.json")
	const ghLog = join(root, "gh-calls.log")
	const fullState = join(root, "state.full.json")
	const seedHome = (homeDir: string, workDir: string) => {
		execFileSync("git", ["clone", "-q", "--branch", "feature-42", target.cwd, workDir])
		git(workDir, "config", "user.name", "Ferment V3 fixture")
		git(workDir, "config", "user.email", "ferment-v3@example.invalid")
		git(workDir, "config", "commit.gpgSign", "false")
		git(workDir, "remote", "set-url", "origin", "https://github.com/example/kimchi-lab.git")
		git(workDir, "remote", "set-url", "--push", "origin", target.bare)
		const state = JSON.stringify({
			targets: [{ ...target, cwd: workDir, head: git(workDir, "rev-parse", "HEAD"), kind: "passed" }],
		})
		// A deferred PR exists on the fake API only after `gh pr create`, so nothing offers to watch it earlier.
		writeFileSync(stateFile, options.deferPullRequest ? JSON.stringify({ targets: [] }) : state)
		writeFileSync(fullState, state)
		const repo = process.env.KIMCHI_REPO_ROOT
		if (!repo) throw new Error("Run through scripts/run-tui-e2e.js")
		const extensions = join(homeDir, ".config/kimchi/harness/extensions")
		mkdirSync(extensions, { recursive: true })
		copyFileSync(join(repo, "tests/e2e/fixtures/pr-watch-github-api.js"), join(extensions, "pr-watch-api.js"))
		const bin = join(homeDir, "gh-bin")
		mkdirSync(bin, { recursive: true })
		writeFileSync(
			join(bin, "gh"),
			`#!/bin/sh\nprintf '%s\\n' "$*" >> '${ghLog}'\nif [ "$1" = pr ] && [ "$2" = create ]; then\n  ${options.deferPullRequest ? `cp '${fullState}' '${stateFile}'; ` : ""}printf '%s\\n' '${PR_URL}'\nelif [ "$1" = auth ] && [ "$2" = token ]; then\n  printf '%s\\n' pr-watch-fixture-token\nelse\n  printf 'unexpected gh args: %s\\n' "$*" >&2\n  exit 1\nfi\n`,
		)
		chmodSync(join(bin, "gh"), 0o755)
		return {
			env: {
				GH_TOKEN: "pr-watch-fixture-token",
				KIMCHI_TEST_PR_WATCH: stateFile,
				PATH: `${bin}:${process.env.PATH ?? ""}`,
			},
		}
	}
	return { target, ghLog, seedHome }
}

function bash(id: string, command: string): NonNullable<ScriptedResponses>[number] {
	return { toolCalls: [{ id, function: { name: "bash", arguments: JSON.stringify({ command }) } }] }
}

test("a completed Ferment run opens a PR and watches CI and review fixes", async ({ terminal }) => {
	const root = mkdtempSync(join(tmpdir(), "ferment-v3-opens-pr-"))
	try {
		const { target, ghLog, seedHome } = pullRequestFixture(root)
		await runKimchiSession(
			terminal,
			{
				artifactName: "ferment-v3-opens-pr",
				trustWorkDir: true,
				responses: [
					bash("implement", "printf 'fixed\\n' > answer.txt"),
					{ stream: ["Implemented the parser fix and stopped for the PR handoff."] },
					bash(
						"publish",
						"git add answer.txt && git commit -m 'feat: fix parser' && git push -u origin HEAD:feature-42 && gh pr create --title 'Fix parser' --body 'Fixes the parser'",
					),
					{ stream: [`Opened ${PR_URL}. PR Watch is fixing CI and review feedback.`] },
				],
				seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/ferment fix the parser")
				await waitForText(terminal, PR_URL)
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				expect(chatRequests(fixture)).toHaveLength(4)
				const requests = chatRequests(fixture).map((request) => JSON.stringify(request.body))
				expect(requests[0]).toContain("## /ferment run")
				expect(requests.join("\n")).toContain("The /ferment task is complete")
				expect(requests.join("\n")).toContain("open-pr")
				expect(requests.join("\n")).not.toContain("list_ferments")
				expect(readFileSync(ghLog, "utf8")).toContain("pr create")
				expect(readFileSync(ghLog, "utf8")).not.toContain("--draft")
				expect(git(fixture.workDir, "rev-parse", "HEAD")).toBe(git(target.bare, "rev-parse", "feature-42"))
				trace.step("the hidden PR turn published locally and started all-repairs watching")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test("a PR turn that asks for approval keeps the run, and the PR opens after the answer", async ({ terminal }) => {
	const root = mkdtempSync(join(tmpdir(), "ferment-v3-pr-question-"))
	try {
		const { ghLog, seedHome } = pullRequestFixture(root, { deferPullRequest: true })
		await runKimchiSession(
			terminal,
			{
				artifactName: "ferment-v3-pr-question",
				trustWorkDir: true,
				responses: [
					bash("implement", "printf 'fixed\\n' > answer.txt"),
					{ stream: ["Implemented the parser fix."] },
					{ stream: ["Please approve this evidence scenario so I can record it, then I will push and open the PR."] },
					bash(
						"publish",
						"git add answer.txt && git commit -m 'feat: fix parser' && git push -u origin HEAD:feature-42 && gh pr create --title 'Fix parser' --body 'Fixes the parser'",
					),
					{ stream: [`Opened ${PR_URL}.`] },
				],
				seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/ferment fix the parser")
				await waitForText(terminal, "Please approve this evidence scenario")
				expect(chatRequests(fixture)).toHaveLength(3)
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				expect(fullText(terminal)).not.toContain("Watching PR")
				trace.step("the PR turn ended on an approval request without failing the run")

				terminal.submit("Approved, go ahead")
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				expect(chatRequests(fixture)).toHaveLength(5)
				expect(readFileSync(ghLog, "utf8")).toContain("pr create")
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				trace.step("after the answer, the PR opened and PR Watch started")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
