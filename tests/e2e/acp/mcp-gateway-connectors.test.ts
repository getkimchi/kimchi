import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
	CONNECTIONS,
	createGatewayApiHandler,
	gatewayApiHandler,
	seedBrowserRecorder,
	seedGatewayOAuth,
	seedSelfHostedGateway,
} from "../tui/support/gateway-api-fixture.js"
import { gatewayMcpCall, modelReply, toolResultText } from "../tui/support/mcp-model-script.js"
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
			(text) =>
				text.includes("Connectors in Your Organization") && text.includes("Calendar") && text.includes("Issue Tracker"),
		)
		const notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).toContain("connected")
		expect(notifications).toContain("needs auth")
		expect(notifications).toContain("tools load on expand")
	} finally {
		await fixture.stop()
	}
})

it("streams a gateway tool call through ACP", async () => {
	const call = gatewayMcpCall("gateway_echo", { message: "hello" }, { serverName: "kimchi-mcp-gateway" })
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-tool-call",
		responses: [call.response, modelReply("Gateway tool completed.")],
		account: { organizationId: "org-test" },
		httpHandler: gatewayApiHandler,
		seedHome: (homeDir, _workDir, fakeBaseUrl) => {
			seedGatewayOAuth(homeDir)
			seedSelfHostedGateway(homeDir, fakeBaseUrl)
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const result = await prompt(fixture, sessionId, "Use the gateway echo tool")
		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain("Gateway tool completed.")
		expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
	} finally {
		await fixture.stop()
	}
})

it("authenticates a gateway connector through the non-TUI auth fallback", async () => {
	const previousBrowser = process.env.BROWSER
	let browserUrlFile = ""
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-oauth-fallback",
		responses: [],
		account: { organizationId: "org-test" },
		httpHandler: createGatewayApiHandler({ connections: CONNECTIONS.slice(1, 2) }),
		seedHome: (homeDir, _workDir, fakeBaseUrl) => {
			seedGatewayOAuth(homeDir)
			seedSelfHostedGateway(homeDir, fakeBaseUrl)
			const recorder = seedBrowserRecorder(homeDir)
			browserUrlFile = recorder.urlFile
			process.env.BROWSER = recorder.scriptPath
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		await prompt(fixture, sessionId, "/mcp status")
		await waitFor(
			() => fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n"),
			(text) => text.includes("Connectors in Your Organization"),
		)
		const statusText = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(statusText).toContain("Issue Tracker")
		const result = await prompt(fixture, sessionId, "/mcp-auth")
		expect(result.stopReason).toBe("end_turn")
		await waitFor(
			() => fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n"),
			(text) => text.includes("OAuth finished for Connectors in Your Organization: Issue Tracker"),
		)
		expect(readFileSync(browserUrlFile, "utf8")).toContain("https://auth.example.com/authorize")
	} finally {
		if (previousBrowser === undefined) delete process.env.BROWSER
		else process.env.BROWSER = previousBrowser
		await fixture.stop()
	}
})
