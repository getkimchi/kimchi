import { describe, expect, it } from "vitest"
import { startAcpFixture } from "./support/acp-fixture.js"
import { prompt, waitFor } from "./support/scenarios.js"

describe("ACP /status command", () => {
	it("reports resolved prompt storage only for the command, not ordinary turns or replay", async () => {
		const fixture = await startAcpFixture({
			artifactName: "acp-status-prompt-storage",
			responses: [{ stream: ["Ordinary reply."] }],
			policy: {
				modes: undefined,
				promptStorage: { enabled: false, source: "API_KEY" },
			},
		})
		try {
			const { sessionId } = await fixture.conn.request("session/new", {
				cwd: fixture.workDir,
				mcpServers: [],
			})
			const notificationText = () =>
				fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
			expect(notificationText()).not.toContain("Prompt storage:")

			const status = await prompt(fixture, sessionId, "/status")
			expect(status.stopReason).toBe("end_turn")
			await waitFor(notificationText, (text) => text.includes("Prompt storage: disabled · API key"))
			expect(notificationText().match(/Prompt storage: disabled · API key/g)).toHaveLength(1)
			expect(status.chunks).not.toContain("Prompt storage:")

			// UI notifications describe this invocation only. Replay is fresh wire
			// history and must not resolve live policy into an unsolicited status row.
			await fixture.conn.request("session/load", { sessionId, cwd: fixture.workDir, mcpServers: [] })
			expect(notificationText().match(/Prompt storage: disabled · API key/g)).toHaveLength(1)

			const ordinary = await prompt(fixture, sessionId, "Reply normally")
			expect(ordinary).toMatchObject({ stopReason: "end_turn", chunks: "Ordinary reply." })
			expect(notificationText().match(/Prompt storage: disabled · API key/g)).toHaveLength(1)
		} finally {
			await fixture.stop()
		}
	})
})
