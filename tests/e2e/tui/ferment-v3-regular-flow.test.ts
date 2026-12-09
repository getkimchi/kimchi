import { writeFileSync } from "node:fs"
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
			await waitForText(terminal, "Finished without changes; no PR opened")
			trace.step("ordinary no-change flow used the V3 prompt block and no V1 tool surface")
		},
	)
})

test("pre-existing changes do not trigger the PR turn for a no-edit run", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-pre-existing-dirty",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [{ stream: ["Finished without editing because nothing was requested."] }],
		},
		async (fixture, trace) => {
			writeFileSync(join(fixture.workDir, "answer.txt"), "pre-existing tracked edit\n")
			writeFileSync(join(fixture.workDir, "secret.txt"), "pre-existing untracked content\n")
			const baseline = git(fixture.workDir, "rev-parse", "HEAD")

			terminal.submit("/ferment explain the existing answer file without editing it")
			await waitForText(terminal, "Finished without changes; no PR opened")

			expect(chatRequests(fixture)).toHaveLength(1)
			expect(JSON.stringify(chatRequests(fixture)[0].body)).not.toContain("The /ferment task is complete")
			expect(git(fixture.workDir, "rev-parse", "HEAD")).toBe(baseline)
			trace.step("pre-existing tracked and untracked dirt produced no commit, push, or PR turn")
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

test("a bare /ferment asks what to ferment and runs the typed objective", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "ferment-v3-bare-prompt",
			gitInit: true,
			seedHome: seedGitRepository,
			responses: [{ stream: ["Finished the prompted objective."] }],
		},
		async (fixture, trace) => {
			terminal.submit("/ferment")
			await waitForText(terminal, "What would you like to ferment?")
			terminal.submit("explain the prompted answer file")
			await waitForText(terminal, "Finished the prompted objective")
			expect(chatRequests(fixture)).toHaveLength(1)
			expect(JSON.stringify(chatRequests(fixture)[0].body)).toContain("explain the prompted answer file")
			trace.step("the typed objective became the user message")
		},
	)
})
