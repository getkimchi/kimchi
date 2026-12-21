import { execFileSync } from "node:child_process"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText, waitForTurnToSettle } from "./support/assertions.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests, systemPromptOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

test("gh/glab guidance is not in the system prompt until the CLI is used", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "gh-glab-behaviours-eager",
			gitInit: true,
			seedHome: (_homeDir, workDir) => {
				// The gh-cli behaviour used to trigger on a github.com remote.
				execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: workDir })
			},
			responses: [{ stream: ["Acknowledged."], responseModel: "kimi-k3" }],
		},
		async (fixture, trace) => {
			terminal.submit("hello")
			await waitForText(terminal, "Acknowledged.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("first turn settled")

			const chat = chatRequests(fixture)
			expect(chat.length).toBeGreaterThan(0)
			const prompt = systemPromptOf(chat[0])

			// The gh/glab bodies no longer ship in the prompt. A repo with a
			// GitHub remote pays nothing for CLI guidance it may never use; the
			// body arrives as a steer after the first `gh`/`glab` call.
			expect(prompt).not.toContain("resolveReviewThread")
			expect(prompt).not.toContain("gh pr review <N> --approve")

			// And neither ships as a bundled skill.
			expect(prompt).not.toContain("**gh-cli**")
			expect(prompt).not.toContain("**glab-cli**")
		},
	)
})

test("the real gh-cli body is steered in after the first gh invocation", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "gh-glab-behaviours-first-use",
			gitInit: true,
			seedHome: (_homeDir, workDir) => {
				execFileSync("git", ["remote", "add", "origin", "https://github.com/owner/repo.git"], { cwd: workDir })
			},
			responses: [
				{
					toolCalls: [
						{
							id: "gh-1",
							function: { name: "bash", arguments: JSON.stringify({ command: "gh pr list" }) },
						},
					],
				},
				{ stream: ["Acknowledged."], responseModel: "kimi-k3" },
			],
		},
		async (fixture, trace) => {
			terminal.submit("use gh")
			await waitForText(terminal, "Acknowledged.", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForTurnToSettle(fixture.fake.requests)
			trace.step("first turn settled")

			const chat = chatRequests(fixture)
			expect(chat.length).toBeGreaterThanOrEqual(2)
			expect(systemPromptOf(chat[0])).not.toContain("resolveReviewThread")
			// The production gh-cli body arrives as a steer after the tool result,
			// so the next model request carries one of its real markers.
			expect(JSON.stringify(chat.at(-1)?.body)).toContain("resolveReviewThread")
		},
	)
})
