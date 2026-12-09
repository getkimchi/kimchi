import { readFileSync } from "node:fs"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import {
	CONNECTIONS,
	createGatewayApiHandler,
	gatewayApiHandler,
	seedBrowserRecorder,
	seedGatewayOAuth,
	seedSelfHostedGateway,
} from "./support/gateway-api-fixture.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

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
