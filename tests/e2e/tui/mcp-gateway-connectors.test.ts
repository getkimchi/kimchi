import { chmodSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { STREAM_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import {
	createGatewayApiHandler,
	gatewayApiHandler,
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
			await waitForText(terminal, "Gateway connectors", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Calendar", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "Issue Tracker", { timeoutMs: STREAM_TIMEOUT_MS })
			await waitForText(terminal, "needs auth", { timeoutMs: STREAM_TIMEOUT_MS })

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
				const browserScript = join(homeDir, "browser.sh")
				browserUrlFile = join(homeDir, "browser-url.txt")
				writeFileSync(browserScript, `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(browserUrlFile)}\n`)
				chmodSync(browserScript, 0o755)
				return { env: { BROWSER: browserScript } }
			},
		},
		async () => {
			terminal.write("/mcp")
			await waitForText(terminal, "/mcp")
			terminal.submit("")
			await waitForText(terminal, "Gateway connectors", { timeoutMs: STREAM_TIMEOUT_MS })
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
