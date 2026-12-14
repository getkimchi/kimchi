import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { seedMemoryHome } from "./support/memory-e2e.js"
import { chatRequests, systemPromptOf, toolDeclarationsOf, toolNamesOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const FIRST_PROMPT = "Start background work for my dog"
const FIRST_USER_TURN = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

test("memory prefix stays stable across a background wake", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "memory-prefix-wake",
			enableMemoryEmbeddings: true,
			env: {
				KIMCHI_ENABLE_RESOURCES: "extensions.memory",
				KIMCHI_MEMORY_CAPTURE: "off",
				KIMCHI_MEMORY_DECISION_GATE: "off",
			},
			seedHome: (homeDir) => {
				seedMemoryHome(homeDir, [{ id: "prefix-fred", text: "the user's dog is named Fred" }])
			},
			responses: [
				{
					...FIRST_USER_TURN,
					toolCalls: [
						{
							id: "memory-background",
							function: { name: "bash", arguments: JSON.stringify({ command: "sleep 3 && echo WAKE-FINISHED" }) },
						},
					],
				},
				{ ...FIRST_USER_TURN, stream: ["Background started."] },
				{ ...FIRST_USER_TURN, stream: ["Memory wake complete."] },
				{ ...FIRST_USER_TURN, stream: ["Memory stable after the next user turn."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit(FIRST_PROMPT)
			await waitForText(terminal, "Background started.")
			await waitForText(terminal, PROMPT_READY)

			await waitForText(terminal, "Memory wake complete.", { timeoutMs: 30_000 })
			await waitForText(terminal, PROMPT_READY)
			trace.step("background exit triggered its own model run")

			terminal.submit("Check memory after the wake")
			await waitForText(terminal, "Memory stable after the next user turn.")

			const mainRequests = chatRequests(fixture).filter((request) =>
				JSON.stringify(request.body).includes(FIRST_PROMPT),
			)
			expect(mainRequests.length).toBeGreaterThanOrEqual(4)
			const firstPrompt = systemPromptOf(mainRequests[0])
			const firstTools = toolNamesOf(mainRequests[0])
			const firstDeclarations = toolDeclarationsOf(mainRequests[0])
			expect(firstPrompt).toContain("the user's dog is named Fred")
			for (const [index, request] of mainRequests.entries()) {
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
