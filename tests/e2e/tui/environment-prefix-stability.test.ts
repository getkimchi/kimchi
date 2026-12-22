import { execFileSync } from "node:child_process"
import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests, systemPromptOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const FIRST_PROMPT = "Prepare for an external branch switch"
const FIRST_USER_TURN = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

test("freezes the prompt and persists one hidden update after a branch switch", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "environment-prefix-stability",
			gitInit: true,
			responses: [
				{ ...FIRST_USER_TURN, stream: ["Ready for the branch switch."] },
				{ ...FIRST_USER_TURN, stream: ["Branch update persisted."] },
				{ ...FIRST_USER_TURN, stream: ["Environment history checked."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit(FIRST_PROMPT)
			await waitForText(terminal, "Ready for the branch switch.")
			await waitForText(terminal, PROMPT_READY)

			execFileSync("git", ["switch", "-c", "prefix-change"], { cwd: fixture.workDir, stdio: "ignore" })
			expect(execFileSync("git", ["branch", "--show-current"], { cwd: fixture.workDir, encoding: "utf8" }).trim()).toBe(
				"prefix-change",
			)
			trace.step("real Git branch changed outside the harness between user turns")

			terminal.submit("Check that the environment update persists")
			await waitForText(terminal, "Branch update persisted.")
			terminal.submit("Verify the persisted environment history")
			await waitForText(terminal, "Environment history checked.")

			const requests = chatRequests(fixture).filter((request) => JSON.stringify(request.body).includes(FIRST_PROMPT))
			expect(requests.length).toBeGreaterThanOrEqual(3)
			const firstPrompt = systemPromptOf(requests[0])
			for (const [index, request] of requests.entries()) {
				expect({ request: index + 1, systemPrompt: systemPromptOf(request) }).toEqual({
					request: index + 1,
					systemPrompt: firstPrompt,
				})
			}
			const finalHistory = JSON.stringify(requests.at(-1)?.body)
			expect(finalHistory).toContain("Environment update")
			expect(finalHistory).toContain("prefix-change")
			expect(finalHistory.split("Environment update").length - 1).toBe(1)
		},
	)
})
