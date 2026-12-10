import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeRemoteWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const PANEL_HINT = "n: new session"

function wakeCalls(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT" || c.path.endsWith(":resume"))
}

test("opening /remote-workspace lists workspaces without waking a hibernated one", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-awake", description: "awake-box", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-sleepy", description: "sleepy-box", status: "SUSPENDED", createTime: "2026-12-01T00:00:00Z" },
		],
		sessions: { "ws-awake": [{ name: "proj-abc123", alive: true, clientConnected: false }] },
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-list",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, PANEL_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("Remote workspaces")
				expect(view).toContain("awake-box")
				expect(view).toContain("sleepy-box")
				// Workspace rows use the web console's words.
				expect(view).toMatch(/sleepy-box\s+\?\s+Hibernated/)
				expect(view).toMatch(/awake-box ›\s+1\s+Active/)
				trace.step("both workspaces are listed")

				// Selection starts on awake-box, the first real workspace.
				terminal.keyRight()
				await waitForText(terminal, "proj-abc123", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("the running session is listed inside its workspace")
				terminal.keyLeft()
				await waitForText(terminal, /WORKSPACE\s+SESSIONS/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })

				// Rows: create row, awake-box, sleepy-box.
				terminal.keyPress("j")
				terminal.keyPress("i")
				await waitForText(terminal, /Sessions\s+\?/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("sleepy-box")
				trace.step("the hibernated workspace shows an unknown session count")

				expect(wakeCalls(fake)).toEqual([])
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-awake/api/session"))).toBe(true)
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-sleepy/"))).toBe(false)
				trace.step("listing made no PUT, no resume and no call to the hibernated worker")

				terminal.keyEscape()
				await waitForText(terminal, /WORKSPACE\s+SESSIONS/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(PANEL_HINT), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				expect(wakeCalls(fake)).toEqual([])
				trace.step("Esc closes the details, then the browser")
			},
		)
	} finally {
		await fake.close()
	}
})

test("c in the browser opens the create wizard", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: "ws-awake", description: "awake-box", status: "ACTIVE" }],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-create-from-browser",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, PANEL_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyPress("c")
				await waitForText(terminal, "Create a workspace", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Create your first workspace")
				trace.step("c opens the create wizard")

				terminal.keyEscape()
				await waitForText(terminal, "No workspace was created.", { timeoutMs: INPUT_TIMEOUT_MS })
				expect(fake.calls.filter((c) => c.method === "PUT")).toEqual([])
				trace.step("Esc cancels without creating a workspace")
			},
		)
	} finally {
		await fake.close()
	}
})

test("the header promotes /remote-workspace", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "remote-workspace-header", responses: [] },
		async (_fixture, trace) => {
			await waitForText(terminal, "Remote workspaces:", { timeoutMs: STARTUP_TIMEOUT_MS })
			await waitForText(terminal, "/remote-workspace", { timeoutMs: STARTUP_TIMEOUT_MS })
			expect(viewText(terminal)).not.toContain("Kimchi's special:")
			trace.step("the header right column shows the remote workspace promo")
		},
	)
})
