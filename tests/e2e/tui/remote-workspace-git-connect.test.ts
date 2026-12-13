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
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Github  not connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				await waitForText(terminal, "github.com", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Connect your accounts before you create the workspace.")
				expect(viewText(terminal)).not.toContain("GitHub MCP server")
				trace.step("the Connections step lists the GitHub app and hides the MCP-only app")

				// The cursor starts on Continue.
				terminal.keyUp()
				await waitForText(terminal, "> Github  ", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Waiting for Github in the browser", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("example.test/authorize?app=gh")
				expect(viewText(terminal)).toContain("(Esc to cancel)")
				trace.step("Enter starts the sign-in and shows the link while it waits")

				await waitForText(terminal, "Github  ✓ connected", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, "Github connected.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Waiting for Github")
				expect(viewText(terminal)).toContain("■ Connections")
				trace.step("the row turns connected once the backend reports it")

				// The cursor moved to Continue: nothing else needs a sign-in.
				terminal.submit("")
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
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
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Github  ✓ connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				await waitForText(terminal, "github.com", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("a connected app shows as connected")

				terminal.keyUp()
				await waitForText(terminal, "> Github  ", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				terminal.keyDown()
				terminal.submit("")
				await waitForText(terminal, "You have no credentials yet.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Waiting for Github")
				expect(fake.calls.some((c) => c.path.endsWith("/login:start"))).toBe(false)
				trace.step("Enter on the connected row starts no sign-in")
			},
		)
	} finally {
		await fake.close()
	}
})

test("a second GitHub app can be connected when another one already is", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [],
		templates: TEMPLATES,
		oauthApps: [
			{ id: "gh", name: "Github", hostPatterns: ["github.com"], callerState: "CONNECTION_STATE_CONNECTED" },
			{ id: "gh2", name: "Github-kimchi", hostPatterns: ["github.com"] },
		],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-git-second-app",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "Create your first workspace", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Python 3.12", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Github-kimchi  not connected", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Github  ✓ connected")
				expect(viewText(terminal)).not.toContain("not needed")
				trace.step("each GitHub app shows its own state")

				// The cursor starts on Continue; the second app is the row above.
				terminal.keyUp()
				await waitForText(terminal, "> Github-kimchi  ", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "Waiting for Github-kimchi in the browser", {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				trace.step("Enter starts a sign-in for the second app")

				await waitForText(terminal, "Github-kimchi  ✓ connected", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const starts = fake.calls.filter((c) => c.path.endsWith("/login:start"))
				expect(starts).toHaveLength(1)
				expect(starts[0]?.body).toMatchObject({ id: "gh2" })
				trace.step("the second app turns connected too")
			},
		)
	} finally {
		await fake.close()
	}
})
