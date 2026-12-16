import { expect, it } from "vitest"
import { chatRequests, systemPromptOf, toolDeclarationsOf, toolNamesOf } from "../tui/support/wire-requests.js"
import { STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const FIRST_PROMPT = "Delegate a single foreground task"
const MAIN_TURN = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

it(
	"declares Agent continuation tools before the first ACP call and never changes the prefix",
	async () => {
		const fixture = await startAcpFixture({
			artifactName: "acp-agent-prefix-stability",
			responses: [
				{
					...MAIN_TURN,
					toolCalls: [
						{
							function: {
								name: "Agent",
								arguments: JSON.stringify({
									prompt: "Reply with AGENT-FINISHED",
									description: "check prefix",
									subagent_type: "General-Purpose",
								}),
							},
						},
					],
				},
				{ forSubagent: true, stream: ["AGENT-FINISHED"] },
				{ ...MAIN_TURN, stream: ["Agent call complete."] },
				{ ...MAIN_TURN, stream: ["Declaration comparison complete."] },
			],
		})
		try {
			const sessionId = await newSession(fixture, fixture.workDir)
			expect((await prompt(fixture, sessionId, FIRST_PROMPT)).stopReason).toBe("end_turn")
			expect((await prompt(fixture, sessionId, "Compare the provider prefix")).stopReason).toBe("end_turn")

			const requests = chatRequests(fixture).filter((request) => JSON.stringify(request.body).includes(FIRST_PROMPT))
			expect(requests).toHaveLength(3)
			const firstPrompt = systemPromptOf(requests[0])
			const firstTools = toolNamesOf(requests[0])
			const firstDeclarations = toolDeclarationsOf(requests[0])
			expect(firstTools).toEqual(
				expect.arrayContaining(["Agent", "resume_subagent", "steer_subagent", "get_subagent_result"]),
			)
			for (const [index, request] of requests.entries()) {
				expect(systemPromptOf(request), `system prompt changed on request ${index + 1}`).toBe(firstPrompt)
				expect(toolNamesOf(request), `tool names changed on request ${index + 1}`).toEqual(firstTools)
				expect(toolDeclarationsOf(request), `tool declarations changed on request ${index + 1}`).toEqual(
					firstDeclarations,
				)
			}
		} finally {
			await fixture.stop()
		}
	},
	STARTUP_TIMEOUT_MS,
)
