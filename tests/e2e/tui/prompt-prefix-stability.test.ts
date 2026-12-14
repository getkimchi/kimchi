import { expect, test } from "@microsoft/tui-test"
import { waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { seedMemoryHome } from "./support/memory-e2e.js"
import { chatRequests, systemPromptOf, toolDeclarationsOf, toolNamesOf } from "./support/wire-requests.js"

test.use(TUI_TEST_CONFIG)

const FIRST_PROMPT = "Start background work for my dog"
const FIRST_USER_TURN = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

test.fail("provider prefixes stay stable across a wake, Agent call, and branch switch", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "prompt-prefix-stability",
			gitInit: true,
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
							id: "background",
							function: { name: "bash", arguments: JSON.stringify({ command: "sleep 3 && echo WAKE-FINISHED" }) },
						},
					],
				},
				{ ...FIRST_USER_TURN, stream: ["Background started."] },
				{
					...FIRST_USER_TURN,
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
				{
					...FIRST_USER_TURN,
					toolCalls: [
						{
							id: "branch",
							function: { name: "bash", arguments: JSON.stringify({ command: "git switch -c prefix-change" }) },
						},
					],
				},
				{ ...FIRST_USER_TURN, stream: ["Wake, Agent, and branch switch complete."] },
				{ ...FIRST_USER_TURN, stream: ["Prefix comparison complete."] },
			],
		},
		async (fixture, trace) => {
			terminal.submit(FIRST_PROMPT)
			await waitForText(terminal, "Background started.")
			await waitForText(terminal, PROMPT_READY)
			trace.step("user turn settled with a live background command")

			await waitForText(terminal, "Wake, Agent, and branch switch complete.", { timeoutMs: 30_000 })
			await waitForText(terminal, PROMPT_READY)
			trace.step("exit wake ran Agent and switched the Git branch")

			terminal.submit("Compare the prefix after all background work")
			await waitForText(terminal, "Prefix comparison complete.")

			const mainRequests = chatRequests(fixture).filter((request) =>
				JSON.stringify(request.body).includes(FIRST_PROMPT),
			)
			expect(mainRequests.length).toBeGreaterThanOrEqual(6)
			const firstPrompt = systemPromptOf(mainRequests[0])
			const firstTools = toolNamesOf(mainRequests[0])
			const firstDeclarations = toolDeclarationsOf(mainRequests[0])
			expect(firstPrompt).toContain("the user's dog is named Fred")
			expect(firstTools).toEqual(
				expect.arrayContaining(["Agent", "resume_subagent", "steer_subagent", "get_subagent_result"]),
			)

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
			const finalHistory = JSON.stringify(mainRequests.at(-1)?.body)
			expect(finalHistory).toContain("Environment update")
			expect(finalHistory).toContain("prefix-change")
		},
	)
})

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
