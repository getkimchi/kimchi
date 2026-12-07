import { expect, it } from "vitest"
import { gatewayApiHandler, seedGatewayOAuth } from "../tui/support/gateway-api-fixture.js"
import { startAcpFixture } from "./support/acp-fixture.js"
import { newSession, prompt, waitFor } from "./support/scenarios.js"

it("shows gateway connectors and auth state through /mcp status", async () => {
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-connectors",
		responses: [],
		account: { organizationId: "org-test" },
		httpHandler: gatewayApiHandler,
		seedHome: (homeDir) => {
			seedGatewayOAuth(homeDir)
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const result = await prompt(fixture, sessionId, "/mcp status")
		expect(result.stopReason).toBe("end_turn")
		await waitFor(
			() => fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n"),
			(text) => text.includes("Gateway connectors") && text.includes("Calendar") && text.includes("Issue Tracker"),
		)
		const notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).toContain("connected")
		expect(notifications).toContain("disconnected")
		expect(notifications).toContain("list_events")
	} finally {
		await fixture.stop()
	}
})
