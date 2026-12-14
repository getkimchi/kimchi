import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { chatRequests, systemPromptOf, toolDeclarationsOf, toolNamesOf } from "../tui/support/wire-requests.js"
import { STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const FIRST_PROMPT = "Delegate and then switch branches"
const mainTurn = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

it.fails(
	"keeps provider prefixes stable and environment updates off the plain ACP wire",
	async () => {
		const fixture = await startAcpFixture({
			artifactName: "acp-prompt-prefix-stability",
			seedHome: (_homeDir, workDir) => {
				execFileSync("git", ["init", "-b", "main"], { cwd: workDir, stdio: "ignore" })
			},
			responses: [
				{
					...mainTurn,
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
				{
					...mainTurn,
					toolCalls: [
						{
							function: { name: "bash", arguments: JSON.stringify({ command: "git switch -c prefix-change" }) },
						},
					],
				},
				{ ...mainTurn, stream: ["Agent and branch switch complete."] },
				{ ...mainTurn, stream: ["Prefix comparison complete."] },
			],
		})
		try {
			const sessionId = await newSession(fixture, fixture.workDir)
			expect((await prompt(fixture, sessionId, FIRST_PROMPT)).stopReason).toBe("end_turn")
			expect((await prompt(fixture, sessionId, "Compare the prefix now")).stopReason).toBe("end_turn")

			const mainRequests = chatRequests(fixture).filter((request) =>
				JSON.stringify(request.body).includes(FIRST_PROMPT),
			)
			expect(mainRequests).toHaveLength(4)
			const firstPrompt = systemPromptOf(mainRequests[0])
			const firstTools = toolNamesOf(mainRequests[0])
			const firstDeclarations = toolDeclarationsOf(mainRequests[0])
			expect(firstTools).toEqual(
				expect.arrayContaining(["Agent", "resume_subagent", "steer_subagent", "get_subagent_result"]),
			)
			for (const [index, request] of mainRequests.entries()) {
				expect(systemPromptOf(request), `system prompt changed on main request ${index + 1}`).toBe(firstPrompt)
				expect(toolNamesOf(request), `ordered tool declarations changed on main request ${index + 1}`).toEqual(
					firstTools,
				)
				expect(toolDeclarationsOf(request), `tool declaration contents changed on main request ${index + 1}`).toEqual(
					firstDeclarations,
				)
			}

			const finalHistory = JSON.stringify(mainRequests.at(-1)?.body)
			expect(finalHistory).toContain("Environment update")
			expect(finalHistory).toContain("prefix-change")
			expect(JSON.stringify(fixture.client.sessionUpdates)).not.toContain("Environment update")
		} finally {
			await fixture.stop()
		}
	},
	STARTUP_TIMEOUT_MS,
)
