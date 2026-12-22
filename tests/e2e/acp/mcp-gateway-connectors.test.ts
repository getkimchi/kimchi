import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
	CONNECTIONS,
	createGatewayApiHandler,
	gatewayApiHandler,
	LEXICAL_SEARCH_GATEWAY_TOOLS,
	seedBrowserRecorder,
	seedGatewayOAuth,
	seedSelfHostedGateway,
} from "../tui/support/gateway-api-fixture.js"
import { gatewayMcpCall, modelReply, searchMcpTools, toolResultText } from "../tui/support/mcp-model-script.js"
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

it("delivers the recovered lexical ranking in existing tool results", async () => {
	const longSearch = searchMcpTools("calendar events schedule meetings")
	const shortSearch = searchMcpTools("calendar events")
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-lexical-ranking",
		responses: [
			longSearch.response,
			modelReply("ACP received Calendar list first for the long query."),
			shortSearch.response,
			modelReply("ACP received the unchanged short-query control."),
		],
		account: { organizationId: "org-test" },
		httpHandler: createGatewayApiHandler({ gatewayTools: LEXICAL_SEARCH_GATEWAY_TOOLS }),
		seedHome: (homeDir, _workDir, fakeBaseUrl) => {
			seedGatewayOAuth(homeDir)
			seedSelfHostedGateway(homeDir, fakeBaseUrl)
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const longTurn = await prompt(fixture, sessionId, "Search for calendar scheduling tools")
		expect(longTurn.stopReason).toBe("end_turn")
		expect(longTurn.chunks).toContain("ACP received Calendar list first for the long query.")
		const longResult = toolResultText(fixture.fake.requests, longSearch)
		const longIndices = ["Google_Calendar_list_events", "Google_Calendar_search_events", "getGraphContext"].map(
			(name) => longResult.indexOf(name),
		)
		expect(longIndices.every((index) => index >= 0)).toBe(true)
		expect(longIndices).toEqual([...longIndices].sort((a, b) => a - b))
		expect(longResult).not.toMatch(/Google_Calendar_(create|update|respond_to|delete)_event/)

		const shortTurn = await prompt(fixture, sessionId, "Run the shorter calendar search control")
		expect(shortTurn.stopReason).toBe("end_turn")
		expect(shortTurn.chunks).toContain("ACP received the unchanged short-query control.")
		const shortResult = toolResultText(fixture.fake.requests, shortSearch)
		const shortIndices = [
			"Google_Calendar_list_events",
			"Google_Calendar_search_events",
			"Google_Calendar_create_event",
		].map((name) => shortResult.indexOf(name))
		expect(shortIndices.every((index) => index >= 0)).toBe(true)
		expect(shortIndices).toEqual([...shortIndices].sort((a, b) => a - b))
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

it("reports neutral empty-organization status only on request and stays quiet on replay", async () => {
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-empty-organization",
		responses: [],
		account: { organizationId: "org-test" },
		httpHandler: createGatewayApiHandler({ connections: [], gatewayStartEmpty: true }),
		seedHome: (homeDir) => {
			seedGatewayOAuth(homeDir)
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		let notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).not.toContain("Failed to connect to kimchi-mcp-gateway")
		await fixture.conn.request("session/load", { sessionId, cwd: fixture.workDir, mcpServers: [] })
		notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).not.toContain("Failed to connect to kimchi-mcp-gateway")

		await prompt(fixture, sessionId, "/mcp status")
		notifications = await waitFor(
			() => fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n"),
			(text) =>
				text.includes("Connectors in Your Organization") && text.includes("No organization connector tools available"),
		)
		expect(notifications).not.toContain("No MCP servers configured")
	} finally {
		await fixture.stop()
	}
})

it("recovers a failed org-managed discovery through explicit ACP reconnect", async () => {
	const call = gatewayMcpCall("gateway_echo", { message: "acp-after-retry" }, { serverName: "kimchi-mcp-gateway" })
	const requests: Array<{ method: string; authenticated: boolean }> = []
	let recoverGateway = false
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-acp-explicit-retry",
		responses: [call.response, modelReply("ACP retried connector tool completed.")],
		account: { organizationId: "org-test" },
		httpHandler: createGatewayApiHandler({
			connections: [{ ...CONNECTIONS[0], auth: { basic: { username: "org", password: "fixture" } } }],
			gatewayInitializeError: () =>
				recoverGateway ? undefined : "capability aggregation failed: no backends returned capabilities",
			requireGatewayAuthorization: true,
			onGatewayRequest: (request) => requests.push(request),
		}),
		seedHome: (homeDir, _workDir, fakeBaseUrl) => {
			seedGatewayOAuth(homeDir)
			seedSelfHostedGateway(homeDir, fakeBaseUrl)
		},
	})
	try {
		const sessionId = await newSession(fixture, fixture.workDir)
		const startup = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(startup).not.toContain("capability aggregation failed")
		await prompt(fixture, sessionId, "/mcp status")
		let notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).toContain("No organization connector tools available")
		expect(notifications).toContain("Calendar")
		expect(notifications).not.toContain("capability aggregation failed")

		recoverGateway = true
		await prompt(fixture, sessionId, "/mcp reconnect kimchi-mcp-gateway")
		const result = await prompt(fixture, sessionId, "Use the recovered gateway through ACP")
		expect(result.stopReason).toBe("end_turn")
		expect(result.chunks).toContain("ACP retried connector tool completed.")
		expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
		expect(requests.length).toBeGreaterThan(0)
		expect(requests.every((request) => request.authenticated)).toBe(true)
		notifications = fixture.client.extNotifications.map((entry) => JSON.stringify(entry.params)).join("\n")
		expect(notifications).not.toContain("Failed to connect to kimchi-mcp-gateway")
	} finally {
		await fixture.stop()
	}
})

it("authenticates a gateway connector through the non-TUI auth fallback", async () => {
	const previousBrowser = process.env.BROWSER
	const call = gatewayMcpCall("gateway_echo", { message: "acp-after-signin" }, { serverName: "kimchi-mcp-gateway" })
	let browserUrlFile = ""
	const fixture = await startAcpFixture({
		artifactName: "mcp-gateway-oauth-fallback",
		responses: [call.response, modelReply("ACP recovered connector tool completed.")],
		account: { organizationId: "org-test" },
		httpHandler: createGatewayApiHandler({ connections: CONNECTIONS.slice(1, 2), gatewayStartEmpty: true }),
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
		const recovered = await prompt(fixture, sessionId, "Use the connector tool that just recovered through ACP")
		expect(recovered.stopReason).toBe("end_turn")
		expect(recovered.chunks).toContain("ACP recovered connector tool completed.")
		expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
	} finally {
		if (previousBrowser === undefined) delete process.env.BROWSER
		else process.env.BROWSER = previousBrowser
		await fixture.stop()
	}
})
