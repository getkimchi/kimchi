import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeRemoteWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, installFakeSsh } from "./support/fake-ssh.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"
const RESUME_ROW = "+ Resume a saved chat"

function wakeCalls(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT" || c.path.endsWith(":resume"))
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
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-browse-search",
				responses: [],
				// The fake ssh answers every workspace the same, so each awake one lists these.
				seedHome: (homeDir) => ({
					env: {
						KIMCHI_REMOTE_ENDPOINT: fake.baseUrl,
						...installFakeSsh(homeDir, {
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
							// Long enough to see the loading state.
							chatsDelayMs: 2_000,
						}).env,
					},
				}),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const list = viewText(terminal)
				expect(list).toContain("Remote workspaces")
				expect(list).toContain("+ Create new workspace")
				expect(list).toContain("storefront-redesign")
				expect(list).toMatch(/payments-api ›\s+2\s+Active/)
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
				await waitForText(terminal, (text) => text.includes("/ search") && text.includes("storefront-redesign"), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				trace.step("Esc clears the search and shows every workspace again")

				terminal.keyDown()
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: payments-api", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const sessions = viewText(terminal)
				expect(sessions).toMatch(/fix-flaky-checkout\s+~\s+Active/)
				expect(sessions).toMatch(/bundle-size\s+~\s+Disconnected/)
				expect(sessions).toContain("Loading saved chats…")
				expect(sessions).toContain("←: workspaces")
				expect(sessions).toContain("d: stop")
				expect(sessions).not.toContain(RESUME_ROW)
				trace.step("→ shows both running sessions at once, and says that the saved chats load")

				await waitForText(terminal, "Plan the landing page", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				const chats = viewText(terminal)
				expect(chats).toMatch(/> Why does checkout fail\?\s+~\s+Active/)
				expect(chats).not.toContain("fix-flaky-checkout")
				expect(chats.match(/Why does checkout fail/g)).toHaveLength(1)
				expect(chats).toMatch(/bundle-size\s+~\s+Disconnected/)
				expect(chats).toMatch(/Plan the landing page\s+storefront/)
				expect(chats).not.toContain("Loading saved chats…")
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

test("a hibernated workspace offers only its saved chats and wakes nothing", async ({ terminal }) => {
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
				artifactName: "remote-workspace-browse-hibernated",
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, { tmux: "tmux 3.4" })
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toMatch(/sleepy-box\s+\?\s+Hibernated/)

				const sshCalls = ssh?.read().log.length
				terminal.keyDown()
				terminal.keyRight()
				await waitForText(terminal, "Remote workspace: sleepy-box", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain(RESUME_ROW)
				expect(view).toContain("Hibernated: no running sessions. Saved chats are kept.")
				expect(view).toMatch(/> \+ Resume a saved chat/)
				expect(wakeCalls(fake)).toEqual([])
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-sleepy/"))).toBe(false)
				trace.step("→ on a hibernated workspace shows only the resume row, says why, and wakes nothing")

				terminal.keyLeft()
				await waitForText(terminal, LIST_HINT, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toMatch(/> sleepy-box/)
				trace.step("← goes back with the hibernated workspace selected")

				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(LIST_HINT), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(wakeCalls(fake)).toEqual([])
				expect(ssh?.read().log).toHaveLength(sshCalls ?? -1)
				trace.step("Esc closes the browser; no :resume and no PUT was recorded")
			},
		)
	} finally {
		await fake.close()
	}
})
