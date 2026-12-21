import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, installFakeSsh } from "./support/fake-ssh.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"
const REMOTE_SCREEN = "FAKE REMOTE KIMCHI"
const CTRL_BACKSLASH = "\x1c"

test("starting a session hands the terminal to the workspace and leaving keeps it running", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: "ws-qa", description: "QA Fix 1", status: "ACTIVE" }],
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-indicator",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, { tmux: "tmux 3.4" })
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				expect(viewText(terminal)).not.toContain("REMOTE")
				trace.step("local kimchi shows no remote label")

				terminal.submit("/permissions mode plan")
				await waitForText(terminal, /plan(?: → shift\+tab)? · basic\b/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("the user changes the local mode from yolo to plan")

				terminal.submit("/remote-workspaces")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, /QA Fix 1 ›\s+0\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyPress("n")
				await waitForText(terminal, REMOTE_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const created = (ssh?.read().log ?? []).find((c) => c.includes(" new-session "))
				expect(created).toContain("bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'")
				expect(created).toContain("KIMCHI_WORKSPACE_NAME=QA Fix 1")
				expect(created).toContain("-e 'KIMCHI_PERMISSIONS=plan' -e 'KIMCHI_START_MODEL=fake/basic' -- bash")
				const remoteView = viewText(terminal)
				expect(remoteView).toContain("Connecting to QA Fix 1…")
				expect(remoteView.indexOf("Connecting to QA Fix 1…")).toBeLessThan(remoteView.indexOf(REMOTE_SCREEN))
				trace.step("n starts kimchi in a tmux session and hands the terminal to it, which says where it connects")

				terminal.write(CTRL_BACKSLASH)
				await waitForText(terminal, "It keeps running.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).not.toContain(REMOTE_SCREEN)
				expect(view).toMatch(/Left [a-z0-9-]+ in QA Fix 1\. It keeps running\. Open \/remote-workspaces to return\./)
				expect(view).not.toContain("REMOTE WORKSPACE")
				trace.step("Ctrl+\\ leaves, and local kimchi says the session keeps running")

				const name = /Left ([a-z0-9-]+) in QA Fix 1/.exec(view)?.[1] ?? ""
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, /QA Fix 1 ›\s+1\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: QA Fix 1", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toMatch(new RegExp(`${name}\\s+~\\s+Running`))
				trace.step("→ lists the session that is still running")
			},
		)
	} finally {
		await fake.close()
	}
})
