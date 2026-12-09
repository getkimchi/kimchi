// ACP integration — /find output is visible to a default client, live and on replay.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { type AcpFixture, STARTUP_TIMEOUT_MS, startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, waitFor } from "./support/scenarios.js"

const FIND_RESPONSE = '{"matches":[{"command":"status","reason":"shows login identity, including organization ID"}]}'
const EXPECTED_OUTPUT = "/status — shows login identity, including organization ID"

describe("ACP integration — /find", () => {
	let fixture: AcpFixture

	beforeEach(async () => {
		fixture = await startAcpFixture({
			artifactName: "acp-find-command",
			responses: [{ stream: [FIND_RESPONSE] }],
		})
	}, STARTUP_TIMEOUT_MS)

	afterEach(async () => {
		await fixture.stop()
	})

	it("shows ranked matches as agent text for a client with no optional capabilities", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)

		const result = await prompt(fixture, sessionId, "/find org_id")

		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain(EXPECTED_OUTPUT)
	})

	it("replays the same output without injecting it as a new model turn", async () => {
		const sessionId = await newSession(fixture, fixture.workDir)
		await prompt(fixture, sessionId, "/find org_id")
		const modelRequests = () => fixture.fake.requests.filter((request) => request.url.includes("chat/completions"))
		expect(modelRequests()).toHaveLength(1)

		fixture.client.sessionUpdates.length = 0
		await fixture.conn.loadSession({ sessionId, cwd: fixture.workDir, mcpServers: [] })

		await waitFor(
			() => fixture.client.agentTextBySession().get(sessionId) ?? "",
			(text) => text.includes(EXPECTED_OUTPUT),
		)
		expect(modelRequests()).toHaveLength(1)
	})
})
