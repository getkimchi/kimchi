import { readFileSync, writeFileSync } from "node:fs"
import { expect, test } from "@microsoft/tui-test"
import { INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, type FakeSshState, installFakeSsh } from "./support/fake-ssh.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LIST_HINT = "→: sessions"
const REMOTE_SCREEN = "FAKE REMOTE KIMCHI"
const CTRL_BACKSLASH = "\x1c"

async function withWorkspace(
	terminal: Parameters<typeof runKimchiSession>[0],
	artifactName: string,
	state: FakeSshState,
	body: (ssh: () => FakeSsh, trace: { step(name: string): void }) => Promise<void>,
	/** Seeds the home before kimchi starts; returns extra env. */
	seed?: (homeDir: string) => Record<string, string>,
): Promise<void> {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: "ws-qa", description: "QA Fix 1", status: "ACTIVE" }],
	})
	let ssh: FakeSsh | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName,
				responses: [],
				seedHome: (homeDir) => {
					ssh = installFakeSsh(homeDir, state)
					return { env: { KIMCHI_REMOTE_ENDPOINT: fake.baseUrl, ...seed?.(homeDir), ...ssh.env } }
				},
			},
			async (_fixture, trace) => {
				if (!ssh) throw new Error("fake ssh was not installed")
				const installed = ssh
				await body(() => installed, trace)
			},
		)
	} finally {
		await fake.close()
	}
}

test("d stops a running session after a confirm that starts on Cancel", async ({ terminal }) => {
	await withWorkspace(
		terminal,
		"remote-workspace-ssh-stop",
		{ tmux: "tmux 3.4", sessions: [{ name: "fix-login" }] },
		async (ssh, trace) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, /fix-login\s+~\s+Running/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			terminal.keyPress("d")
			await waitForText(
				terminal,
				"Stop session fix-login in QA Fix 1? kimchi exits. Saved chats stay in the workspace.",
				{
					timeoutMs: INPUT_TIMEOUT_MS,
					full: false,
				},
			)
			expect(viewText(terminal)).toMatch(/→ Cancel/)
			expect(viewText(terminal)).toContain("Stop fix-login")
			trace.step("d asks first, with Cancel selected")

			terminal.keyDown()
			terminal.submit("")
			await waitForText(terminal, /│\s+Stopped fix-login\s+│/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const remote = ssh().read()
			expect(remote.log.some((c) => c.includes("kill-session -t '=fix-login'"))).toBe(true)
			expect(remote.sessions).toEqual([])
			expect(viewText(terminal)).toContain("Remote workspace: QA Fix 1")
			expect(viewText(terminal)).not.toMatch(/fix-login\s+~\s+Running/)
			trace.step("Stop ends the tmux session and the browser stays on the sessions, without it")

			terminal.keyLeft()
			await waitForText(terminal, /QA Fix 1 ›\s+0\s+Active/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			trace.step("← shows the workspace list, which counts none")

			// The browser covers the same notice in the chat; close it to read that one.
			terminal.keyEscape()
			await waitForText(terminal, (text) => !text.includes(LIST_HINT) && text.includes("Stopped fix-login"), {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			trace.step("closing the browser shows the stop notice")
		},
	)
})

test("without tmux the session runs over plain ssh and ends when you leave", async ({ terminal }) => {
	await withWorkspace(terminal, "remote-workspace-ssh-plain", { tmux: null }, async (ssh, trace) => {
		terminal.submit("/remote-workspaces")
		await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		await waitForText(terminal, /QA Fix 1 ›\s+-\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		terminal.keyRight()
		await waitForText(terminal, "(no sessions in this workspace)", {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		trace.step("a workspace without tmux shows '-' and has no chats yet")

		terminal.keyPress("n")
		await waitForText(terminal, REMOTE_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		const log = ssh().read().log
		expect(log.some((c) => c.includes(" new-session "))).toBe(false)
		expect(log.at(-1)).toBe(
			"printf '%s\\n\\n' 'This workspace has no tmux 3.2+, so the session stops when you disconnect. Saved chats stay in the workspace.'; cd '/home/sandbox' && export KIMCHI_PERMISSIONS='yolo' && export KIMCHI_START_MODEL='fake/basic' && exec bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi'",
		)
		await waitForText(terminal, "FAKE NOTICE This workspace has no tmux 3.2+", {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		expect(viewText(terminal)).toContain("Connecting to QA Fix 1…")
		trace.step("n runs kimchi over plain ssh without tmux, and the remote screen says where and why it ends on leave")

		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, "To continue a saved chat, open /remote-workspaces.", {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		const view = viewText(terminal)
		expect(view).toContain("This workspace has no tmux 3.2+, so the session stops when you disconnect.")
		expect(view).toMatch(/Session [a-z0-9-]+ in QA Fix 1 ended\./)
		trace.step("after leaving, the no-tmux warning and the ended notice both show")
	})
})

test("a new session explains which local package was not copied", async ({ terminal }) => {
	let settingsPath = ""
	const seed = (homeDir: string) => {
		settingsPath = harnessSettingsPath(homeDir)
		const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>
		const packages = ["./packages/team-tools", "npm:@scope/remote-package", "npm:@kimchi-dev/kimchictl"]
		writeFileSync(settingsPath, JSON.stringify({ ...settings, packages }, null, "\t"))
		// The local kimchi must not try to install the npm packages at startup.
		return { PI_OFFLINE: "1" }
	}
	const state = { tmux: null, rsync: true }
	await withWorkspace(
		terminal,
		"remote-workspace-ssh-local-package",
		state,
		async (ssh, trace) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, "(no sessions in this workspace)", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			// Read after startup, which writes its own fields to the file.
			const original = readFileSync(settingsPath, "utf-8")
			terminal.keyPress("n")
			await waitForText(terminal, "FAKE NOTICE Local package not copied to this workspace:", {
				timeoutMs: STARTUP_TIMEOUT_MS,
				full: false,
			})
			const remoteView = viewText(terminal)
			expect(remoteView).toContain("./packages/team-tools")
			expect(remoteView).toContain("This workspace has no tmux 3.2+")
			expect(remoteView).not.toContain("remote-package")
			expect(remoteView).not.toContain("kimchictl")
			const copied = JSON.parse(
				readFileSync(`${ssh().remoteRoot}/home/sandbox/.config/kimchi/harness/settings.json`, "utf-8"),
			) as { packages: unknown }
			expect(copied.packages).toEqual(["npm:@scope/remote-package"])
			trace.step("the remote screen names the local package that was not copied, and no npm package")

			terminal.write(CTRL_BACKSLASH)
			await waitForText(terminal, "To continue a saved chat, open /remote-workspaces.", {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			const localView = viewText(terminal)
			expect(localView.split("Local package not copied to this workspace:")).toHaveLength(2)
			expect(localView).toContain("./packages/team-tools")
			expect(localView).toContain("Your local settings.json is unchanged.")
			expect(localView).not.toContain("remote-package")
			expect(localView).not.toContain("kimchictl")
			expect(readFileSync(settingsPath, "utf-8")).toBe(original)
			trace.step("after leaving, one local warning names the package and the local file is unchanged")
		},
		seed,
	)
})

test("Enter on a saved chat opens it in a new tmux session", async ({ terminal }) => {
	const id = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
	const state = { tmux: "tmux 3.4", chats: [{ id, title: "Plan the landing page", cwd: "/home/sandbox/shop" }] }
	await withWorkspace(terminal, "remote-workspace-ssh-open-chat", state, async (ssh, trace) => {
		terminal.submit("/remote-workspaces")
		await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		await waitForText(terminal, /QA Fix 1 ›\s+0\s+Active/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		terminal.keyRight()
		await waitForText(terminal, /> Plan the landing page\s+shop/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		expect(viewText(terminal)).not.toContain("d: stop")
		terminal.submit("")
		await waitForText(terminal, REMOTE_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		const created = ssh()
			.read()
			.log.find((c) => c.includes(" new-session "))
		expect(created).toMatch(/-s 'shop-[a-z0-9]{6}' -c '\/home\/sandbox\/shop'/)
		expect(created).toContain(
			`bash -lc 'printf "Starting kimchi…\\r"; exec kimchi --session "$1"' kimchi '/home/sandbox/.config/kimchi/harness/sessions/--x--/2026_${id}.jsonl'`,
		)
		trace.step("Enter starts kimchi with the chat's file, in the chat's folder")

		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, /Left shop-[a-z0-9]{6} in QA Fix 1\. It keeps running\./, {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		trace.step("leaving says the chat keeps running")
	})
})

test("a failed chat list keeps the running sessions and offers the resume row", async ({ terminal }) => {
	const state = { tmux: "tmux 3.4", sessions: [{ name: "fix-login" }], chatsFail: true }
	await withWorkspace(terminal, "remote-workspace-ssh-chats-fail", state, async (_ssh, trace) => {
		terminal.submit("/remote-workspaces")
		await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
		terminal.keyRight()
		await waitForText(terminal, "Could not list saved chats: no such store.", {
			timeoutMs: STARTUP_TIMEOUT_MS,
			full: false,
		})
		const view = viewText(terminal)
		expect(view).toMatch(/> fix-login\s+~\s+Running/)
		expect(view).toContain("+ Resume a saved chat")
		trace.step("the panel says why, and the running session stays")
	})
})

test("the resume row of a failed chat list starts the remote kimchi's saved-chat picker", async ({ terminal }) => {
	await withWorkspace(
		terminal,
		"remote-workspace-ssh-resume",
		{ tmux: "tmux 3.4", chatsFail: true },
		async (ssh, trace) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, LIST_HINT, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, "Could not list saved chats: no such store.", {
				timeoutMs: STARTUP_TIMEOUT_MS,
				full: false,
			})
			expect(viewText(terminal)).toMatch(/> \+ Start new session/)
			terminal.keyDown()
			await waitForText(terminal, /> \+ Resume a saved chat/, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
			terminal.submit("")
			await waitForText(terminal, REMOTE_SCREEN, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			const created = ssh()
				.read()
				.log.find((c) => c.includes(" new-session "))
			expect(created).toContain("bash -lc 'printf \"Starting kimchi…\\r\"; exec kimchi --resume'")
			expect(created).toMatch(/-s 'resume-[a-z0-9]{6}' -c '\/home\/sandbox'/)
			trace.step("Enter on the resume row starts kimchi --resume in tmux")

			terminal.write(CTRL_BACKSLASH)
			await waitForText(terminal, /Left resume-[a-z0-9]{6} in QA Fix 1\. It keeps running\./, {
				timeoutMs: INPUT_TIMEOUT_MS,
				full: false,
			})
			trace.step("leaving says the resumed chat keeps running")
		},
	)
})
