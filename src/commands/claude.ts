import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import "../integrations/claude-code.js" // side-effect: register integration
import { readJson } from "../config/json.js"
import { resolveScopePath } from "../config/scope.js"
import {
	CLAUDE_CONFIG_PATH,
	claudeCodeAuthModeFromEnv,
	claudeCodeEnv,
	resolveClaudeCodeAuthMode,
} from "../integrations/claude-code.js"
import { runForeground } from "../integrations/spawn.js"
import { isTelemetryEnabled } from "../telemetry-policy.js"
import { prepareTool } from "./_helpers.js"

function readClaudeCodeSettings(): {
	env: Record<string, unknown> | undefined
	hasSubscriptionSettings: boolean
} {
	const projectSettingsPath = resolveScopePath("project", CLAUDE_CONFIG_PATH)
	const userSettingsPath = process.env.CLAUDE_CONFIG_DIR
		? join(process.env.CLAUDE_CONFIG_DIR, "settings.json")
		: resolveScopePath("global", CLAUDE_CONFIG_PATH)
	const settingsPaths = [
		userSettingsPath,
		projectSettingsPath,
		join(dirname(projectSettingsPath), "settings.local.json"),
	]
	let selectedEnv: Record<string, unknown> | undefined
	let hasSubscriptionSettings = false

	// Read in Claude Code's ascending precedence order. Only a scope that
	// explicitly configures auth selects the initial mode; unrelated project
	// env values must not mask the user's saved auth choice.
	for (const path of settingsPaths) {
		const settings = readJson(path)
		const env =
			settings.env && typeof settings.env === "object" && !Array.isArray(settings.env)
				? (settings.env as Record<string, unknown>)
				: undefined
		if (!env) continue
		if (claudeCodeAuthModeFromEnv(env) === "subscription") hasSubscriptionSettings = true
		if ("ANTHROPIC_AUTH_TOKEN" in env || "ANTHROPIC_CUSTOM_HEADERS" in env) selectedEnv = env
	}

	return { env: selectedEnv, hasSubscriptionSettings }
}

/**
 * `kimchi claude [args]` — launch Claude Code with kimchi env vars injected
 * for this run only (no disk write). The user's ~/.claude/settings.json is
 * left untouched; persistent install lives behind `kimchi setup` (or a
 * future `kimchi claude --persist`).
 *
 * All args after `claude` are forwarded to the binary verbatim — that's how
 * `kimchi claude --help`, `kimchi claude /resume`, etc. work without us
 * having to know Claude's flag set.
 */
export async function runClaude(args: string[]): Promise<number> {
	try {
		const prepped = await prepareTool("claudecode", "inject")
		if (!prepped) return 1

		const { env: settingsEnv, hasSubscriptionSettings } = readClaudeCodeSettings()
		const selection = await resolveClaudeCodeAuthMode(settingsEnv)
		if (selection.kind !== "next") return 1
		const mode = selection.value
		const telemetryEnabled = isTelemetryEnabled()
		const launchEnv = claudeCodeEnv(prepped.apiKey, undefined, {
			telemetryEnabled,
			userEnv: process.env,
			mode,
		})

		// Claude Code applies the settings.json `env` block over the process env.
		// `--settings` outranks it, while a `--settings` the user passes in args
		// comes later and replaces this one. Subscription mode must clear both an
		// inherited bearer token and one left on disk by an earlier Kimchi setup.
		// Switching back to a Kimchi key likewise clears the subscription header.
		const settingsOverrideEnv: Record<string, string> = {}
		const betas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
		if (mode === "subscription") launchEnv.ANTHROPIC_AUTH_TOKEN = ""
		const { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: _defaultBetas, ...settingsLaunchEnv } = launchEnv
		if (mode === "subscription") {
			Object.assign(settingsOverrideEnv, settingsLaunchEnv)
		} else if (hasSubscriptionSettings) {
			Object.assign(settingsOverrideEnv, settingsLaunchEnv, { ANTHROPIC_CUSTOM_HEADERS: "" })
		}
		// Only an explicit shell value belongs in --settings. Copying launchEnv's
		// default "1" would override a settings.json opt-in to experimental betas.
		if (betas !== undefined) settingsOverrideEnv.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = betas
		return await runClaudeWithOverrides(args, launchEnv, settingsOverrideEnv)
	} catch (err) {
		console.error("kimchi claude:", err instanceof Error ? err.message : String(err))
		return 1
	}
}

async function runClaudeWithOverrides(
	args: string[],
	launchEnv: Record<string, string>,
	settingsOverrideEnv: Record<string, string>,
): Promise<number> {
	if (Object.keys(settingsOverrideEnv).length === 0) {
		return runForeground("claude", args, launchEnv)
	}

	// Keep credentials out of argv, which other local users can inspect.
	const settingsDir = mkdtempSync(join(tmpdir(), "kimchi-claude-"))
	const cleanup = () => rmSync(settingsDir, { recursive: true, force: true })
	try {
		const settingsPath = join(settingsDir, "settings.json")
		writeFileSync(settingsPath, JSON.stringify({ env: settingsOverrideEnv }), { mode: 0o600 })
		return await runForeground("claude", ["--settings", settingsPath, ...args], launchEnv, cleanup)
	} finally {
		cleanup()
	}
}
