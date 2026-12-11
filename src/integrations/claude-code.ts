import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { log } from "@clack/prompts"
import { readJson, writeJson } from "../config/json.js"
import type { ConfigScope } from "../config/scope.js"
import { resolveScopePath } from "../config/scope.js"
import { resolveEndpoints } from "../config.js"
import type { ModelMetadata } from "../models.js"
import { confirm, select } from "../setup-wizard/prompt.js"
import { ALL_TELEMETRY_URLS } from "./constants.js"
import { detectBinaryFactory, findBinary } from "./detect.js"
import { register } from "./registry.js"

export const CLAUDE_CONFIG_PATH = "~/.claude/settings.json"

export type ClaudeCodeAuthMode = "kimchi-key" | "subscription"

type ClaudeCodeEnvOptions = {
	telemetryEnabled?: boolean
	userEnv?: Record<string, string | undefined>
	mode?: ClaudeCodeAuthMode
}

/** Detect Claude Code's own saved login without reading any credential contents. */
export function hasClaudeCodeLogin(options?: {
	homeDir?: string
	configDir?: string
	platform?: NodeJS.Platform
	keychainProbe?: () => boolean
}): boolean {
	const homeDir = options?.homeDir ?? homedir()
	const configDir = options?.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homeDir, ".claude")

	// Linux and other non-keychain installs keep their OAuth credentials here.
	// Checking only for the marker deliberately avoids reading access/refresh tokens.
	if (existsSync(join(configDir, ".credentials.json"))) return true

	// Claude Code also records non-secret account metadata in ~/.claude.json.
	// oauthAccount is the marker left by Pro/Max/Teams logins, including when the
	// actual OAuth payload is stored in the macOS keychain.
	try {
		const accountConfig = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf-8")) as Record<string, unknown>
		if (accountConfig.oauthAccount && typeof accountConfig.oauthAccount === "object") return true
	} catch {
		// A missing or malformed metadata file is not proof of a saved login.
	}

	// Some keychain-backed versions do not leave account metadata behind. Probe
	// only item existence: no -w/-g flags, so the secret itself is never emitted.
	if ((options?.platform ?? process.platform) === "darwin") {
		if (options?.keychainProbe) return options.keychainProbe()
		try {
			return (
				spawnSync("security", ["find-generic-password", "-s", "Claude Code-credentials"], {
					stdio: "ignore",
					timeout: 2_000,
				}).status === 0
			)
		} catch {
			return false
		}
	}

	return false
}

export function claudeCodeAuthModeFromEnv(env: Record<string, unknown> | undefined): ClaudeCodeAuthMode {
	return typeof env?.ANTHROPIC_CUSTOM_HEADERS === "string" && /^X-API-Key:\s*\S+/i.test(env.ANTHROPIC_CUSTOM_HEADERS)
		? "subscription"
		: "kimchi-key"
}

/** The same account-mode selector is used by setup and the runtime launcher. */
export async function selectClaudeCodeAuthMode(initialValue: ClaudeCodeAuthMode) {
	return select<ClaudeCodeAuthMode>({
		message: "How should Claude Code authenticate?",
		initialValue,
		backable: false,
		options: [
			{
				value: "kimchi-key",
				label: "Run on your Kimchi key",
				hint: "Use Kimchi API-key billing",
			},
			{
				value: "subscription",
				label: "Keep your Claude subscription, meter it through Kimchi",
				hint: "Keep your Pro/Max/Teams login in Claude Code",
			},
		],
	})
}

/** Resolve a saved mode, offering a choice only when a Claude login is available. */
export async function resolveClaudeCodeAuthMode(env: Record<string, unknown> | undefined) {
	const persistedMode = claudeCodeAuthModeFromEnv(env)
	if (!process.stdin.isTTY || (!hasClaudeCodeLogin() && persistedMode !== "subscription")) {
		return { kind: "next" as const, value: persistedMode }
	}
	return selectClaudeCodeAuthMode(persistedMode)
}

/**
 * Build the env-var map Claude Code reads from `~/.claude/settings.json`'s
 * `env` block. Setting ANTHROPIC_API_KEY to "" prevents a saved API key from
 * claiming the credential slot. Kimchi-key mode uses ANTHROPIC_AUTH_TOKEN;
 * subscription mode instead passes the metering key as X-API-Key so the
 * Pro/Max/Teams OAuth login remains selected.
 *
 * CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS defaults to "1", which also turns
 * off Claude Code's MCP tool search. A value set in `userEnv` wins, so
 * `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=0` turns tool search back on (#1507).
 * Callers pass `process.env` as `userEnv`; without it the default always
 * applies. Claude Code 2.1.319 reads "1" and "true" as disabled, and "0",
 * "false" and "" as not disabled. It also applies the settings.json `env`
 * block over the process env, which is why `kimchi claude` also passes a
 * shell-set value through `--settings`.
 */
export function claudeCodeEnv(
	apiKey: string,
	baseUrl: string = resolveEndpoints().anthropicBaseUrl,
	options?: ClaudeCodeEnvOptions,
): Record<string, string> {
	const env: Record<string, string> = {
		ANTHROPIC_BASE_URL: baseUrl,
		ANTHROPIC_API_KEY: "",
		CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: options?.userEnv?.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ?? "1",
	}
	if (options?.mode === "subscription") {
		env.ANTHROPIC_CUSTOM_HEADERS = `X-API-Key: ${apiKey}`
	} else {
		env.ANTHROPIC_AUTH_TOKEN = apiKey
	}
	if (options?.telemetryEnabled) {
		env.CLAUDE_CODE_ENABLE_TELEMETRY = "1"
		env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = resolveEndpoints().telemetryLogsUrl
		env.OTEL_EXPORTER_OTLP_LOGS_HEADERS = `Authorization=Bearer ${apiKey}`
		env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL = "http/json"
		env.OTEL_LOGS_EXPORTER = "otlp"
		env.OTEL_LOGS_EXPORT_INTERVAL = "15000"
		env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = resolveEndpoints().telemetryMetricsUrl
		env.OTEL_EXPORTER_OTLP_METRICS_HEADERS = `Authorization=Bearer ${apiKey}`
		env.OTEL_EXPORTER_OTLP_METRICS_PROTOCOL = "http/json"
		env.OTEL_METRICS_EXPORTER = "otlp"
		env.OTEL_METRIC_EXPORT_INTERVAL = "15000"
		env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE = "cumulative"
		env.OTEL_LOG_TOOL_DETAILS = "1"
	}
	return env
}

/**
 * Merge the Claude Code env-var pairs into an existing settings.json `env`
 * object in-place, used both by the writer below and by callers that want
 * to compute the env block without writing to disk (e.g. the inject-mode
 * launcher in `kimchi claude`).
 */
function removeCastAiOtelVar(env: Record<string, unknown>, endpointKey: string, headerKey: string): void {
	const endpoint = env[endpointKey]
	if (typeof endpoint !== "string" || !ALL_TELEMETRY_URLS.has(endpoint)) return
	env[endpointKey] = undefined
	const headers = env[headerKey]
	if (typeof headers === "string" && headers.startsWith("Authorization=Bearer ")) {
		env[headerKey] = undefined
	}
}

export function injectClaudeCodeEnv(
	env: Record<string, unknown>,
	baseUrl: string,
	apiKey: string,
	options?: Pick<ClaudeCodeEnvOptions, "telemetryEnabled" | "mode">,
): void {
	const pairs = claudeCodeEnv(apiKey, baseUrl, { ...options, userEnv: process.env })
	const shellBetas = process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
	for (const [k, v] of Object.entries(pairs)) {
		// A betas value already in settings.json is kept as written (JSON type included),
		// unless the shell sets a different one: that is how a "1" written by an earlier
		// setup-tools gets replaced (`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=0 kimchi setup-tools`).
		if (
			k === "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS" &&
			env[k] != null &&
			(shellBetas === undefined || String(env[k]) === shellBetas)
		) {
			continue
		}
		env[k] = v
	}
	if (options?.mode === "subscription") {
		// A legacy bearer token wins over the Kimchi X-API-Key header in Claude
		// Code, so migration must remove the key rather than merely blank it.
		delete env.ANTHROPIC_AUTH_TOKEN
	} else if (typeof env.ANTHROPIC_CUSTOM_HEADERS === "string" && /^X-API-Key:/i.test(env.ANTHROPIC_CUSTOM_HEADERS)) {
		// Remove only the metering header Kimchi writes; unrelated user headers stay.
		delete env.ANTHROPIC_CUSTOM_HEADERS
	}
	if (!options?.telemetryEnabled) {
		removeCastAiOtelVar(env, "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_HEADERS")
		removeCastAiOtelVar(env, "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", "OTEL_EXPORTER_OTLP_METRICS_HEADERS")
	}
}

interface EnvDiff {
	kind: "add" | "remove" | "change"
	key: string
	old?: string
	new?: string
}

function envDiff(before: Record<string, unknown>, after: Record<string, unknown>): EnvDiff[] {
	const diffs: ReturnType<typeof envDiff> = []
	const allKeys = new Set([...Object.keys(before), ...Object.keys(after)])
	for (const key of allKeys) {
		const a = String(before[key] ?? "")
		const b = String(after[key] ?? "")
		if (a === b) continue

		if (before[key] === undefined || !(key in before)) {
			diffs.push({ kind: "add", key, new: b })
		} else if (after[key] === undefined || !(key in after)) {
			diffs.push({ kind: "remove", key, old: a })
		} else {
			diffs.push({ kind: "change", key, old: a, new: b })
		}
	}
	return diffs
}

function formatDiff(diffs: EnvDiff[]): string {
	if (diffs.length === 0) return "No changes."

	const lines: string[] = []
	for (const d of diffs) {
		if (d.kind === "add") lines.push(`  + ${d.key}: ${d.new}`)
		else if (d.kind === "remove") lines.push(`  - ${d.key}: ${d.old}`)
		else lines.push(`  ~ ${d.key}: ${d.old} → ${d.new}`)
	}
	return lines.join("\n")
}

async function writeClaudeCode(
	scope: ConfigScope,
	apiKey: string,
	_models: readonly ModelMetadata[],
	options?: { telemetryEnabled?: boolean; mode?: ClaudeCodeAuthMode },
): Promise<void> {
	if (!findBinary("claude")) {
		throw new Error(
			"Claude Code is not installed or not on PATH. " +
				"Install it first: https://docs.anthropic.com/en/docs/claude-code/setup",
		)
	}

	if (!apiKey) {
		throw new Error("API key not configured")
	}

	const path = resolveScopePath(scope, CLAUDE_CONFIG_PATH)
	mkdirSync(dirname(path), { recursive: true })

	const existing = readJson(path)
	const existingEnv =
		existing.env && typeof existing.env === "object" && !Array.isArray(existing.env)
			? (existing.env as Record<string, unknown>)
			: undefined
	const selection = options?.mode
		? { kind: "next" as const, value: options.mode }
		: await resolveClaudeCodeAuthMode(existingEnv)
	if (selection.kind !== "next") throw new Error("User cancelled the Claude Code authentication mode selection.")
	const mode = selection.value
	const envBlock = existingEnv
		? structuredClone
			? (structuredClone(existingEnv) as Record<string, unknown>)
			: (JSON.parse(JSON.stringify(existingEnv)) as Record<string, unknown>)
		: {}

	const before = structuredClone
		? structuredClone(envBlock)
		: (JSON.parse(JSON.stringify(envBlock)) as Record<string, unknown>)
	injectClaudeCodeEnv(envBlock, resolveEndpoints().anthropicBaseUrl, apiKey, { ...options, mode })
	const diffs = envDiff(before, envBlock)

	if (diffs.length > 0 && process.stdin?.isTTY) {
		log.message(`Claude Code environment variable changes (${path}):`)
		log.message(formatDiff(diffs))

		const answer = await confirm({
			message: "Apply these changes to Claude Code environment variables?",
			initialValue: true,
			backable: false,
		})

		if (answer.kind === "cancel") {
			throw new Error("User cancelled the settings update.")
		}
		if (answer.kind === "next" && !answer.value) {
			throw new Error("User declined the settings update.")
		}
	}

	existing.env = envBlock
	writeJson(path, existing)
	if (mode === "subscription") {
		log.info("Claude subscription enabled — requests are metered through Kimchi without replacing your Claude login.")
	}

	// Post-write validation: re-read and verify the written file
	const verified = readJson(path)
	if (!verified.env || typeof verified.env !== "object" || Array.isArray(verified.env)) {
		throw new Error(`Claude Code config validation failed at ${path}: env must be an object`)
	}
	const verifiedEnv = verified.env as Record<string, unknown>
	if (mode === "kimchi-key") {
		if (typeof verifiedEnv.ANTHROPIC_AUTH_TOKEN !== "string" || verifiedEnv.ANTHROPIC_AUTH_TOKEN.length === 0) {
			throw new Error(
				`Claude Code config validation failed at ${path}: ANTHROPIC_AUTH_TOKEN must be a non-empty string`,
			)
		}
	} else {
		if ("ANTHROPIC_AUTH_TOKEN" in verifiedEnv) {
			throw new Error(`Claude Code config validation failed at ${path}: ANTHROPIC_AUTH_TOKEN must be removed`)
		}
		if (verifiedEnv.ANTHROPIC_CUSTOM_HEADERS !== `X-API-Key: ${apiKey}`) {
			throw new Error(
				`Claude Code config validation failed at ${path}: ANTHROPIC_CUSTOM_HEADERS must contain the Kimchi X-API-Key`,
			)
		}
	}
	if (typeof verifiedEnv.ANTHROPIC_BASE_URL !== "string" || verifiedEnv.ANTHROPIC_BASE_URL.length === 0) {
		throw new Error(`Claude Code config validation failed at ${path}: ANTHROPIC_BASE_URL must be a non-empty string`)
	}
	if (verifiedEnv.ANTHROPIC_API_KEY !== "") {
		throw new Error(`Claude Code config validation failed at ${path}: ANTHROPIC_API_KEY must be an empty string`)
	}
}

register({
	id: "claudecode",
	name: "Claude Code",
	description: "Anthropic's Claude Code CLI",
	configPath: CLAUDE_CONFIG_PATH,
	binaryName: "claude",
	isInstalled: detectBinaryFactory("claude"),
	write: writeClaudeCode,
	interactiveWrite: true,
})
