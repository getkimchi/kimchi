import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { resolveAuxiliaryFilesDir } from "../auxiliary-files/resolver.js"
import { stableExecutablePath } from "../update/paths.js"

/**
 * `kimchi bridge setup|enable|disable|remove|status` — manage the work-reporting
 * plugins for Claude Code and Codex (getkimchi/kimchi-bridge) that the
 * installer bundles and, with consent, registers.
 *
 * Routing inference through the Kimchi gateway is opt-in: signing into Kimchi
 * does not enable it. `kimchi bridge setup` is the explicit opt-in — it
 * installs/updates the plugins, resumes recording AND enables gateway routing
 * when a sign-in exists. `disable` pauses recording and turns the gateway off;
 * `enable` undoes it without reinstalling; `remove [claude|codex|both]`
 * uninstalls the plugins from the selected clients (default both; local
 * records are kept).
 *
 * Path resolution matches the updater: the bundled package lives in the share
 * dir next to the binary's auxiliary files, and the bridge CLI the installer
 * maintained at ~/.local/bin/kimchi-bridge.
 */
const BRIDGE_USAGE = [
	"Usage: kimchi bridge setup|remove [claude|codex|both]|enable|disable|status",
	"       kimchi bridge setup [--mode plan|usage-based] [--provider NAME]",
	"       kimchi bridge setup claude-desktop [--reauthorize] [--mode plan|usage-based] [--provider NAME]",
].join("\n")
const BRIDGE_CLIENTS = new Set(["claude", "codex", "both"])

/** Default to both clients; an unrecognised selector is rejected. */
function selectClient(client?: string): string | undefined {
	const selected = client ?? "both"
	return BRIDGE_CLIENTS.has(selected) ? selected : undefined
}

export async function runBridge(args: string[]): Promise<number | undefined> {
	const verb = args[0]
	if (verb === "setup") return bridgeSetup(args.slice(1))
	if (verb === "enable") return bridgeEnable()
	if (verb === "disable") return bridgeDisable()
	if (verb === "remove") return bridgeRemove(args[1])
	if (verb === "status") return bridgeStatus()
	console.error(BRIDGE_USAGE)
	return 1
}

function shareDir(): string {
	const execPath = process.execPath
	return resolveAuxiliaryFilesDir(process.env, homedir(), execPath)
}

function bridgeCliPath(): string {
	// The installer maintains the shim in ~/.local/bin (or the env override).
	return process.env.KIMCHI_BRIDGE_BIN_DIR
		? join(process.env.KIMCHI_BRIDGE_BIN_DIR, "kimchi-bridge")
		: join(homedir(), ".local", "bin", "kimchi-bridge")
}

/** Run a bundled installer action for a client selector, without a shell. */
function runInstaller(action: string, client = "both"): boolean {
	const installer = join(shareDir(), "bridge", "install.sh")
	if (!existsSync(installer)) {
		console.error(`kimchi bridge: bundled installer not found (${installer}) — is kimchi installed by its installer?`)
		return false
	}
	// Through bash, like the updater: some release layouts shipped install.sh
	// without the executable bit, and a direct spawn fails with EACCES there.
	const result = spawnSync("bash", [installer, action, client], {
		encoding: "utf8",
		// The plugins link to this path; a Homebrew upgrade removes the real one.
		env: { ...process.env, KIMCHI_BIN: stableExecutablePath() },
		stdio: "inherit",
	})
	// Bun's spawnSync leaves status undefined (not null) when the child never
	// started — without the error check a failed spawn surfaced as a silent
	// exit 1.
	if (result.error || result.status === null || result.status === undefined) {
		console.error("kimchi bridge: installer failed to start:", result.error?.message ?? "unknown")
		return false
	}
	return result.status === 0
}

function reportMissingCli(): void {
	console.error("kimchi bridge: kimchi-bridge CLI not found — run `kimchi bridge setup` first.")
	console.error(
		"If gateway routing was enabled before, Claude Code/Codex may still point at the dead local proxy (connection refused).",
	)
	console.error(
		"To restore direct access, remove ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN from ~/.claude/settings.json env, and gateway.base_url from ~/.codex/config.toml.",
	)
}

function runBridgeCli(args: string[]): boolean {
	const cli = bridgeCliPath()
	if (!existsSync(cli)) {
		reportMissingCli()
		return false
	}
	const result = spawnSync(cli, args, { encoding: "utf8", stdio: "inherit" })
	if (result.status === null) {
		console.error("kimchi bridge: kimchi-bridge failed to start:", result.error?.message ?? "unknown")
		return false
	}
	return result.status === 0
}

function bridgeSetup(args: string[]): number {
	const client = args[0]?.startsWith("-") ? undefined : args[0]
	const flags = client ? args.slice(1) : args
	const desktopOnly = client === "claude-desktop"
	const selected = selectClient(client)
	try {
		const { values } = parseArgs({
			args: flags,
			options: { mode: { type: "string" }, provider: { type: "string" }, reauthorize: { type: "boolean" } },
		})
		if (
			(!selected && !desktopOnly) ||
			(!desktopOnly && values.reauthorize) ||
			(values.mode !== undefined && values.mode !== "plan" && values.mode !== "usage-based") ||
			(selected === "codex" && flags.length)
		)
			throw new Error()
		if ((desktopOnly || values.mode === "plan") && process.platform !== "darwin") {
			console.error("Claude Desktop and Claude plan setup require macOS.")
			return 1
		}
	} catch {
		console.error(BRIDGE_USAGE)
		return 1
	}
	if (desktopOnly) {
		if (!runInstaller("install-code")) return 1
		return runBridgeCli(["gateway", "setup-claude-desktop", ...flags]) ? 0 : 1
	}
	if (!selected) return 1
	// install.sh takes a single client argument (claude|codex|both); the third
	// argv slot is a version override. "both" is the only way to cover both
	// clients — separate args would feed "codex" into the version slot and
	// fail with "Requested version differs from this package.".
	if (!runInstaller("install", selected)) return 1
	// Setup is the documented opt-in, so it must also undo `kimchi bridge
	// disable`: otherwise the gateway comes back while recording stays paused
	// and the bridge silently drops every hook.
	runBridgeCli(["enable"])
	console.log("")
	console.log("Work reporting is installed. Routing inference through the Kimchi gateway is a separate step:")
	if (selected === "codex") {
		runBridgeCli(["gateway", "enable"])
		return 0
	}
	return runBridgeCli(["gateway", "setup", ...flags]) ? 0 : 1
}

/** Inverse of `disable`: resume recording, then route through the gateway. */
function bridgeEnable(): number {
	let ok = true
	ok = runBridgeCli(["enable"]) && ok
	ok = runBridgeCli(["gateway", "enable"]) && ok
	return ok ? 0 : 1
}

function bridgeDisable(): number {
	let ok = true
	ok = runBridgeCli(["gateway", "disable"]) && ok
	ok = runBridgeCli(["disable"]) && ok
	return ok ? 0 : 1
}

function bridgeRemove(client?: string): number {
	const selected = selectClient(client)
	if (!selected) {
		console.error(BRIDGE_USAGE)
		return 1
	}
	return runInstaller("uninstall", selected) ? 0 : 1
}

function bridgeStatus(): number {
	if (!existsSync(bridgeCliPath())) {
		// The CLI shim is the installer's last write, so its absence means the
		// package never installed (or was wiped). The bundled installer can
		// still report per-client receipts without it — more useful than a
		// dead end when diagnosing a half-failed setup.
		reportMissingCli()
		runInstaller("status")
		return 1
	}
	return runBridgeCli(["status"]) ? 0 : 1
}
