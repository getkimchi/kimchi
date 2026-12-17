import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeRemoteWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, installFakeSsh } from "./support/fake-ssh.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"
const RESUME_ROW = "+ Resume a saved chat"
const NEW_SESSION_ROW = "+ Start new session"
const WAKE_ROW = "Resume and load sessions"
const HIBERNATED_NOTE = "Workspace is hibernated, no running sessions. Resume workspace to load sessions."
const WAKING_NOTE = "Resuming the workspace… This can take a minute."

function wakeCalls(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT" || c.path.endsWith(":resume"))
}

/** The background probes and preloads run after the panel shows; wait until they all ran. */
async function waitForLog(length: () => number, expected: number): Promise<void> {
	const startedAt = Date.now()
	while (length() < expected && Date.now() - startedAt < STARTUP_TIMEOUT_MS) {
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
	expect(length()).toBe(expected)
}

test("search and drill into a workspace's sessions", async ({ terminal }) => {
	// Newest first: the list sorts by the create time.
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-store", description: "storefront-redesign", status: "ACTIVE", createTime: "2026-12-03T00:00:00Z" },
			{ id: "ws-pay", description: "payments-api", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-docs", description: "docs-site", status: "ACTIVE", createTime: "2026-12-01T00:00:00Z" },
			{ id: "ws-gone", description: "deleted-prototype", status: "ARCHIVED", createTime: "2026-12-04T00:00:00Z" },
		],
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-browse-search",
				responses: [],
				// The fake ssh answers every workspace the same, so each awake one lists these.
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, {
						tmux: "tmux 3.4",
						sessions: [
							{ name: "fix-flaky-checkout", attached: true, chatId: "01a263ff-b912-72d9-a558-a5bdb1047e9a" },
							{ name: "bundle-size" },
						],
						chats: [
							{ id: "01a263ff-b912-72d9-a558-a5bdb1047e9a", title: "Why does checkout fail?" },
							{
								id: "01a263ff-b912-72d9-a558-a5bdb1047e9b",
								title: "Plan the landing page",
								cwd: "/home/sandbox/storefront",
							},
						],
						// The chat list waits until the test has seen the loading state.
						chatsHeld: true,
					})
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				await waitForText(terminal, /payments-api ›\s+2\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const list = viewText(terminal)
				expect(list).toContain("Remote workspaces")
				expect(list).toContain("+ Create new workspace")
				expect(list).toContain("storefront-redesign")
				expect(list).toContain("docs-site")
				expect(list).not.toContain("fix-flaky-checkout")
				expect(list).not.toContain("deleted-prototype")
				trace.step("the workspace table lists the create row and the three live workspaces, not the deleted one")

				terminal.keyPress("/")
				terminal.write("pay")
				await waitForText(terminal, (text) => text.includes("/ pay") && !text.includes("storefront-redesign"), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				const filtered = viewText(terminal)
				expect(filtered).toContain("payments-api")
				expect(filtered).not.toContain("docs-site")
				expect(filtered).toContain("+ Create new workspace")
				trace.step("typing filters the table to one workspace")

				terminal.write("zzz")
				await waitForText(terminal, "No workspaces match.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("payments-api")
				expect(viewText(terminal)).toContain("+ Create new workspace")
				trace.step("a query without matches says so and keeps the create row")

				terminal.keyEscape()
				await waitForText(
					terminal,
					(text) => text.includes("/ Search workspaces…") && text.includes("storefront-redesign"),
					{
						timeoutMs: INPUT_TIMEOUT_MS,
						full: false,
					},
				)
				trace.step("Esc clears the search and shows every workspace again")

				terminal.keyDown()
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: payments-api", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const sessions = viewText(terminal)
				expect(sessions).toContain("/ Search sessions…")
				expect(sessions).toContain(NEW_SESSION_ROW)
				expect(sessions).toMatch(/> fix-flaky-checkout\s+~\s+Running/)
				expect(sessions).toMatch(/bundle-size\s+~\s+Running/)
				expect(sessions).toContain("Loading sessions…")
				expect(sessions).toContain("←: workspaces")
				expect(sessions).toContain("d: stop")
				expect(sessions).not.toContain(RESUME_ROW)
				trace.step("→ shows the pinned new-session row and both running sessions at once, and says that the rest loads")

				ssh?.update((state) => {
					state.chatsHeld = false
				})
				await waitForText(terminal, "Plan the landing page", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const chats = viewText(terminal)
				expect(chats).toMatch(/> Why does checkout fail\?\s+~\s+Running/)
				expect(chats).not.toContain("fix-flaky-checkout")
				expect(chats.match(/Why does checkout fail/g)).toHaveLength(1)
				expect(chats).toMatch(/bundle-size\s+~\s+Running/)
				expect(chats).toMatch(/Plan the landing page\s+storefront\s+Saved/)
				expect(chats).not.toContain("Loading sessions…")
				expect(chats.indexOf(NEW_SESSION_ROW)).toBeLessThan(chats.indexOf("Why does checkout fail"))
				trace.step("the saved chats show below; the running chat has its title and shows once")

				terminal.keyPress("/")
				terminal.write("landing")
				await waitForText(terminal, /> Plan the landing page/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).not.toContain("bundle-size")
				terminal.keyEscape()
				await waitForText(terminal, "bundle-size", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("search finds a saved chat by its title")

				terminal.keyLeft()
				await waitForText(terminal, LIST_HINT, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Remote workspaces")
				expect(viewText(terminal)).toMatch(/> payments-api/)
				trace.step("← goes back to the list with the same workspace selected")

				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(LIST_HINT), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(wakeCalls(fake)).toEqual([])
				trace.step("Esc closes the browser; nothing was woken")
			},
		)
	} finally {
		await fake.close()
	}
})

test("a hibernated workspace resumes and loads its sessions in the browser", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-awake", description: "awake-box", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-sleepy", description: "sleepy-box", status: "SUSPENDED", createTime: "2026-12-01T00:00:00Z" },
		],
		// The woken workspace stays "starting" until the test has seen the waking note.
		startupHeld: true,
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-browse-hibernated",
				responses: [],
				// The fake ssh answers every workspace the same, so the woken one lists these too.
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, {
						tmux: "tmux 3.4",
						sessions: [{ name: "fix-flaky-checkout", chatId: "01a263ff-b912-72d9-a558-a5bdb1047e9a" }],
						chats: [
							{ id: "01a263ff-b912-72d9-a558-a5bdb1047e9a", title: "Why does checkout fail?" },
							{
								id: "01a263ff-b912-72d9-a558-a5bdb1047e9b",
								title: "Plan the landing page",
								cwd: "/home/sandbox/storefront",
							},
						],
					})
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspaces")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toMatch(/sleepy-box ›\s+Hibernated/)
				// The awake workspace's probe (one tmux list) and its preload (the chat list and one more tmux list).
				await waitForLog(() => ssh?.read().log.length ?? 0, 3)

				const sshCalls = ssh?.read().log.length
				terminal.keyDown()
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: sleepy-box", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain(HIBERNATED_NOTE)
				expect(view).toMatch(/> Resume and load sessions/)
				expect(view.indexOf(WAKE_ROW)).toBeLessThan(view.indexOf(NEW_SESSION_ROW))
				expect(view).not.toContain(RESUME_ROW)
				expect(view).toContain("enter: resume")
				expect(wakeCalls(fake)).toEqual([])
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-sleepy/"))).toBe(false)
				expect(ssh?.read().log).toHaveLength(sshCalls ?? -1)
				trace.step("→ on a hibernated workspace shows the note and the wake row, and wakes nothing")

				terminal.submit("")
				await waitForText(terminal, WAKING_NOTE, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toContain("Remote workspace: sleepy-box")
				expect(viewText(terminal)).not.toContain(HIBERNATED_NOTE)
				trace.step("Enter on the wake row stays in the panel and says that the workspace resumes")

				fake.releaseStartup()
				await waitForText(terminal, "Plan the landing page", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const loaded = viewText(terminal)
				expect(loaded).toMatch(/> Why does checkout fail\?\s+~\s+Running/)
				expect(loaded).toMatch(/Plan the landing page\s+storefront\s+Saved/)
				expect(loaded).toContain(NEW_SESSION_ROW)
				expect(loaded).not.toContain(WAKE_ROW)
				expect(loaded).not.toContain(WAKING_NOTE)
				expect(wakeCalls(fake).length).toBeGreaterThan(0)
				trace.step("after the wake the sessions and saved chats load into the same list")

				terminal.keyLeft()
				await waitForText(terminal, /> sleepy-box ›\s+1\s+Active/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("← shows the woken workspace as Active with its session count")

				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(LIST_HINT), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				trace.step("Esc closes the browser")
			},
		)
	} finally {
		await fake.close()
	}
})
