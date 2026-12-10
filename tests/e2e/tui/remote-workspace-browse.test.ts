import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeRemoteWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"

function wakeCalls(fake: FakeRemoteWorkspace) {
	return fake.calls.filter((c) => c.method === "PUT" || c.path.endsWith(":resume"))
}

test("search and drill into a workspace's sessions", async ({ terminal }) => {
	// Newest first: the list sorts by last activity, which is the create time here.
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-store", description: "storefront-redesign", status: "ACTIVE", createTime: "2026-12-03T00:00:00Z" },
			{ id: "ws-pay", description: "payments-api", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-docs", description: "docs-site", status: "ACTIVE", createTime: "2026-12-01T00:00:00Z" },
			{ id: "ws-gone", description: "deleted-prototype", status: "ARCHIVED", createTime: "2026-12-04T00:00:00Z" },
		],
		sessions: {
			"ws-pay": [
				{ name: "fix-flaky-checkout", alive: true, clientConnected: true },
				{ name: "bundle-size", alive: true, clientConnected: false },
			],
		},
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-browse-search",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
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
				expect(sessions).toMatch(/fix-flaky-checkout\s+Active/)
				expect(sessions).toMatch(/bundle-size\s+Disconnected/)
				expect(sessions).toContain("←: workspaces")
				trace.step("→ shows both sessions of the selected workspace")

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

test("a hibernated workspace explains how to wake it", async ({ terminal }) => {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [
			{ id: "ws-awake", description: "awake-box", status: "ACTIVE", createTime: "2026-12-02T00:00:00Z" },
			{ id: "ws-sleepy", description: "sleepy-box", status: "SUSPENDED", createTime: "2026-12-01T00:00:00Z" },
		],
	})
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: "remote-workspace-browse-hibernated",
				responses: [],
				seedHome: () => ({ env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl } }),
			},
			async (_fixture, trace) => {
				terminal.submit("/remote-workspace")
				await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
				expect(viewText(terminal)).toMatch(/sleepy-box\s+\?\s+Hibernated/)

				terminal.keyDown()
				terminal.keyRight()
				await waitForText(terminal, "This workspace is hibernated.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				const view = viewText(terminal)
				expect(view).toContain("Remote workspaces")
				expect(view).not.toContain("Remote workspace: sleepy-box")
				expect(wakeCalls(fake)).toEqual([])
				expect(fake.calls.some((c) => c.path.startsWith("/w/ws-sleepy/"))).toBe(false)
				trace.step("→ on a hibernated workspace explains how to wake it and wakes nothing")

				terminal.keyUp()
				await waitForText(terminal, (text) => !text.includes("This workspace is hibernated."), {
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				})
				trace.step("the next key clears the message")

				terminal.keyEscape()
				await waitForText(terminal, (text) => !text.includes(LIST_HINT), { timeoutMs: INPUT_TIMEOUT_MS, full: false })
				expect(wakeCalls(fake)).toEqual([])
				trace.step("Esc closes the browser; no :resume and no PUT was recorded")
			},
		)
	} finally {
		await fake.close()
	}
})
