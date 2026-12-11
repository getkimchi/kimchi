import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeOAuthApp, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const TEMPLATES = [{ id: "t-py", name: "python", description: "Python 3.12" }]
// An MCP-only app that also matches github.com: the Connections step must not offer it.
const DCR_APP: FakeOAuthApp = {
	id: "dcr",
	name: "GitHub MCP server",
	hostPatterns: ["github.com"],
	discovery: { mode: "MODE_MCP_DCR" },
}

test("connecting GitHub in the wizard marks it connected", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [],
		templates: TEMPLATES,
		oauthApps: [{ id: "gh", name: "Github", hostPatterns: ["github.com", "api.github.com"] }, DCR_APP],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-git-connect",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Github · github.com  not connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Connect your accounts before you create the workspace.")
				expect(viewText(terminal)).not.toContain("GitHub MCP server")
				trace.step("the Connections step lists the GitHub app and hides the MCP-only app")

				// The cursor starts on Continue.
				terminal.keyUp()
				await waitForText(terminal, "> Github · github.com", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Waiting for Github in the browser", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("example.test/authorize?app=gh")
				expect(viewText(terminal)).toContain("(Esc to cancel)")
				trace.step("Enter starts the sign-in and shows the link while it waits")

				await waitForText(terminal, "Github · github.com  ✓ connected", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, "Github connected.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Waiting for Github")
				expect(viewText(terminal)).toContain("■ Connections")
				trace.step("the row turns connected once the backend reports it")

				// The cursor moved to Continue: nothing else needs a sign-in.
				terminal.submit("")
				await waitForText(terminal, "Open credentials in the console…", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.keyDown()
				terminal.submit("")
				await waitForText(terminal, "Connections: GitHub connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("the create summary shows GitHub connected")

				const starts = fake.calls.filter((c) => c.path.endsWith("/login:start"))
				expect(starts).toHaveLength(1)
				expect(starts[0]?.body).toMatchObject({ id: "gh", redirectUri: expect.stringMatching(/\/oauth\/callback$/) })
			},
		)
	} finally {
		await fake.close()
	}
})

test("an already connected GitHub is not asked again", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [],
		templates: TEMPLATES,
		oauthApps: [{ id: "gh", name: "Github", hostPatterns: ["github.com"], callerState: "CONNECTION_STATE_CONNECTED" }],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-git-connected",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Github · github.com  ✓ connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("a connected app shows as connected")

				terminal.keyUp()
				await waitForText(terminal, "> Github · github.com", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				terminal.keyDown()
				terminal.submit("")
				await waitForText(terminal, "Open credentials in the console…", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Waiting for Github")
				expect(fake.calls.some((c) => c.path.endsWith("/login:start"))).toBe(false)
				trace.step("Enter on the connected row starts no sign-in")
			},
		)
	} finally {
		await fake.close()
	}
})
