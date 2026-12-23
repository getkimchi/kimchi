import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, waitForText } from "./support/assertions.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { seedExpiringOAuthCredential } from "./support/oauth-refresh.js"

test.use(TUI_TEST_CONFIG)

test("status panel opens and dismisses on a key press", async ({ terminal }) => {
	await runKimchiSession(terminal, { artifactName: "status-panel", responses: [] }, async (_fixture, trace) => {
		// Write then submit separately so the command is visible before Enter fires.
		terminal.write("/status")
		await waitForText(terminal, "/status", { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("typed /status")
		terminal.submit("")

		// The Status panel shows a snapshot of version → login → session/model/MCP.
		await waitForText(terminal, "Status", { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("status panel open")

		await expect(terminal.getByText("Version:")).toBeVisible()
		await expect(terminal.getByText("Login method:")).toBeVisible()
		await expect(terminal.getByText("Session ID:")).toBeVisible()
		await expect(terminal.getByText("cwd:")).toBeVisible()
		await expect(terminal.getByText("Model:")).toBeVisible()
		await expect(terminal.getByText("MCP servers:")).toBeVisible()
		await expect(terminal.getByText("Prompt storage: unavailable")).toBeVisible()
		await expect(terminal.getByText("press any key to close")).toBeVisible()
		trace.step("all rows visible")

		// Unnamed session shows the /name hint.
		await expect(terminal.getByText("(unnamed — use /name to add a name)")).toBeVisible()
		trace.step("unnamed-session hint visible")

		// Any key dismisses and restores the prompt.
		terminal.keyEscape()
		await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
		trace.step("dismissed — prompt restored")
	})
})

test("status panel reports an API-key storage override over team policy", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-panel-api-key-storage",
			responses: [],
			policy: {
				modes: undefined,
				promptStorage: { enabled: false, source: "API_KEY" },
			},
		},
		async (_fixture, trace) => {
			terminal.write("/status")
			await waitForText(terminal, "/status", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "Prompt storage: disabled · API key", { timeoutMs: INPUT_TIMEOUT_MS })
			await expect(terminal.getByText("Login method:")).toBeVisible()
			await expect(terminal.getByText("Session ID:")).toBeVisible()
			await expect(terminal.getByText("Model:")).toBeVisible()
			trace.step("server-resolved API-key override visible alongside existing rows")
			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
		},
	)
})

test("status panel reports team-enabled prompt storage for SSO", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{
			artifactName: "status-panel-sso-storage",
			responses: [],
			policy: {
				modes: undefined,
				promptStorage: { enabled: true, source: "TEAM" },
			},
			seedHome: (homeDir, _workDir, fakeBaseUrl) => {
				seedExpiringOAuthCredential(homeDir, `${fakeBaseUrl}/oauth/token`, "org-e2e")
			},
		},
		async (_fixture, trace) => {
			terminal.write("/status")
			await waitForText(terminal, "/status", { timeoutMs: INPUT_TIMEOUT_MS })
			terminal.submit("")
			await waitForText(terminal, "Login method:   Kimchi SSO", { timeoutMs: INPUT_TIMEOUT_MS })
			await waitForText(terminal, "Prompt storage: enabled · team", { timeoutMs: INPUT_TIMEOUT_MS })
			trace.step("SSO login and server-resolved team setting visible together")
			terminal.keyEscape()
			await waitForText(terminal, PROMPT_READY, { timeoutMs: INPUT_TIMEOUT_MS })
		},
	)
})
