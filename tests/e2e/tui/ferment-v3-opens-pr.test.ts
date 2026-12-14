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
function pullRequestFixture(root: string, options: { deferPullRequest?: boolean; failCreateOnce?: boolean } = {}) {
	const [target] = createPRWatchTargets(root, [42])
	const stateFile = join(root, "state.json")
	const ghLog = join(root, "gh-calls.log")
	const fullState = join(root, "state.full.json")
	const createSucceeded = join(root, "gh-create-succeeded")
	const seedHome = (homeDir: string, workDir: string) => {
		writeFileSync(ghLog, "")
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
		const script = [
			"#!/bin/sh",
			`printf '%s\\n' "$*" >> '${ghLog}'`,
			`if [ "$1" = pr ] && [ "$2" = create ]; then`,
			...(options.failCreateOnce
				? [
						`  if [ ! -f '${createSucceeded}' ]; then`,
						`    touch '${createSucceeded}'`,
						"    printf 'simulated create failure\\n' >&2",
						"    exit 1",
						"  fi",
					]
				: []),
			...(options.deferPullRequest ? [`  cp '${fullState}' '${stateFile}'`] : []),
			`  printf '%s\\n' '${PR_URL}'`,
			`elif [ "$1" = pr ] && [ "$2" = comment ]; then`,
			"  printf 'comment recorded\\n'",
			`elif [ "$1" = auth ] && [ "$2" = token ]; then`,
			"  printf '%s\\n' pr-watch-fixture-token",
			"else",
			`  printf 'unexpected gh args: %s\\n' "$*" >&2`,
			"  exit 1",
			"fi",
		].join("\n")
		writeFileSync(join(bin, "gh"), script)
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
				expect(chatRequests(fixture)).toHaveLength(3)
				const requests = chatRequests(fixture).map((request) => JSON.stringify(request.body))
				expect(requests[0]).toContain("## /ferment run")
				expect(requests.join("\n")).not.toContain("The /ferment task is complete")
				expect(requests.join("\n")).toContain("open-pr")
				expect(requests.join("\n")).not.toContain("list_ferments")
				expect(readFileSync(ghLog, "utf8")).toContain("pr create")
				expect(readFileSync(ghLog, "utf8")).not.toContain("--draft")
				expect(git(fixture.workDir, "rev-parse", "HEAD")).toBe(git(target.bare, "rev-parse", "feature-42"))
				trace.step("the ordinary model turn published and started all-repairs watching")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test("a prose approval request waits without harness messages, then the user answer opens the PR", async ({
	terminal,
}) => {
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
					{ stream: ["Implemented the parser fix. Shall I open the PR?"] },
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
				await waitForText(terminal, "Shall I open the PR?")
				expect(chatRequests(fixture)).toHaveLength(2)
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				expect(fullText(terminal)).not.toContain("Watching PR")
				trace.step("the ordinary turn waited for the user's answer")

				terminal.submit("Approved, go ahead")
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				expect(chatRequests(fixture)).toHaveLength(4)
				expect(readFileSync(ghLog, "utf8")).toContain("pr create")
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				trace.step("after the answer, the PR opened and PR Watch started")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test("a questionnaire waits before edits and continues to the PR after an answer", async ({ terminal }) => {
	const root = mkdtempSync(join(tmpdir(), "ferment-v3-asks-first-"))
	try {
		const { seedHome } = pullRequestFixture(root, { deferPullRequest: true })
		await runKimchiSession(
			terminal,
			{
				artifactName: "ferment-v3-asks-first",
				trustWorkDir: true,
				responses: [
					{
						toolCalls: [
							{
								id: "scope",
								function: {
									name: "questionnaire",
									arguments: JSON.stringify({
										questions: [{ id: "scope", type: "confirm", prompt: "Use the existing parser?" }],
									}),
								},
							},
						],
					},
					bash("implement", "printf 'fixed\\n' > answer.txt"),
					bash(
						"publish",
						"git add answer.txt && git commit -m 'feat: fix parser' && git push -u origin HEAD:feature-42 && gh pr create --title 'Fix parser' --body 'Fixes the parser'",
					),
					{ stream: [`Opened ${PR_URL}.`] },
				],
				seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/ferment clarify and fix the parser")
				await waitForText(terminal, "Use the existing parser?")
				await waitForText(terminal, "1. Yes", { full: false })
				expect(fullText(terminal)).not.toContain("Auto-fix on · CI + reviews")
				trace.step("questionnaire is waiting before the edit")

				terminal.submit("")
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				expect(chatRequests(fixture)).toHaveLength(4)
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				trace.step("the answer continued the same ordinary run through its PR")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test("the model retries a failed gh create and only one PR is watched", async ({ terminal }) => {
	const root = mkdtempSync(join(tmpdir(), "ferment-v3-gh-fails-once-"))
	try {
		const { ghLog, seedHome } = pullRequestFixture(root, { deferPullRequest: true, failCreateOnce: true })
		const publish =
			"git add answer.txt && git commit -m 'feat: fix parser' && git push -u origin HEAD:feature-42 && gh pr create --title 'Fix parser' --body 'Fixes the parser'"
		await runKimchiSession(
			terminal,
			{
				artifactName: "ferment-v3-gh-fails-once",
				trustWorkDir: true,
				responses: [
					bash("implement", "printf 'fixed\\n' > answer.txt"),
					bash("publish-fails", publish),
					bash("retry", "gh pr create --title 'Fix parser' --body 'Fixes the parser'"),
					{ stream: [`Opened ${PR_URL} after retrying.`] },
				],
				seedHome,
			},
			async (fixture, trace) => {
				terminal.submit("/ferment fix the parser and retry publishing")
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				const calls = readFileSync(ghLog, "utf8")
				expect(calls.match(/pr create/g)).toHaveLength(2)
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				expect(chatRequests(fixture)).toHaveLength(4)
				trace.step("the model saw the gh failure, retried, and the verified PR was watched once")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test("an existing PR is watched only after new work and receives one run comment", async ({ terminal }) => {
	const root = mkdtempSync(join(tmpdir(), "ferment-v3-existing-pr-"))
	try {
		const { ghLog, seedHome: seedPullRequest } = pullRequestFixture(root)
		await runKimchiSession(
			terminal,
			{
				artifactName: "ferment-v3-existing-pr",
				trustWorkDir: true,
				responses: [
					{ stream: ["This branch already has an open PR. Shall I add the fix?"] },
					bash(
						"update-existing",
						"printf 'fixed\\n' > answer.txt && git add answer.txt && git commit -m 'feat: fix parser' && git push -u origin HEAD:feature-42 && gh pr comment 42 --body 'Ferment run: fixed the parser'",
					),
					{ stream: [`Updated ${PR_URL}.`] },
				],
				seedHome: (homeDir, workDir) => {
					const result = seedPullRequest(homeDir, workDir)
					writeFileSync(join(homeDir, ".config/kimchi/harness/pr-watch.json"), '{"enabled":false}\n')
					return result
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/ferment update the existing parser PR")
				await waitForText(terminal, "Shall I add the fix?")
				expect(fullText(terminal)).not.toContain("Auto-fix on · CI + reviews")
				expect(readFileSync(ghLog, "utf8")).not.toContain("pr comment")
				trace.step("the startHead PR predates the run and is not watched yet")

				terminal.submit("Yes, add the fix")
				await waitForText(terminal, "Auto-fix on · CI + reviews", { full: false })
				const calls = readFileSync(ghLog, "utf8")
				expect(calls.match(/pr comment/g)).toHaveLength(1)
				expect(calls).not.toContain("pr create")
				expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
				trace.step("the pushed head verified the existing PR and started all-repairs watching")
			},
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
