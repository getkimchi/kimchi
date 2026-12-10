import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"
const GREETING = "fake remote shell for fix-flaky"

function topLine(text: string): string {
	return text.split("\n")[0] ?? ""
}

test("an attached session shows the remote workspace bar until you leave", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: "ws-qa", description: "QA Fix 1", status: "ACTIVE" }],
		sessions: { "ws-qa": [{ name: "fix-flaky", alive: true, clientConnected: false }] },
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-indicator",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				expect(viewText(terminal)).not.toContain("REMOTE")
				trace.step("local kimchi shows no remote label")

				terminal.submit("/remote-workspace")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: QA Fix 1", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.submit("")
				await waitForText(terminal, GREETING, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const top = topLine(viewText(terminal))
				expect(top.startsWith(" REMOTE WORKSPACE  QA Fix 1 │")).toBe(true)
				expect(top).toContain("1:fix-flaky")
				expect(top.endsWith("ctrl+d: leave")).toBe(true)
				trace.step("Enter on the session attaches, and the top line names the remote workspace")

				terminal.write("\x04")
				await waitForText(terminal, (text) => !text.includes(GREETING), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				expect(viewText(terminal)).not.toContain("REMOTE")
				trace.step("ctrl+d leaves, and local kimchi shows no remote label again")
			},
		)
	} finally {
		await fake.close()
	}
})
