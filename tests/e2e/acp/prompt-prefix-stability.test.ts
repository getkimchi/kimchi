import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { chatRequests, systemPromptOf } from "../tui/support/wire-requests.js"
import { STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

const FIRST_PROMPT = "Prepare for an external branch switch"
const mainTurn = { match: (request: { body: unknown }) => JSON.stringify(request.body).includes(FIRST_PROMPT) }

it(
	"keeps the frozen prompt in provider history and environment updates off the plain ACP wire",
	async () => {
		const fixture = await startAcpFixture({
			artifactName: "acp-environment-prefix-stability",
			seedHome: (_homeDir, workDir) => {
				execFileSync("git", ["init", "-b", "main"], { cwd: workDir, stdio: "ignore" })
			},
			responses: [
				{ ...mainTurn, stream: ["Ready for the branch switch."] },
				{ ...mainTurn, stream: ["Branch update persisted."] },
				{ ...mainTurn, stream: ["Environment history checked."] },
			],
		})
		try {
			const sessionId = await newSession(fixture, fixture.workDir)
			expect((await prompt(fixture, sessionId, FIRST_PROMPT)).stopReason).toBe("end_turn")

			execFileSync("git", ["switch", "-c", "prefix-change"], { cwd: fixture.workDir, stdio: "ignore" })
			expect(execFileSync("git", ["branch", "--show-current"], { cwd: fixture.workDir, encoding: "utf8" }).trim()).toBe(
				"prefix-change",
			)
			expect((await prompt(fixture, sessionId, "Check that the environment update persists")).stopReason).toBe(
				"end_turn",
			)
			expect((await prompt(fixture, sessionId, "Verify the persisted environment history")).stopReason).toBe("end_turn")

			const requests = chatRequests(fixture).filter((request) => JSON.stringify(request.body).includes(FIRST_PROMPT))
			expect(requests).toHaveLength(3)
			const firstPrompt = systemPromptOf(requests[0])
			for (const request of requests) expect(systemPromptOf(request)).toBe(firstPrompt)

			// The ACP session carries the same minimal prompt as the TUI — the new
			// task/done rules and the interactive user section, never the headless one.
			for (const section of [
				"## Doing the task",
				"## Done means the task's criteria pass",
				"## Working with the user",
			]) {
				expect(firstPrompt).toContain(section)
			}
			expect(firstPrompt).not.toContain("## Autonomous session")

			const finalHistory = JSON.stringify(requests.at(-1)?.body)
			expect(finalHistory).toContain("Environment update")
			expect(finalHistory).toContain("prefix-change")
			expect(finalHistory.split("Environment update").length - 1).toBe(1)
			expect(JSON.stringify(fixture.client.sessionUpdates)).not.toContain("environment_update")

			await fixture.conn.loadSession({ sessionId, cwd: fixture.workDir, mcpServers: [] })
			expect(JSON.stringify(fixture.client.sessionUpdates)).not.toContain("environment_update")
		} finally {
			await fixture.stop()
		}
	},
	STARTUP_TIMEOUT_MS,
)
