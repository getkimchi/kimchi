import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSsh, type FakeSshState, installFakeSsh } from "./support/fake-ssh.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const LOCAL_WARNING =
	"Local packages are not available in a remote workspace and were not copied: /tmp/alpha, /Users/me/beta."
const TMUX_NOTICE = "Local packages were not copied. Leave to see which."
const CTRL_BACKSLASH = "\x1c"
const CAPTURE_ROOT = process.env.KIMCHI_QA_CAPTURE_DIR ?? "/tmp/kimchi-qa-local-packages"
const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111"
const MIXED_PACKAGES = [
	"/tmp/alpha",
	"npm:left-pad",
	{ source: "/Users/me/beta", other: "not-transferred" },
	{ source: "git:https://example.test/org/repo.git", other: "kept" },
	"npm:@kimchi-dev/kimchictl@1.2.3",
]

interface TransferProbe {
	ssh: FakeSsh
	captureDir: string
	logPath: string
	localSettingsPath: string
	originalSettings: Buffer
	prepareSettings(): void
	configCalls(): string[][]
	transferredSettings(): Record<string, unknown>
}

// Record the real child-process argv and the bytes the filtered transfer would send.
const RSYNC_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.KIMCHI_QA_RSYNC_LOG, JSON.stringify(args) + "\n")
const source = args[args.length - 2]
const filesFromIndex = args.indexOf("--files-from")
if (filesFromIndex >= 0 && String(args[args.length - 1]).includes(".config/kimchi/harness")) {
	fs.copyFileSync(args[filesFromIndex + 1], path.join(process.env.KIMCHI_QA_CAPTURE, "files-from.txt"))
}
try {
	if (String(args[args.length - 1]).includes(".config/kimchi/harness")) {
		let settings
		if (source.endsWith("settings.json")) settings = source
		else if (filesFromIndex >= 0 && fs.readFileSync(args[filesFromIndex + 1], "utf8").split(/\r?\n/).includes("settings.json")) {
			settings = path.join(source, "settings.json")
		}
		if (settings) fs.copyFileSync(settings, path.join(process.env.KIMCHI_QA_CAPTURE, "settings.json"))
	}
} catch (error) {
	process.stderr.write(String(error))
	process.exit(23)
}
process.stdout.write("Number of regular files transferred: 1\nTotal transferred file size: 1 bytes\n")
`

function installFakeRsync(homeDir: string): { captureDir: string; logPath: string } {
	const binDir = join(homeDir, "bin")
	const captureDir = join(homeDir, "remote-harness")
	mkdirSync(binDir, { recursive: true })
	mkdirSync(captureDir, { recursive: true })
	const logPath = join(homeDir, "rsync-log.jsonl")
	writeFileSync(logPath, "")
	const scriptPath = join(binDir, "rsync")
	writeFileSync(scriptPath, RSYNC_SCRIPT)
	chmodSync(scriptPath, 0o755)
	return { captureDir, logPath }
}

function capture(name: string, text: string): void {
	mkdirSync(CAPTURE_ROOT, { recursive: true })
	writeFileSync(join(CAPTURE_ROOT, `${name}.txt`), text)
}

async function withWorkspace(
	terminal: Parameters<typeof runKimchiSession>[0],
	artifactName: string,
	packages: unknown[],
	state: FakeSshState,
	body: (probe: TransferProbe, workDir: string) => Promise<void>,
): Promise<void> {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: WORKSPACE_ID, description: "QA Fix 1", status: "ACTIVE" }],
	})
	let probe: TransferProbe | undefined
	try {
		await runKimchiSession(
			terminal,
			{
				artifactName,
				responses: [],
				seedHome: (homeDir, workDir) => {
					const settingsPath = harnessSettingsPath(homeDir)
					writeFileSync(join(workDir, "payload.txt"), "qa payload\n")
					const configPath = join(homeDir, ".config", "kimchi", "config.json")
					const config = JSON.parse(readFileSync(configPath, "utf8")) as {
						onboarding?: Record<string, unknown>
					}
					config.onboarding = { ...config.onboarding, teleportHelpSeenAt: "2026-01-01T00:00:00.000Z" }
					writeFileSync(configPath, JSON.stringify(config, null, "\t"))
					const ssh = installFakeSsh(homeDir, state)
					const { captureDir, logPath } = installFakeRsync(homeDir)
					probe = {
						ssh,
						captureDir,
						logPath,
						localSettingsPath: settingsPath,
						originalSettings: readFileSync(settingsPath),
						prepareSettings: () => {
							const current = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
							writeFileSync(
								settingsPath,
								`${JSON.stringify(
									{
										...current,
										packages,
										extensions: ["/keep/this/local/extension"],
										qaUnrelatedSetting: { keep: true },
									},
									null,
									2,
								)}\n`,
							)
							if (probe) probe.originalSettings = readFileSync(settingsPath)
						},
						configCalls: () =>
							readFileSync(logPath, "utf8")
								.split("\n")
								.filter(Boolean)
								.map((line) => JSON.parse(line) as string[])
								.filter((args) => args.at(-1)?.includes(".config/kimchi/harness")),
						transferredSettings: () =>
							JSON.parse(readFileSync(join(captureDir, "settings.json"), "utf8")) as Record<string, unknown>,
					}
					return {
						env: {
							// The factory itself runs in a sandbox; this fixture represents the user's laptop.
							KIMCHI_SANDBOX: "",
							KIMCHI_REMOTE_ENDPOINT: fake.baseUrl,
							...ssh.env,
							KIMCHI_QA_CAPTURE: captureDir,
							KIMCHI_QA_RSYNC_LOG: logPath,
						},
					}
				},
			},
			async (fixture) => {
				if (!probe) throw new Error("transfer probe was not installed")
				await body(probe, fixture.workDir)
			},
		)
	} finally {
		await fake.close()
	}
}

async function openNewSession(terminal: Parameters<typeof runKimchiSession>[0], probe: TransferProbe): Promise<void> {
	terminal.submit("/remote-workspaces")
	await waitForText(terminal, "→: sessions", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
	// Write after startup and command dispatch, so local package installation and
	// the settings watcher's reload cannot race this test's command entry.
	probe.prepareSettings()
	terminal.keyRight()
	await waitForText(terminal, "(no sessions in this workspace)", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	terminal.keyPress("n")
	await waitForText(terminal, "FAKE REMOTE KIMCHI", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
}

function expectLocalWarning(text: string): void {
	expect(text.split(`Warning: ${LOCAL_WARNING}`).length - 1).toBe(1)
}

test("mixed packages transfer only remote entries and warn locally and inside a new tmux session", async ({
	terminal,
}) => {
	await withWorkspace(terminal, "qa-local-packages-new-tmux", MIXED_PACKAGES, { tmux: "tmux 3.4" }, async (probe) => {
		await openNewSession(terminal, probe)
		await waitForText(terminal, `FAKE NOTICE ${TMUX_NOTICE}`, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		capture("new-tmux-remote", viewText(terminal))
		expect(probe.transferredSettings().packages).toEqual([
			"npm:left-pad",
			{ source: "git:https://example.test/org/repo.git", other: "kept" },
		])
		expect(probe.transferredSettings().extensions).toEqual(["/keep/this/local/extension"])
		expect(probe.transferredSettings().qaUnrelatedSetting).toEqual({ keep: true })
		expect(probe.configCalls()).toHaveLength(2)
		expect(readFileSync(join(probe.captureDir, "files-from.txt"), "utf8")).not.toContain("settings.json")
		expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)

		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, /Left [a-z0-9-]+ in QA Fix 1\. It keeps running\./, {
			timeoutMs: INPUT_TIMEOUT_MS,
		})
		const local = fullText(terminal)
		capture("new-tmux-local-after-leave", local)
		expectLocalWarning(local)
	})
})

test("a saved chat over plain SSH prints the full aggregate warning in the remote session", async ({ terminal }) => {
	const id = "01a263ff-b912-72d9-a558-a5bdb1047e9a"
	await withWorkspace(
		terminal,
		"qa-local-packages-saved-plain",
		MIXED_PACKAGES,
		{ tmux: null, chats: [{ id, title: "Plan the landing page", cwd: "/home/sandbox/shop" }] },
		async (probe) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, "→: sessions", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, /> Plan the landing page\s+shop/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			probe.prepareSettings()
			terminal.submit("")
			await waitForText(terminal, `FAKE NOTICE ${LOCAL_WARNING}`, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			capture("saved-chat-plain-remote", viewText(terminal))
			expect(viewText(terminal)).toContain("FAKE REMOTE KIMCHI plain")
		},
	)
})

test("clean packages keep the original single transfer and emit no filtering warning", async ({ terminal }) => {
	const packages = ["npm:left-pad", { source: "git:https://example.test/org/repo.git" }]
	await withWorkspace(terminal, "qa-local-packages-clean", packages, { tmux: "tmux 3.4" }, async (probe) => {
		await openNewSession(terminal, probe)
		capture("clean-new-tmux-remote", viewText(terminal))
		expect(viewText(terminal)).not.toContain("FAKE NOTICE Local packages")
		expect(probe.configCalls()).toHaveLength(1)
		expect(probe.transferredSettings().packages).toEqual(packages)
		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, /It keeps running\./, { timeoutMs: INPUT_TIMEOUT_MS })
		expect(fullText(terminal)).not.toContain("Local packages are not available")
	})
})

test("kimchictl alone is removed without a local or in-session warning", async ({ terminal }) => {
	await withWorkspace(
		terminal,
		"qa-local-packages-kimchictl-only",
		["npm:@kimchi-dev/kimchictl"],
		{ tmux: "tmux 3.4" },
		async (probe) => {
			await openNewSession(terminal, probe)
			capture("kimchictl-only-new-tmux-remote", viewText(terminal))
			expect(viewText(terminal)).not.toContain("FAKE NOTICE Local packages")
			expect(probe.configCalls()).toHaveLength(2)
			expect(probe.transferredSettings().packages).toEqual([])
			terminal.write(CTRL_BACKSLASH)
			await waitForText(terminal, /It keeps running\./, { timeoutMs: INPUT_TIMEOUT_MS })
			expect(fullText(terminal)).not.toContain("kimchictl")
		},
	)
})

test("/sync up shows the aggregate warning once after transferring filtered settings", async ({ terminal }) => {
	await withWorkspace(
		terminal,
		"qa-local-packages-sync-up",
		MIXED_PACKAGES,
		{ tmux: "tmux 3.4" },
		async (probe, workDir) => {
			terminal.submit(
				`/sync up --workspace ${WORKSPACE_ID} --source ${join(workDir, "payload.txt")} --target /home/sandbox/payload.txt`,
			)
			await new Promise((resolve) => setTimeout(resolve, 100))
			probe.prepareSettings()
			await waitForText(terminal, "Sync complete: 1 file(s)", { timeoutMs: STARTUP_TIMEOUT_MS })
			await waitForText(terminal, "Warning: Local packages are not available", { timeoutMs: INPUT_TIMEOUT_MS })
			capture("sync-up-local", fullText(terminal))
			expectLocalWarning(fullText(terminal))
			expect(probe.transferredSettings().packages).toEqual([
				"npm:left-pad",
				{ source: "git:https://example.test/org/repo.git", other: "kept" },
			])
		},
	)
})

// Known product gap: /teleport is intentionally unregistered; making this flow reachable
// requires a separate product decision to restore the command removed in PR #1940.
test.fail("/teleport shows the aggregate warning once during real command provisioning", async ({ terminal }) => {
	await withWorkspace(terminal, "qa-local-packages-teleport", MIXED_PACKAGES, { tmux: "tmux 3.4" }, async (probe) => {
		const command = `/teleport qa-session --workspace ${WORKSPACE_ID} --skip-session --no-compact-hint`
		terminal.write(command)
		await waitForText(terminal, command, { timeoutMs: INPUT_TIMEOUT_MS, full: false })
		terminal.submit("")
		await new Promise((resolve) => setTimeout(resolve, 100))
		probe.prepareSettings()
		await waitForText(terminal, "Warning: Local packages are not available", { timeoutMs: STARTUP_TIMEOUT_MS })
		capture("teleport-local", fullText(terminal))
		expectLocalWarning(fullText(terminal))
		expect(probe.configCalls()).toHaveLength(2)
		expect(probe.transferredSettings().packages).toEqual([
			"npm:left-pad",
			{ source: "git:https://example.test/org/repo.git", other: "kept" },
		])
	})
})
