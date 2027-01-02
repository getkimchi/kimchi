import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { installFakeSsh } from "./support/fake-ssh.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
const CLOSING_LINE = "Left QA Fix 1."

test("raw shells announce the return to local Kimchi after exit and Ctrl-D", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: WORKSPACE_ID, description: "QA Fix 1", status: "ACTIVE" }],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-raw-shell",
				responses: [],
				seedHome: (homeDir) => {
					const ssh = installFakeSsh(homeDir, { tmux: "tmux 3.4" })
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, KIMCHI_SANDBOX: "", ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit(`/terminal ${WORKSPACE_ID}`)
				await waitForText(terminal, "FAKE REMOTE SHELL", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const terminalRemote = viewText(terminal)
				expect(terminalRemote).not.toContain(CLOSING_LINE)
				trace.step("/terminal shows the named remote shell without a closing line")

				terminal.write("exit\r")
				await waitForText(terminal, CLOSING_LINE, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const afterExit = viewText(terminal)
				expect(afterExit).toContain(PROMPT_READY)
				expect(afterExit).not.toContain("FAKE REMOTE SHELL")
				expect(afterExit.split(CLOSING_LINE)).toHaveLength(2)
				trace.step("exit restores local Kimchi and prints one named closing line")

				terminal.submit("/remote-workspaces")
				await waitForText(terminal, "→: sessions", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, "FAKE REMOTE SHELL", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const browserRemote = viewText(terminal)
				expect(browserRemote).not.toContain(CLOSING_LINE)
				trace.step("Enter opens the named remote shell without a closing line")

				terminal.write("\x04")
				await waitForText(terminal, CLOSING_LINE, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const afterCtrlD = viewText(terminal)
				expect(afterCtrlD).toContain(PROMPT_READY)
				expect(afterCtrlD).not.toContain("FAKE REMOTE SHELL")
				expect(afterCtrlD.split(CLOSING_LINE)).toHaveLength(2)
				trace.step("Ctrl-D restores local Kimchi and prints the second named closing line")
			},
		)
	} finally {
		await fake.close()
	}
})
