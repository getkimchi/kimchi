import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { type FakeWorkspace, startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, type FakeSshState, installFakeSsh } from "./support/fake-ssh.js"
import { PROMPT_READY, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const RAW_SCREEN = "FAKE REMOTE SHELL"
const LIST_HINT = "→: sessions"

interface RawShellScenario {
	artifactName: string
	workspace: FakeWorkspace
	sshState?: FakeSshState
	/** Make the fake interactive shell return this code for `fail`, while exit/Ctrl-D still succeed. */
	failureCode?: number
}

async function withRawShellWorkspace(
	terminal: Parameters<typeof runKimchiSession>[0],
	scenario: RawShellScenario,
	body: (ssh: FakeSsh, trace: { step(name: string): void }) => Promise<void>,
): Promise<void> {
	const fake = await startFakeRemoteWorkspace({ workspaces: [scenario.workspace] })
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName: scenario.artifactName,
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, scenario.sshState ?? { tmux: "tmux 3.4" })
					if (scenario.failureCode !== undefined) {
						const path = join(homeDir, "bin", "ssh")
						const original = readFileSync(path, "utf-8")
						const marker =
							'\t\tif (chunk.includes(0x04) || input.endsWith("exit\\r") || input.endsWith("exit\\n")) done(0)'
						if (!original.includes(marker)) throw new Error("fake raw-shell exit marker not found")
						writeFileSync(
							path,
							original.replace(
								marker,
								`\t\tif (input.endsWith("fail\\r") || input.endsWith("fail\\n")) done(${scenario.failureCode})\n${marker}`,
							),
						)
					}
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, KIMCHI_SANDBOX: "", ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				if (!ssh) throw new Error("fake ssh was not installed")
				await body(ssh, trace)
			},
		)
	} finally {
		await fake.close()
	}
}

test("named raw shells close after Ctrl-D from /terminal and exit from the workspace panel", async ({ terminal }) => {
	const id = "22222222-2222-4222-8222-222222222222"
	const closing = "Left QA Named Shell."
	await withRawShellWorkspace(
		terminal,
		{
			artifactName: "remote-workspace-raw-shell-qa-named",
			workspace: { id, description: "QA Named Shell", status: "ACTIVE" },
		},
		async (_ssh, trace) => {
			terminal.submit(`/terminal ${id}`)
			await waitForText(terminal, RAW_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			expect(viewText(terminal)).not.toContain(closing)
			trace.step("named /terminal hands over without a closing line")

			terminal.write("\x04")
			await waitForText(terminal, closing, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			const afterCtrlD = viewText(terminal)
			expect(afterCtrlD).toContain(PROMPT_READY)
			expect(afterCtrlD).not.toContain(RAW_SCREEN)
			expect(afterCtrlD.split(closing)).toHaveLength(2)
			expect(afterCtrlD).not.toContain("Left 22222222.")
			trace.step("Ctrl-D returns /terminal to local Kimchi with one named closing line")

			terminal.submit("/remote-workspaces")
			await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.submit("")
			await waitForText(terminal, RAW_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			expect(viewText(terminal)).not.toContain(closing)
			trace.step("Enter opens the panel's raw shell without a closing line")

			terminal.write("exit\r")
			await waitForText(terminal, closing, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			const afterExit = viewText(terminal)
			expect(afterExit).toContain(PROMPT_READY)
			expect(afterExit).not.toContain(RAW_SCREEN)
			expect(afterExit.split(closing)).toHaveLength(2)
			trace.step("exit returns the panel shell to local Kimchi with one named closing line")
		},
	)
})

test("an explicitly named UUID absent from the active listing uses its eight-character ID", async ({ terminal }) => {
	const id = "abcde123-4444-4444-8444-555555555555"
	const closing = "Left abcde123."
	await withRawShellWorkspace(
		terminal,
		{
			artifactName: "remote-workspace-raw-shell-qa-fallback",
			// Simulate a stale/paginated listing while the direct auth GET still resolves the workspace.
			workspace: { id, description: "Hidden Unlisted Name", status: "ACTIVE", omitFromList: true },
		},
		async (_ssh, trace) => {
			terminal.submit(`/terminal ${id}`)
			await waitForText(terminal, RAW_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			trace.step("the unlisted UUID opens its raw shell")

			terminal.write("exit\r")
			await waitForText(terminal, closing, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			const view = viewText(terminal)
			expect(view).toContain(PROMPT_READY)
			expect(view.split(closing)).toHaveLength(2)
			expect(view).not.toContain("Left Hidden Unlisted Name.")
			trace.step("normal exit closes with the same short ID")
		},
	)
})

test("a failed raw ssh exit keeps its warning and never reports a successful departure", async ({ terminal }) => {
	const id = "33333333-3333-4333-8333-333333333333"
	await withRawShellWorkspace(
		terminal,
		{
			artifactName: "remote-workspace-raw-shell-qa-failure",
			workspace: { id, description: "QA Failed Shell", status: "ACTIVE" },
			failureCode: 47,
		},
		async (_ssh, trace) => {
			terminal.submit(`/terminal ${id}`)
			await waitForText(terminal, RAW_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			expect(viewText(terminal)).not.toContain("Left QA Failed Shell.")
			trace.step("failed-shell fixture owns the terminal")

			terminal.write("fail\r")
			await waitForText(terminal, "ssh exited with code 47.", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			const view = viewText(terminal)
			expect(view).toContain(PROMPT_READY)
			expect(view).not.toContain(RAW_SCREEN)
			expect(view).not.toContain("Left QA Failed Shell.")
			trace.step("ssh status 47 restores local Kimchi with only the failure warning")
		},
	)
})

test("detaching an attached tmux session keeps its distinct running-session notice", async ({ terminal }) => {
	const id = "44444444-4444-4444-8444-444444444444"
	await withRawShellWorkspace(
		terminal,
		{
			artifactName: "remote-workspace-raw-shell-qa-attached",
			workspace: { id, description: "QA Attached Shell", status: "ACTIVE" },
		},
		async (_ssh, trace) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, "(no sessions in this workspace)", {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			terminal.keyPress("n")
			await waitForText(terminal, "FAKE REMOTE KIMCHI", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			trace.step("a new attached tmux session owns the terminal")

			terminal.write("\x1c")
			await waitForText(terminal, /It keeps running\. Open \/remote-workspaces to return\./, {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			const view = viewText(terminal)
			expect(view).toMatch(/Left \S+ in QA Attached Shell\. It keeps running\. Open \/remote-workspaces to return\./)
			expect(view).not.toContain("Left QA Attached Shell.")
			expect(view).toContain(PROMPT_READY)
			trace.step("Ctrl-backslash detaches with the attached-session notice, not the raw-shell line")
		},
	)
})
