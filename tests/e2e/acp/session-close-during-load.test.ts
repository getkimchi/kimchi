import { expect, it } from "vitest"
import { startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt } from "./support/scenarios.js"

// A close sent while a load of the same session was still in flight used to
// answer {} at once and leave the load to publish the session as live (#2199).
it("closes a session whose session/load is still in flight", async () => {
	const fixture = await startAcpFixture({
		artifactName: "session-close-during-load",
		responses: [{ stream: ["first reply"] }],
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		expect((await prompt(fixture, sessionId, "first question")).stopReason).toBe("end_turn")
		await fixture.conn.request("session/close", { sessionId })

		// Sent back to back: the close reaches the agent while the load is
		// still opening the session.
		const load = fixture.conn.request("session/load", { sessionId, cwd: fixture.workDir, mcpServers: [] })
		const close = fixture.conn.request("session/close", { sessionId })
		await expect(load).resolves.toMatchObject({ configOptions: expect.any(Array) })
		await expect(close).resolves.toEqual({})

		const afterClose = await prompt(fixture, sessionId, "second question")
		expect(afterClose.stopReason).toBe("ERROR")
		expect(afterClose.error).toMatchObject({
			code: -32602,
			message: expect.stringContaining(`unknown sessionId ${sessionId}`),
		})
	} finally {
		await fixture.stop()
	}
})
