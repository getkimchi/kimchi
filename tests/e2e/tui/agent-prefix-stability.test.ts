import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { chatRequests, systemPromptOf, toolDeclarationsOf, toolNamesOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const FIRST_PROMPT = "Delegate a single foreground task"
const MAIN_TURN = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

test("declares Agent continuation tools before the first call and never changes the prefix", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "agent-prefix-stability",
			responses: [
				{
					...MAIN_TURN,
					toolCalls: [
						{
							id: "agent",
							function: {
								name: "Agent",
								arguments: JSON.stringify({
									prompt: "Reply with AGENT-FINISHED",
									description: "check prefix",
									subagent_type: "General-Purpose",
									run_in_background: false,
								}),
							},
						},
					],
				},
				{ forSubagent: true, stream: ["AGENT-FINISHED"] },
				{ ...MAIN_TURN, stream: ["Agent call complete."] },
				{ ...MAIN_TURN, stream: ["Declaration comparison complete."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit(FIRST_PROMPT)
			await waitForText(terminal, "Agent call complete.")
			await waitForText(terminal, PROMPT_READY)
			trace.step("a real Agent result returned")

			terminal.submit("Compare the provider prefix")
			await waitForText(terminal, "Declaration comparison complete.")

			const requests = chatRequests(fixture).filter((request) => JSON.stringify(request.body).includes(FIRST_PROMPT))
			expect(requests).toHaveLength(3)
			const firstPrompt = systemPromptOf(requests[0])
			const firstTools = toolNamesOf(requests[0])
			const firstDeclarations = toolDeclarationsOf(requests[0])
			expect(firstTools).toEqual(
				expect.arrayContaining(["Agent", "resume_subagent", "steer_subagent", "get_subagent_result"]),
			)
			for (const [index, request] of requests.entries()) {
				expect({ request: index + 1, systemPrompt: systemPromptOf(request) }).toEqual({
					request: index + 1,
					systemPrompt: firstPrompt,
				})
				expect({ request: index + 1, toolNames: toolNamesOf(request) }).toEqual({
					request: index + 1,
					toolNames: firstTools,
				})
				expect({ request: index + 1, toolDeclarations: toolDeclarationsOf(request) }).toEqual({
					request: index + 1,
					toolDeclarations: firstDeclarations,
				})
			}
		},
	)
})
