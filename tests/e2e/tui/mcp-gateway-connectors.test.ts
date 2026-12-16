import { readFileSync } from "node:fs"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import {
	CONNECTIONS,
	createGatewayApiHandler,
	gatewayApiHandler,
	LEXICAL_SEARCH_GATEWAY_TOOLS,
	seedBrowserRecorder,
	seedConfiguredGateway,
	seedGatewayOAuth,
	seedSelfHostedGateway,
} from "./support/gateway-api-fixture.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import {
	gatewayMcpCall,
	modelReply,
	namespaceMcpCall,
	searchMcpTools,
	toolResultText,
} from "./support/mcp-model-script.js"

test.use(TUI_TEST_CONFIG)

test("lists gateway connectors with auth state and expands their tools", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-connectors",
			responses: [],
			account: { organizationId: "org-test" },
			httpHandler: gatewayApiHandler,
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async () => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "Connectors in Your Organization", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Calendar", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "needs auth", { timeoutMs: STREAM_TIMEOUT_MS })
			// Tools are fetched per connector on expansion; until then the row must not claim there are none.
			await waitForText(terminal, "tools load on expand", { timeoutMs: STREAM_TIMEOUT_MS })

			terminal.write("calendar")
			await waitForText(terminal, "Calendar", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "list_events", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "create_event", { timeoutMs: STREAM_TIMEOUT_MS })
		},
	)
})

test("ranks strong original-name hits ahead of a graph description match", async ({ terminal }) => {
	const longSearch = searchMcpTools("calendar events schedule meetings")
	const shortSearch = searchMcpTools("calendar events")
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-lexical-ranking",
			responses: [
				longSearch.response,
				modelReply("Calendar list ranked first for the long query."),
				shortSearch.response,
				modelReply("The short-query control kept its ranking."),
			],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({ gatewayTools: LEXICAL_SEARCH_GATEWAY_TOOLS }),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async (fixture) => {
			terminal.submit("Search for calendar scheduling tools")
			await waitForText(terminal, "Calendar list ranked first for the long query.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			const longResult = toolResultText(fixture.fake.requests, longSearch)
			const longIndices = ["Google_Calendar_list_events", "Google_Calendar_search_events", "getGraphContext"].map(
				(name) => longResult.indexOf(name),
			)
			expect(longIndices.every((index) => index >= 0)).toBe(true)
			expect(longIndices).toEqual([...longIndices].sort((a, b) => a - b))
			expect(longResult).not.toMatch(/Google_Calendar_(create|update|respond_to|delete)_event/)

			terminal.submit("Run the shorter calendar search control")
			await waitForText(terminal, "The short-query control kept its ranking.", {
				timeoutMs: STREAM_TIMEOUT_MS,
			})
			const shortResult = toolResultText(fixture.fake.requests, shortSearch)
			const shortIndices = [
				"Google_Calendar_list_events",
				"Google_Calendar_search_events",
				"Google_Calendar_create_event",
			].map((name) => shortResult.indexOf(name))
			expect(shortIndices.every((index) => index >= 0)).toBe(true)
			expect(shortIndices).toEqual([...shortIndices].sort((a, b) => a - b))
		},
	)
})

test("labels a gateway tool call with its connector", async ({ terminal }) => {
	const call = gatewayMcpCall("Google_Calendar_list_events", { days: 7 }, { serverName: "kimchi-mcp-gateway" })
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-connector-call-label",
			responses: [searchMcpTools("calendar").response, call.response, modelReply("Calendar checked.")],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({ gatewayToolName: "kimchi_mcp_gateway_Google_Calendar_list_events" }),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async (fixture) => {
			terminal.submit("Check my calendar for the next seven days")
			await waitForText(terminal, "Calendar checked.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
			const text = terminal
				.getBuffer()
				.map((row) => row.join(""))
				.join("\n")
			expect(text).toContain("[Connector] Google Calendar list events")
			expect(text).not.toContain("kimchi mcp gateway Google Calendar list events")
		},
	)
})

test("labels configured gateway calls by resolved ownership and prefix mode", async ({ terminal }) => {
	const namespace = namespaceMcpCall("Google Calendar list events", {}, { serverName: "my-gateway" })
	const prefixed = gatewayMcpCall(
		"Google_Calendar_list_events",
		{ days: 7 },
		{
			serverName: "my-gateway",
			toolPrefix: "mcp",
		},
	)
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-configured-tool-label",
			responses: [
				searchMcpTools("calendar").response,
				namespace.response,
				prefixed.response,
				modelReply("Calendar checked."),
			],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({ gatewayToolName: "Google Calendar list events" }),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
				seedConfiguredGateway(homeDir, fakeBaseUrl, "my-gateway", "mcp")
			},
		},
		async (fixture) => {
			terminal.submit("Check my calendar through my configured gateway")
			await waitForText(terminal, "Calendar checked.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(toolResultText(fixture.fake.requests, namespace)).toContain("gateway echo")
			expect(toolResultText(fixture.fake.requests, prefixed)).toContain("gateway echo")
			const titles = terminal
				.getBuffer()
				.map((row) => row.join(""))
				.filter((row) => row.includes("Google Calendar list events"))
			expect(titles.length).toBeGreaterThanOrEqual(2)
			for (const row of titles) expect(row).toContain("[Connector] Google Calendar list events")
		},
	)
})

test("authenticates a gateway connector through the browser flow", async ({ terminal }) => {
	const loginStarts: Array<{ organizationId: string; id: string; redirectUri: string }> = []
	let browserUrlFile = ""
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-oauth",
			responses: [],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({
				onLoginStart: (body) => {
					loginStarts.push(body)
				},
			}),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
				const browser = seedBrowserRecorder(homeDir)
				browserUrlFile = browser.urlFile
				return { env: { BROWSER: browser.scriptPath } }
			},
		},
		async () => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "Connectors in Your Organization", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.write("issue")
			await waitForText(terminal, "Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "OAuth finished for Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "connected", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(readFileSync(browserUrlFile, "utf8")).toContain("https://auth.example.com/authorize")
			expect(loginStarts[0]).toMatchObject({ organizationId: "org-test", id: "app-issues" })
			expect(loginStarts[0]?.redirectUri).toContain("/oauth/callback")
		},
	)
})

test("refuses redundant sign-in with a usable disconnect action for a long connector name", async ({ terminal }) => {
	const longName = "Customer Production Issue Tracker"
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-long-name-refusal",
			responses: [],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({
				connections: [{ ...CONNECTIONS[0], name: longName }],
			}),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async () => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "Connectors in Your Organization", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.write(longName)
			await waitForText(terminal, longName, { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.keyEscape()
			await waitForText(terminal, "tools load on expand", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.keyDown()
			terminal.keyPress("a", { ctrl: true })
			await waitForText(terminal, "Disconnect: ctrl+d", { timeoutMs: STREAM_TIMEOUT_MS })
			await expect(waitForText(terminal, "Customer Production Issue Tracker")).resolves.toBeUndefined()
		},
	)
})

test("keeps an empty gateway quiet and recovers tools after connector sign-in", async ({ terminal }) => {
	const call = gatewayMcpCall("gateway_echo", { message: "after-signin" }, { serverName: "kimchi-mcp-gateway" })
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-dormant-signin-recovery",
			responses: [call.response, modelReply("Recovered connector tool completed.")],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({ connections: CONNECTIONS.slice(1, 2), gatewayStartEmpty: true }),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
				const browser = seedBrowserRecorder(homeDir)
				return { env: { BROWSER: browser.scriptPath } }
			},
		},
		async (fixture) => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "No organization connector tools available", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.write("issue")
			await waitForText(terminal, "Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "OAuth finished for Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.keyPress("s", { ctrl: true })
			await waitForText(terminal, PROMPT_READY, { full: false, timeoutMs: STREAM_TIMEOUT_MS })

			terminal.submit("Use the connector tool that just recovered")
			await waitForText(terminal, "Recovered connector tool completed.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
			const text = terminal
				.getBuffer()
				.map((row) => row.join(""))
				.join("\n")
			expect(text).not.toContain("Failed to connect to kimchi-mcp-gateway")
		},
	)
})

test("retries failed org-managed discovery without an anonymous probe or a failed startup row", async ({
	terminal,
}) => {
	const call = gatewayMcpCall("gateway_echo", { message: "after-retry" }, { serverName: "kimchi-mcp-gateway" })
	const requests: Array<{ method: string; authenticated: boolean }> = []
	let recoverGateway = false
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-dormant-explicit-retry",
			responses: [call.response, modelReply("Retried connector tool completed.")],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({
				connections: [{ ...CONNECTIONS[0], auth: { basic: { username: "org", password: "fixture" } } }],
				gatewayInitializeError: () =>
					recoverGateway ? undefined : "capability aggregation failed: no backends returned capabilities",
				requireGatewayAuthorization: true,
				onGatewayRequest: (request) => requests.push(request),
			}),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async (fixture) => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "No organization connector tools available", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Calendar", { timeoutMs: STREAM_TIMEOUT_MS })
			let text = terminal
				.getBuffer()
				.map((row) => row.join(""))
				.join("\n")
			expect(text).not.toMatch(/kimchi-mcp-gateway.*failed|failed.*kimchi-mcp-gateway/)
			recoverGateway = true
			terminal.keyPress("r", { ctrl: true })
			await waitForText(terminal, "Calendar refreshed.", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.keyPress("s", { ctrl: true })
			await waitForText(terminal, PROMPT_READY, { full: false, timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("Use the connector tool after the explicit reconnect")
			await waitForText(terminal, "Retried connector tool completed.", { timeoutMs: STREAM_TIMEOUT_MS })
			expect(toolResultText(fixture.fake.requests, call)).toContain("gateway echo")
			expect(requests.length).toBeGreaterThan(0)
			expect(requests.every((request) => request.authenticated)).toBe(true)
			text = terminal
				.getBuffer()
				.map((row) => row.join(""))
				.join("\n")
			expect(text).not.toContain("Failed to connect to kimchi-mcp-gateway")
		},
	)
})

test("shows a tool-load failure and HTTP status when connector expansion gets an HTML error", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "mcp-gateway-tool-unavailable",
			responses: [],
			account: { organizationId: "org-test" },
			httpHandler: createGatewayApiHandler({ toolsErrorConnectionId: "conn-calendar" }),
			builtinGateway: true,
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedGatewayOAuth(homeDir)
				seedSelfHostedGateway(homeDir, fakeBaseUrl)
			},
		},
		async () => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "Connectors in Your Organization", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.write("calendar")
			await waitForText(terminal, "Calendar", { timeoutMs: STREAM_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "tools unavailable", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "HTTP 503", { timeoutMs: STREAM_TIMEOUT_MS })
		},
	)
})
