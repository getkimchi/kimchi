import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeRemoteWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, installFakeSsh } from "./support/fake-ssh.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const PANEL_HINT = "n: new session"

function wakeCalls(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT" || c.path.endsWith(":resume"))
}

test("opening /remote-workspaces lists workspaces without waking a hibernated one", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-awake", description: "awake-box", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-sleepy", description: "sleepy-box", status: "SUSPENDED", createTime: "2026-12-01T00:00:00Z" },
		],
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-list",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, { tmux: "tmux 3.4", sessions: [{ name: "proj-abc123" }] })
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, PANEL_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				// The list shows before the ssh probe answers; the count fills in after.
				await waitForText(terminal, /awake-box ›\s+1\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("Remote workspaces")
				expect(view).toContain("sleepy-box")
				// Workspace rows use the web console's words.
				// kimchi did not ask the hibernated workspace, so its count cell stays empty.
				expect(view).toMatch(/sleepy-box ›\s+Hibernated/)
				expect(view).not.toMatch(/sleepy-box\s+\?/)
				const log = ssh?.read().log ?? []
				expect(log[0]).toContain(" list-sessions ")
				// Then the sessions of the awake workspace preload: one more tmux list and the chat list.
				expect(log.every((c) => c.includes(" list-sessions ") || c.includes("--mode acp"))).toBe(true)
				trace.step("both workspaces are listed, and the running one gets its count")

				// Selection starts on awake-box, the first real workspace.
				terminal.keyRight()
				await waitForText(terminal, "proj-abc123", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("the running session is listed inside its workspace")
				terminal.keyLeft()
				await waitForText(terminal, /WORKSPACE\s+RUNNING SESSIONS/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })

				// Rows: create row, awake-box, sleepy-box.
				terminal.keyPress("j")
				terminal.keyPress("i")
				await waitForText(terminal, /Running sessions\s+-/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("sleepy-box")
				trace.step("the hibernated workspace shows no session count")

				expect(wakeCalls(fake)).toEqual([])
				const remote = ssh?.read().log ?? []
				expect(remote.some((c) => c.includes(" new-session ") || c.includes(" kill-session "))).toBe(false)
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-sleepy/"))).toBe(false)
				trace.step("listing made no PUT, no resume, only list calls over ssh, and no call to the hibernated one")

				terminal.keyEscape()
				await waitForText(terminal, /WORKSPACE\s+RUNNING SESSIONS/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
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

test("a second open shows the list at once and refreshes it", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: "ws-awake", description: "awake-box", status: "ACTIVE" }],
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-kept-list",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, { tmux: "tmux 3.4", sessions: [{ name: "proj-abc123" }] })
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, /awake-box ›\s+1\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(PANEL_HINT), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				trace.step("the first open counts one session")

				// A second session starts elsewhere; the slow list keeps the old count visible for a while.
				ssh?.update((state) => {
					state.sessions.push({ name: "proj-def456", cwd: "/home/sandbox", attached: false })
					state.listDelayMs = 2_000
				})
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, /awake-box ›\s+1\s+Active/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("Loading remote workspaces…")
				trace.step("the second open shows the kept list at once, with the old count")

				await waitForText(terminal, /awake-box ›\s+2\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				trace.step("the refresh brings the new count")

				terminal.keyRight()
				await waitForText(terminal, "proj-def456", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("proj-abc123")
				expect(wakeCalls(fake)).toEqual([])
				trace.step("→ lists both sessions, and nothing was woken")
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
				seedHome: (homeDir) => ({
					env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...installFakeSsh(homeDir, { tmux: "tmux 3.4" }).env },
				}),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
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

test("the header promotes /remote-workspaces", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "remote-workspace-header", responses: [] },
		async (_fixture, trace) => {
			await waitForText(terminal, "Remote workspaces:", { timeoutMs: STARTUP_TIMEOUT_MS })
			await waitForText(terminal, "/remote-workspaces", { timeoutMs: STARTUP_TIMEOUT_MS })
			expect(viewText(terminal)).not.toContain("Kimchi's special:")
			trace.step("the header right column shows the remote workspace promo")
		},
	)
})

test("typing /remote offers /remote-workspaces and not remote-run", async ({ terminal }) => {
	await runKimchiSession(
		terminal,
		{ artifactName: "remote-command-palette", responses: [], env: { KIMCHI_REMOTE_RUN: "1" } },
		async (_fixture, trace) => {
			await waitForText(terminal, "Warning: In YOLO", { timeoutMs: STARTUP_TIMEOUT_MS })
			terminal.write("/remote")
			const menuRow = "Access remote workspaces and their kimchi sessions"
			// Startup can replace the autocomplete provider, which closes an open menu until the next key.
			const deadline = Date.now() + STARTUP_TIMEOUT_MS
			while (!viewText(terminal).includes(menuRow) && Date.now() < deadline) {
				terminal.keyBackspace()
				terminal.write("e")
				await waitForText(terminal, menuRow, { timeoutMs: 1_000, full: false }).catch(() => {})
			}
			await waitForText(terminal, menuRow, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			expect(viewText(terminal)).not.toContain("remote-run")
			trace.step("/remote autocomplete offers remote-workspaces without remote-run")
		},
	)
})
