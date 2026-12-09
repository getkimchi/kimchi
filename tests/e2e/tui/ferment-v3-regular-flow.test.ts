import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, waitForText } from "./support/assertions.js"
import { type KimchiFixture, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { git } from "./support/pr-watch-targets.js"
import { chatRequests, systemPromptOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

function seedGitRepository(_homeDir: string, workDir: string): void {
	git(workDir, "config", "user.name", "Ferment V3 fixture")
	git(workDir, "config", "user.email", "ferment-v3@example.invalid")
	git(workDir, "config", "commit.gpgSign", "false")
	writeFileSync(join(workDir, "answer.txt"), "before\n")
	git(workDir, "add", "answer.txt")
	git(workDir, "commit", "-m", "Initial fixture")
}

async function waitForChatRequests(fixture: KimchiFixture, count: number): Promise<void> {
	const deadline = Date.now() + 10_000
	while (chatRequests(fixture).length < count) {
		if (Date.now() > deadline) throw new Error(`Expected ${count} chat requests, got ${chatRequests(fixture).length}`)
		await new Promise((resolve) => setTimeout(resolve, 25))
	}
}

test("an idle /ferment sends an ordinary prompt with the research-and-scope nudge", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-regular-flow",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [{ stream: ["Finished without editing because the objective was illustrative."] }],
		},
		async (fixture, trace) => {
			terminal.submit("/ferment explain the existing answer file")
			await waitForText(terminal, "Finished without editing")
			expect(chatRequests(fixture)).toHaveLength(1)
			const [request] = chatRequests(fixture)
			expect(systemPromptOf(request)).toContain("## /ferment run")
			expect(systemPromptOf(request)).toContain("Research gate")
			expect(systemPromptOf(request)).toContain("Scope statement")
			const body = JSON.stringify(request.body)
			expect(body).toContain("explain the existing answer file")
			expect(body).not.toContain("list_ferments")
			expect(body).not.toContain("propose_ferment_scoping")
			expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
			trace.step("ordinary no-change flow kept the run active with no V1 tools or hidden turn")
		},
	)
})

test("a clean checkout and no edits stay active without a hidden turn or notice", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-clean-no-edit",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [{ stream: ["Finished without editing because nothing was requested."] }],
		},
		async (fixture, trace) => {
			const baseline = git(fixture.workDir, "rev-parse", "HEAD")

			terminal.submit("/ferment explain the existing answer file without editing it")
			await waitForText(terminal, "Finished without editing")
			expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")

			expect(chatRequests(fixture)).toHaveLength(1)
			expect(JSON.stringify(chatRequests(fixture)[0].body)).not.toContain("The /ferment task is complete")
			expect(git(fixture.workDir, "rev-parse", "HEAD")).toBe(baseline)
			trace.step("a clean tree with no edits produced no commit, push, or PR turn")
		},
	)
})

test("a busy /ferment queues a follow-up without an already-processing error", async ({ terminal }) => {
	let release!: () => void
	const hold = new Promise<void>((resolve) => {
		release = resolve
	})
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-busy-followup",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [
				{ holdUntil: hold, stream: ["Original user turn complete."] },
				{ stream: ["Queued Ferment objective complete."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit("Hold this ordinary turn")
			await waitForChatRequests(fixture, 1)
			terminal.submit("/ferment queue the parser explanation")
			await waitForText(terminal, "queue the parser explanation")
			expect(fullText(terminal)).not.toContain("Agent is already processing")
			release()
			await waitForText(terminal, "Queued Ferment objective complete")
			expect(chatRequests(fixture)).toHaveLength(2)
			expect(systemPromptOf(chatRequests(fixture)[0])).not.toContain("## /ferment run")
			// A follow-up joins the existing agent run; upstream does not rebuild
			// its system prompt. The dynamic nudge is covered by a fresh idle run.
			expect(JSON.stringify(chatRequests(fixture)[1].body)).toContain("queue the parser explanation")
			expect(fullText(terminal)).not.toContain("Agent is already processing")
			trace.step("the queued objective ran after the original turn without the #1902 regression")
		},
	)
})

test("bare /ferment prompts, reports status, and stops the nudge without ending the session", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-bare-and-stop",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [{ stream: ["Finished the prompted objective."] }, { stream: ["Ordinary follow-up complete."] }],
		},
		async (fixture, trace) => {
			terminal.submit("/ferment")
			await waitForText(terminal, "What would you like to ferment?")
			terminal.submit("explain the prompted answer file")
			await waitForText(terminal, "Finished the prompted objective")
			expect(JSON.stringify(chatRequests(fixture)[0].body)).toContain("explain the prompted answer file")

			terminal.submit("/ferment")
			await waitForText(terminal, "/ferment run active for 0 min: explain the prompted answer file")
			terminal.submit("/ferment stop")
			await waitForText(terminal, "Stopped the /ferment run. The session continues as normal")
			terminal.submit("ordinary follow-up")
			await waitForText(terminal, "Ordinary follow-up complete")

			expect(chatRequests(fixture)).toHaveLength(2)
			expect(systemPromptOf(chatRequests(fixture)[1])).not.toContain("## /ferment run")
			trace.step("typed objective, status, stop reply, and next ordinary request all behaved normally")
		},
	)
})

test("a slow rev-parse still starts without a harness error", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-slow-git",
			gitInit: true,
			responses: [{ stream: ["Started despite the slow checkout check."] }],
			seedHome: (homeDir, workDir) => {
				seedGitRepository(homeDir, workDir)
				const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
				const bin = join(homeDir, "slow-git-bin")
				mkdirSync(bin, { recursive: true })
				writeFileSync(
					join(bin, "git"),
					`#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = HEAD ]; then sleep 3; fi\nexec '${realGit}' "$@"\n`,
				)
				chmodSync(join(bin, "git"), 0o755)
				return { env: { PATH: `${bin}:${process.env.PATH ?? ""}` } }
			},
		},
		async (_fixture, trace) => {
			terminal.submit("/ferment explain the answer file")
			await waitForText(terminal, "Started despite the slow checkout check")
			expect(fullText(terminal)).not.toContain("/ferment couldn't read")
			expect(fullText(terminal)).not.toContain("The operation was aborted")
			trace.step("rev-parse timed out into a null startHead without refusing the objective")
		},
	)
})

test("a non-repository objective reaches the model's question instead of a harness refusal", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-not-a-repo",
			gitInit: false,
			responses: [{ stream: ["This folder is not a git repository. Which directory should I use?"] }],
		},
		async (_fixture, trace) => {
			terminal.submit("/ferment fix the project")
			await waitForText(terminal, "Which directory should I use?")
			expect(fullText(terminal)).not.toContain("Ferment couldn't open a PR")
			expect(fullText(terminal)).not.toContain("No git repository, so /ferment")
			expect(fullText(terminal)).not.toContain("The operation was aborted")
			trace.step("the model owned the missing-repository question")
		},
	)
})
