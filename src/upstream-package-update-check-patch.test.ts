// The package exports map does not expose dist/core/*; load the modules by
// file URL like the other upstream contract tests do.
const packageManagerUrl = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/package-manager.js",
	import.meta.url,
)
const settingsManagerUrl = new URL(
	"../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js",
	import.meta.url,
)
const { DefaultPackageManager } = await import(packageManagerUrl.href)
const { SettingsManager } = await import(settingsManagerUrl.href)

import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Contract for the runGitRemoteCommand hunk in
 * patches/@earendil-works__pi-coding-agent@1.6.0.patch (earendil-works/pi#8417).
 *
 * At startup the interactive mode checks git-sourced packages for updates
 * with `git ls-remote origin`. Upstream sets only GIT_TERMINAL_PROMPT=0,
 * which stops git's prompts but not ssh's: when origin is an SSH URL and the
 * key has a passphrase that no agent holds, ssh asks for it over the TUI and
 * the two read the same terminal. The patch runs the check with upstream's
 * getNonInteractiveGitEnv, so ssh gets BatchMode=yes and fails instead.
 *
 * When the hunk is lost, the fake ssh below is started without BatchMode.
 */

type PackageManager = { gitHasAvailableUpdate(installedPath: string): Promise<boolean> }

let root: string

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], {
		cwd,
		// Fixture setup is hermetic: ignore environment configuration and the
		// user's global and system Git configs, but retain the fake ssh's PATH.
		env: {
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			HOME: root,
			PATH: process.env.PATH ?? "",
		},
		stdio: "ignore",
	})
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "kimchi-update-check-"))
	// A user-set ssh command is kept by design; this test covers the default.
	vi.stubEnv("GIT_SSH_COMMAND", undefined)
	vi.stubEnv("GIT_SSH", undefined)
	// Ambient Git configuration must not break creation of the test fixture.
	vi.stubEnv("GIT_CONFIG_COUNT", "2")
	vi.stubEnv("GIT_CONFIG_KEY_0", "commit.gpgsign")
	vi.stubEnv("GIT_CONFIG_VALUE_0", "true")
	vi.stubEnv("GIT_CONFIG_KEY_1", "gpg.program")
	vi.stubEnv("GIT_CONFIG_VALUE_1", "/bin/false")
})

afterEach(() => {
	vi.unstubAllEnvs()
	rmSync(root, { recursive: true, force: true })
})

describe.skipIf(process.platform === "win32")("upstream patch contract — package update check", () => {
	it("runs the update check's ssh in batch mode so it cannot ask for a passphrase", async () => {
		const bin = join(root, "bin")
		const calls = join(root, "ssh-calls")
		mkdirSync(bin)
		// Stands in for ssh on PATH: records its arguments, then fails like ssh
		// does when it cannot authenticate.
		writeFileSync(join(bin, "ssh"), ["#!/bin/sh", `echo "$*" >> '${calls}'`, "exit 255", ""].join("\n"))
		chmodSync(join(bin, "ssh"), 0o755)
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`)

		const repo = join(root, "package")
		git(root, "init", "-q", repo)
		git(repo, "commit", "-q", "--allow-empty", "-m", "init")
		git(repo, "remote", "add", "origin", "git@example.invalid:owner/package.git")

		const manager: PackageManager = new DefaultPackageManager({
			cwd: root,
			agentDir: root,
			settingsManager: SettingsManager.inMemory(),
		})

		await expect(manager.gitHasAvailableUpdate(repo)).resolves.toBe(false)

		const invocations = readFileSync(calls, "utf8").trim().split("\n")
		expect(invocations.length).toBeGreaterThan(0)
		for (const invocation of invocations) expect(invocation).toContain("BatchMode=yes")
	})
})
