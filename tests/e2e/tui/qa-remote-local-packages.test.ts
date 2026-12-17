import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import { fullText, INPUT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, viewText, waitForText } from "./support/assertions.js"
import { startFakeRemoteWorkspace } from "./support/fake-remote-workspace.js"
import { type FakeSshState, installFakeSsh } from "./support/fake-ssh.js"
import { harnessSettingsPath, runKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"

test.use(TUI_TEST_CONFIG)

const CAPTURE_ROOT = process.env.KIMCHI_QA_ACCEPTANCE_CAPTURE_DIR ?? "/tmp/kimchi-qa-acceptance-local-packages"
const WORKSPACE_ID = "22222222-2222-4222-8222-222222222222"
const CTRL_BACKSLASH = "\x1c"
const LOCAL_WARNING =
	"Local packages are not available in a remote workspace and were not copied: /tmp/qa-local-string, relative-object-package."
const TMUX_NOTICE = "Local packages were not copied. Leave to see which."

const RSYNC_SCRIPT = String.raw`#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.KIMCHI_QA_RSYNC_LOG, JSON.stringify(args) + "\n")
const source = args[args.length - 2]
const filesFromIndex = args.indexOf("--files-from")
if (String(args[args.length - 1]).includes(".config/kimchi/harness")) {
	let settings
	if (source.endsWith("settings.json")) settings = source
	else if (filesFromIndex >= 0 && fs.readFileSync(args[filesFromIndex + 1], "utf8").split(/\r?\n/).includes("settings.json")) {
		settings = path.join(source, "settings.json")
	}
	if (settings) fs.copyFileSync(settings, path.join(process.env.KIMCHI_QA_CAPTURE, "settings.json"))
}
process.stdout.write("Number of regular files transferred: 1\nTotal transferred file size: 1 bytes\n")
`

interface Probe {
	localSettingsPath: string
	originalSettings: Buffer
	captureDir: string
	prepareSettings(packages: unknown[], crlf?: boolean): void
	configCalls(): string[][]
	transferredSettings(): Record<string, unknown>
}

function capture(name: string, text: string): void {
	mkdirSync(CAPTURE_ROOT, { recursive: true })
	writeFileSync(join(CAPTURE_ROOT, `${name}.txt`), text)
}

function record(name: string, value: unknown): void {
	mkdirSync(CAPTURE_ROOT, { recursive: true })
	writeFileSync(join(CAPTURE_ROOT, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`)
}

function stagingDirs(): string[] {
	return readdirSync(tmpdir()).filter((name) => name.startsWith("kimchi-harness-config-"))
}

async function withWorkspace(
	terminal: Parameters<typeof runKimchiSession>[0],
	artifactName: string,
	state: FakeSshState,
	body: (probe: Probe, workDir: string) => Promise<void>,
): Promise<void> {
	const fake = await startFakeRemoteWorkspace({
		workspaces: [{ id: WORKSPACE_ID, description: "QA Filters", status: "ACTIVE" }],
	})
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
					const config = JSON.parse(readFileSync(configPath, "utf8")) as { onboarding?: Record<string, unknown> }
					config.onboarding = { ...config.onboarding, teleportHelpSeenAt: "2026-01-01T00:00:00.000Z" }
					writeFileSync(configPath, JSON.stringify(config, null, "\t"))
					const ssh = installFakeSsh(homeDir, state)
					const binDir = join(homeDir, "bin")
					const captureDir = join(homeDir, "remote-harness")
					mkdirSync(captureDir, { recursive: true })
					const logPath = join(homeDir, "rsync-log.jsonl")
					writeFileSync(logPath, "")
					const rsyncPath = join(binDir, "rsync")
					writeFileSync(rsyncPath, RSYNC_SCRIPT)
					chmodSync(rsyncPath, 0o755)
					const probe: Probe = {
						localSettingsPath: settingsPath,
						originalSettings: readFileSync(settingsPath),
						captureDir,
						prepareSettings(packages, crlf = false) {
							const current = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
							const json = JSON.stringify(
								{
									...current,
									packages,
									extensions: ["/keep/this/local/extension"],
									qaUnrelatedSetting: { keep: true, nested: [1, "two"] },
								},
								null,
								2,
							)
							writeFileSync(settingsPath, crlf ? `${json.replace(/\n/g, "\r\n")}\r\n` : `${json}\n`)
							probe.originalSettings = readFileSync(settingsPath)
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
						data: probe,
						env: {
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
				await body(fixture.seedResult as Probe, fixture.workDir)
			},
		)
	} finally {
		await fake.close()
	}
}

async function openNewSession(
	terminal: Parameters<typeof runKimchiSession>[0],
	probe: Probe,
	packages: unknown[],
	crlf = false,
) {
	terminal.submit("/remote-workspaces")
	await waitForText(terminal, "→: sessions", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
	terminal.keyRight()
	await waitForText(terminal, "(no sessions in this workspace)", { timeoutMs: INPUT_TIMEOUT_MS, full: false })
	probe.prepareSettings(packages, crlf)
	terminal.keyPress("n")
	await waitForText(terminal, "FAKE REMOTE KIMCHI", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
}

test("new plain-SSH session filters object and string paths, preserves CRLF bytes, and cleans staging", async ({
	terminal,
}) => {
	await withWorkspace(terminal, "qa-acceptance-new-plain", { tmux: null }, async (probe) => {
		const beforeStaging = stagingDirs()
		await openNewSession(
			terminal,
			probe,
			[
				"/tmp/qa-local-string",
				{ source: "relative-object-package", enabled: false },
				"npm:@kimchi-dev/kimchictl",
				{ source: "npm:@kimchi-dev/kimchictl@4.5.6", enabled: true },
				"npm:remote-package",
				{ source: "https://example.test/package.tgz", enabled: true },
			],
			true,
		)
		await waitForText(terminal, "FAKE NOTICE Local packages are not available", {
			timeoutMs: INPUT_TIMEOUT_MS,
			full: false,
		})
		capture("new-plain-remote", viewText(terminal))
		expect(viewText(terminal).replaceAll("\n", "")).toContain(`FAKE NOTICE ${LOCAL_WARNING}`)
		expect(probe.transferredSettings().packages).toEqual([
			"npm:remote-package",
			{ source: "https://example.test/package.tgz", enabled: true },
		])
		expect(probe.transferredSettings().extensions).toEqual(["/keep/this/local/extension"])
		expect(probe.transferredSettings().qaUnrelatedSetting).toEqual({ keep: true, nested: [1, "two"] })
		expect(probe.configCalls()).toHaveLength(2)
		expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)

		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, /Session [a-z0-9-]+ in QA Filters ended\./, { timeoutMs: INPUT_TIMEOUT_MS })
		const local = fullText(terminal)
		capture("new-plain-local-after-leave", local)
		expect(local.replaceAll("\n", "").split(`Warning: ${LOCAL_WARNING}`).length - 1).toBe(1)
		expect(stagingDirs().filter((name) => !beforeStaging.includes(name))).toEqual([])
		record("new-plain-observed", {
			packages: probe.transferredSettings().packages,
			configCallCount: probe.configCalls().length,
			localBytesUnchanged: readFileSync(probe.localSettingsPath).equals(probe.originalSettings),
			newStagingDirs: stagingDirs().filter((name) => !beforeStaging.includes(name)),
		})
	})
})

test("two clean syncs each keep the original single config transfer and never warn", async ({ terminal }) => {
	await withWorkspace(terminal, "qa-acceptance-clean-sync-twice", { tmux: "tmux 3.4" }, async (probe, workDir) => {
		const packages = ["npm:remote-package", { source: "git:https://example.test/org/repo.git", enabled: true }]
		probe.prepareSettings(packages)
		const command = `/sync up --workspace ${WORKSPACE_ID} --source ${join(workDir, "payload.txt")} --target /home/sandbox/payload.txt`
		terminal.submit(command)
		await waitForText(terminal, "Sync complete: 1 file(s)", { timeoutMs: STARTUP_TIMEOUT_MS })
		terminal.submit(command)
		await waitForText(terminal, () => probe.configCalls().length >= 2, { timeoutMs: STARTUP_TIMEOUT_MS })
		await new Promise((resolve) => setTimeout(resolve, 300))
		capture("clean-sync-twice", fullText(terminal))
		expect(fullText(terminal)).not.toContain("Local packages are not available")
		expect(probe.configCalls()).toHaveLength(2)
		for (const args of probe.configCalls()) {
			const filesFromIndex = args.indexOf("--files-from")
			expect(filesFromIndex).toBeGreaterThanOrEqual(0)
			expect(args[args.length - 2]?.endsWith("/.config/kimchi/harness/")).toBe(true)
		}
		expect(probe.transferredSettings().packages).toEqual(packages)
		expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)
		record("clean-sync-twice-observed", {
			configCallCount: probe.configCalls().length,
			packages: probe.transferredSettings().packages,
			localBytesUnchanged: readFileSync(probe.localSettingsPath).equals(probe.originalSettings),
		})
	})
})

test("mixed /sync up warns once and transfers only remote package entries", async ({ terminal }) => {
	await withWorkspace(terminal, "qa-acceptance-mixed-sync", { tmux: "tmux 3.4" }, async (probe, workDir) => {
		probe.prepareSettings(["/tmp/sync-local", "npm:@kimchi-dev/kimchictl@2.0.0", "npm:remote-package"])
		terminal.submit(
			`/sync up --workspace ${WORKSPACE_ID} --source ${join(workDir, "payload.txt")} --target /home/sandbox/payload.txt`,
		)
		await waitForText(terminal, "Warning: Local packages are not available", { timeoutMs: STARTUP_TIMEOUT_MS })
		capture("mixed-sync", fullText(terminal))
		const warning = "Local packages are not available in a remote workspace and were not copied: /tmp/sync-local."
		expect(fullText(terminal).replaceAll("\n", "").split(`Warning: ${warning}`).length - 1).toBe(1)
		expect(fullText(terminal)).not.toContain("kimchictl")
		expect(probe.transferredSettings().packages).toEqual(["npm:remote-package"])
		expect(probe.configCalls()).toHaveLength(2)
		expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)
		record("mixed-sync-observed", {
			configCallCount: probe.configCalls().length,
			packages: probe.transferredSettings().packages,
			localBytesUnchanged: readFileSync(probe.localSettingsPath).equals(probe.originalSettings),
		})
	})
})

test("saved chat over tmux shows the short remote notice and one full local warning", async ({ terminal }) => {
	const id = "12a263ff-b912-72d9-a558-a5bdb1047e9a"
	await withWorkspace(
		terminal,
		"qa-acceptance-saved-tmux",
		{ tmux: "tmux 3.4", chats: [{ id, title: "QA saved package chat", cwd: "/home/sandbox/shop" }] },
		async (probe) => {
			terminal.submit("/remote-workspaces")
			await waitForText(terminal, "→: sessions", { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			terminal.keyRight()
			await waitForText(terminal, /> QA saved package chat\s+shop/, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			probe.prepareSettings(["/tmp/saved-local", "npm:remote-package"])
			terminal.submit("")
			await waitForText(terminal, `FAKE NOTICE ${TMUX_NOTICE}`, { timeoutMs: STARTUP_TIMEOUT_MS, full: false })
			capture("saved-tmux-remote", viewText(terminal))
			expect(probe.transferredSettings().packages).toEqual(["npm:remote-package"])
			expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)
			terminal.write(CTRL_BACKSLASH)
			await waitForText(terminal, /It keeps running\./, { timeoutMs: INPUT_TIMEOUT_MS })
			capture("saved-tmux-local-after-leave", fullText(terminal))
			const warning = "Local packages are not available in a remote workspace and were not copied: /tmp/saved-local."
			expect(fullText(terminal).replaceAll("\n", "").split(`Warning: ${warning}`).length - 1).toBe(1)
			record("saved-tmux-observed", {
				configCallCount: probe.configCalls().length,
				packages: probe.transferredSettings().packages,
				localBytesUnchanged: readFileSync(probe.localSettingsPath).equals(probe.originalSettings),
			})
		},
	)
})

test("versioned object-form and unversioned kimchictl are silently removed in a new tmux session", async ({
	terminal,
}) => {
	await withWorkspace(terminal, "qa-acceptance-kimchictl-only", { tmux: "tmux 3.4" }, async (probe) => {
		await openNewSession(terminal, probe, [
			{ source: "npm:@kimchi-dev/kimchictl@7.8.9", enabled: true },
			"npm:@kimchi-dev/kimchictl",
		])
		capture("kimchictl-only-remote", viewText(terminal))
		expect(viewText(terminal)).not.toContain("FAKE NOTICE Local packages")
		expect(probe.transferredSettings().packages).toEqual([])
		expect(probe.configCalls()).toHaveLength(2)
		terminal.write(CTRL_BACKSLASH)
		await waitForText(terminal, /It keeps running\./, { timeoutMs: INPUT_TIMEOUT_MS })
		capture("kimchictl-only-local-after-leave", fullText(terminal))
		expect(fullText(terminal)).not.toContain("Warning: Local packages")
		expect(fullText(terminal)).not.toContain("kimchictl")
		expect(readFileSync(probe.localSettingsPath).equals(probe.originalSettings)).toBe(true)
		record("kimchictl-only-observed", {
			configCallCount: probe.configCalls().length,
			packages: probe.transferredSettings().packages,
			localBytesUnchanged: readFileSync(probe.localSettingsPath).equals(probe.originalSettings),
		})
	})
})
