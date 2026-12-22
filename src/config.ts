import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative, resolve } from "node:path"
import type { RetrySettings } from "@earendil-works/pi-coding-agent"
import type { ReportingConsentSnapshot } from "@getkimchi/kimchi-bridge/reconcile"
import { defaultAgentDir, HARNESS_SKILLS_REL } from "./agent-dir.js"
import { readJson, writeJson } from "./config/json.js"
import { PERMISSION_MODE_MIGRATION_KEY, PERMISSION_MODE_MIGRATION_VERSION } from "./extensions/permissions/constants.js"
import {
	type CustomReviewLensConfigEntry,
	type CustomReviewLensSource,
	parseCustomReviewLensConfigEntry,
} from "./extensions/review-panel/custom-lenses.js"
import { REVIEW_LENSES } from "./extensions/review-panel/lenses.js"
import { COLLAPSE_WORK_MIGRATION_KEY, COLLAPSE_WORK_MIGRATION_VERSION } from "./extensions/work-collapse-settings.js"
import { isProjectScopeAllowed } from "./project-scope-trust.js"
import {
	DEFAULT_REGION,
	discoveredSelfHostedRegion,
	isRegionId,
	type KimchiRegion,
	normalizeSelfHostedEndpoints,
	openAiBaseUrl,
	REGION_ENV,
	REGIONS,
	type RegionEndpoints,
	type RegionId,
	regionEndpoints,
	type SelfHostedEndpoints,
	telemetryLogsUrl,
	telemetryMetricsUrl,
} from "./regions.js"
import { getVersion } from "./utils.js"

const KIMCHI_CONFIG_PATH = resolve(homedir(), ".config", "kimchi", "config.json")

let startupApiKey: string | undefined

// Process-local retirement mark for the launch CLI `--api-key`: set by
// forgetRuntimeApiKey, cleared by a fresh explicit capture. Purely local —
// no key material is stored here (see extractCliApiKey for the launch key).
let runtimeApiKeyRetired = false

/**
 * Retain the launch-time override privately, then strip it from process.env.
 * Bash tools and MCP servers inherit that environment; leaving the key there
 * can expose it through tool output. Do not persist it over the saved login.
 *
 * A newly supplied key is deliberate re-authentication: it clears the
 * retirement mark a previous forgetRuntimeApiKey set, so the launch-key
 * replay guard stops treating this process's key as detached.
 */
export function captureApiKeyFromEnvironment(): string | undefined {
	if (process.env.KIMCHI_API_KEY) runtimeApiKeyRetired = false
	startupApiKey = process.env.KIMCHI_API_KEY || startupApiKey
	delete process.env.KIMCHI_API_KEY
	return startupApiKey
}

export function getEnvironmentApiKey(): string | undefined {
	return startupApiKey || process.env.KIMCHI_API_KEY || undefined
}

/**
 * True once forgetRuntimeApiKey detached this process's startup key and no
 * fresh capture has re-supplied one. The runtime API-key guard consults this
 * bit so a post-logout `/new` (or `/resume` / `/fork`) factory replay of the
 * launch CLI `--api-key` cannot re-attach the detached key.
 */
export function isRuntimeApiKeyRetired(): boolean {
	return runtimeApiKeyRetired
}

/**
 * Forget the API key captured into this process at startup — the value taken
 * from `--api-key`/`KIMCHI_API_KEY` by captureApiKeyFromEnvironment().
 *
 * This is local, in-process detachment only:
 * - It does not delete the saved login from config.json (see clearApiKey
 *   for that) and does not persist the captured key anywhere.
 * - It does not centrally revoke the key on any server: the key may be
 *   user-managed and shared across devices, and there is no authorized
 *   revocation API for it.
 * - The user's parent shell environment is not modified. Only this
 *   process's own copies are dropped: the captured startup value and — for
 *   an embedded/child process that inherited KIMCHI_API_KEY without ever
 *   running captureApiKeyFromEnvironment() — the live process.env variable
 *   itself, so a later getter call cannot rehydrate the stale key.
 *
 * A later process restart (or fresh capture) with an explicitly supplied key
 * intentionally authenticates again; explicit re-authentication is a user
 * action, not something logout is expected to prevent.
 */
export function forgetRuntimeApiKey(): void {
	startupApiKey = undefined
	// Mark the launch key retired so the runtime API-key guard suppresses any
	// upstream factory replay of the launch CLI `--api-key` after logout.
	runtimeApiKeyRetired = true
	// Uncaptured inherited key defense: a caller that never ran
	// captureApiKeyFromEnvironment() (an embedded runtime, a spawned child
	// with KIMCHI_API_KEY in its environment) would otherwise keep reading
	// the stale key straight from process.env. Delete this process's variable
	// too; a later explicit captureApiKeyFromEnvironment() can still cache a
	// newly supplied key.
	delete process.env.KIMCHI_API_KEY
}

export type ApiKeySource = "environment" | "config"

export function getApiKeySource(): ApiKeySource {
	return getEnvironmentApiKey() ? "environment" : "config"
}

export const ALWAYS_SHOWN_SKILL_PATHS = [HARNESS_SKILLS_REL]

export const OPTIONAL_SKILL_PATHS = [join(".pi", "agent", "skills"), join(".claude", "skills")]

export const DEFAULT_SKILL_PATHS = [...ALWAYS_SHOWN_SKILL_PATHS, ...OPTIONAL_SKILL_PATHS]

export function buildSkillPathOptions(discoveredDirs: string[]): string[] {
	const home = homedir()
	const cwd = process.cwd()
	// Relativize home- and cwd-rooted dirs so the persisted skill path is
	// location-independent: a relative path is re-scanned under both ~ and the
	// current project at runtime (see expandUserPath/resolveUserPath), whereas
	// an absolute path is pinned to the directory the wizard happened to run in.
	const toRelative = (abs: string): string => {
		if (abs === home || abs.startsWith(`${home}/`)) return relative(home, abs)
		if (abs === cwd || abs.startsWith(`${cwd}/`)) return relative(cwd, abs)
		return abs
	}

	const seen = new Set<string>()
	const result: string[] = []

	for (const p of ALWAYS_SHOWN_SKILL_PATHS) {
		seen.add(p)
		result.push(p)
	}

	for (const p of OPTIONAL_SKILL_PATHS) {
		if (!seen.has(p) && existsSync(join(home, p))) {
			seen.add(p)
			result.push(p)
		}
	}

	for (const abs of discoveredDirs) {
		const rel = toRelative(abs)
		if (!seen.has(rel) && existsSync(abs)) {
			seen.add(rel)
			result.push(rel)
		}
	}

	return result
}

export interface TelemetryConfig {
	enabled: boolean
	consentVersion?: string
	endpoint: string
	metricsEndpoint: string
	headers: Record<string, string>
	apiKey: string
}

export interface SearchStrategyConfig {
	strategy: "bm25" | "regex"
	bm25K1: number
	bm25B: number
	fieldWeights: { name: number; description: number; schemaKey: number }
}

export interface OnboardingConfig {
	sessionModeWizardSeenAt?: string
	tmuxKeyboardWarningSeenAt?: string
	tmuxKeyboardWarningSeenText?: string
	hideSessionModeDialog?: boolean
	studioOnboardingSeenAt?: string
	claudeCodeInstructionsNoticeSeenAt?: string
}

export interface SurveyConfig {
	seenAt?: string
}

export interface PreferencesConfig {
	hideTips?: boolean
}

export const RETRY_DEFAULTS = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 2000,
	provider: {
		timeoutMs: 600_000,
		maxRetries: 0,
		maxRetryDelayMs: 60_000,
	},
} satisfies RetrySettings

/** What older kimchi versions wrote into pi's settings.json on every startup. */
const LEGACY_KIMCHI_MAX_RETRIES = 10

/**
 * Returns the `retry` block to write into pi's settings.json, or undefined if
 * the existing block should be left alone. A missing block gets the defaults.
 * Older kimchi versions synced `retry: { maxRetries }` (never a `provider`
 * block) into settings.json on every startup, so a provider-less block is
 * kimchi-owned legacy state: upgrade it to the current defaults, but keep any
 * valid user-tuned values. Only an exact `retry: { maxRetries: 10 }` block is
 * known to be kimchi-written rather than user intent.
 */
export function upgradeLegacyRetrySettings(retry: unknown): RetrySettings | undefined {
	if (retry === undefined) return RETRY_DEFAULTS
	if (!retry || typeof retry !== "object" || Array.isArray(retry) || "provider" in retry) return undefined
	const legacy = retry as Record<string, unknown>
	const upgraded: RetrySettings = { ...RETRY_DEFAULTS }
	if (typeof legacy.enabled === "boolean") upgraded.enabled = legacy.enabled
	if (typeof legacy.baseDelayMs === "number" && Number.isFinite(legacy.baseDelayMs)) {
		upgraded.baseDelayMs = legacy.baseDelayMs
	}
	const maxRetries = legacy.maxRetries
	const isExactKimchiLegacyBlock =
		Object.keys(legacy).length === 1 && typeof maxRetries === "number" && maxRetries === LEGACY_KIMCHI_MAX_RETRIES
	if (typeof maxRetries === "number" && Number.isFinite(maxRetries) && !isExactKimchiLegacyBlock) {
		upgraded.maxRetries = maxRetries
	}
	return upgraded
}

/**
 * Settings written to a brand-new `<agentDir>/settings.json` on first run.
 *
 * This is the explicit, visible default set for new users: once the file
 * exists these values are never rewritten (see the `ensure*` helpers below,
 * which only fill gaps for files predating a given key). `collapseWork` is
 * left unset on purpose, so it follows the reader default and a later change
 * of that default reaches the user. The migration markers mean a brand-new
 * file is never touched by the collapseWork or permission-mode migration.
 */
export function firstRunSettingsDefaults(): Record<string, unknown> {
	return {
		quietStartup: true,
		theme: "kimchi-minimal",
		// Deep copy so callers mutating a nested field (e.g.
		// `retry.provider.timeoutMs`) can't corrupt the shared defaults.
		retry: structuredClone(RETRY_DEFAULTS),
		hideThinkingBlock: true,
		[COLLAPSE_WORK_MIGRATION_KEY]: COLLAPSE_WORK_MIGRATION_VERSION,
		[PERMISSION_MODE_MIGRATION_KEY]: PERMISSION_MODE_MIGRATION_VERSION,
	}
}

/** Seed hideThinkingBlock when absent so Kimchi and upstream pi agree on the default. */
export function ensureHideThinkingBlockDefault(settings: Record<string, unknown>): boolean {
	if ("hideThinkingBlock" in settings) return false
	settings.hideThinkingBlock = true
	return true
}

/**
 * Keep Pi's pre-1.6 prompt-cache warming behaviour. Pi 1.6 changed the
 * `cacheWarming` default from "streaming" to "idle", which keeps eligible
 * caches warm for up to 30 minutes between runs with extra (billed) refresh
 * requests. Adopting that is a product decision, not part of a version bump,
 * so kimchi seeds "streaming" when the key is absent; an explicit user value
 * (including "idle" or "off") is left alone.
 */
export const CACHE_WARMING_DEFAULT = "streaming"
export function ensureCacheWarmingDefault(settings: Record<string, unknown>): boolean {
	if ("cacheWarming" in settings) return false
	settings.cacheWarming = CACHE_WARMING_DEFAULT
	return true
}

/**
 * Seed quietStartup when absent so settings.json files predating this default

 * (or otherwise missing the key) don't fall back to pi's verbose startup
 * listing (the `[Extensions]`/`[Themes]` resource dump).
 */
export function ensureQuietStartupDefault(settings: Record<string, unknown>): boolean {
	if ("quietStartup" in settings) return false
	settings.quietStartup = true
	return true
}

/** Keep a Kimchi-owned replacement out of Pi's built-in load set, avoiding
 * its generic replacement warning. Any existing entry (bare or `+`,`!`,`-`
 * prefixed) is an explicit user choice and is left alone. */
function ensureBuiltinExtensionDisabled(settings: Record<string, unknown>, builtinPath: string): boolean {
	if (settings.extensions === undefined) {
		settings.extensions = [`-${builtinPath}`]
		return true
	}
	if (!Array.isArray(settings.extensions)) return false
	const touched = settings.extensions.some(
		(entry) => typeof entry === "string" && entry.replace(/^[+!-]/, "") === builtinPath,
	)
	if (touched) return false
	settings.extensions.push(`-${builtinPath}`)
	return true
}

/**
 * Disable pi ≥1.3's built-in `mcp` extension. It registers its own `/mcp`
 * command at load time and connects MCP servers itself, while Kimchi's MCP
 * adapter (src/extensions/mcp/) registers `/mcp` and manages servers on
 * session_start. Upstream's replaceable-extension dedup only sees load-time
 * registrations, so both load and the slash palette shows two `/mcp`
 * commands. Per-project `+builtin:mcp` can still re-enable it explicitly.
 */
export function ensureBuiltinMcpDisabled(settings: Record<string, unknown>): boolean {
	return ensureBuiltinExtensionDisabled(settings, "builtin:mcp")
}

/** Kimchi always loads its guided codemode extension, so Pi's replaceable
 * built-in would otherwise emit a conflict warning on every TUI/print start.
 * Per-project `+builtin:codemode` remains an explicit opt-in. */
export function ensureBuiltinCodemodeDisabled(settings: Record<string, unknown>): boolean {
	return ensureBuiltinExtensionDisabled(settings, "builtin:codemode")
}

export const THIRD_PARTY_MAX_RETRIES = 4

export const SEARCH_STRATEGY_DEFAULTS: SearchStrategyConfig = {
	strategy: "bm25",
	bm25K1: 1.2,
	bm25B: 0.75,
	fieldWeights: { name: 6, description: 2, schemaKey: 1 },
}

export type MigrationState = "done" | "skip-forever"

export interface TuiConfig {
	/** Wheel-scroll step (lines) for fullscreen (alt-screen) mode. Min 1; synced into pi settings.json \`fullscreenWheelScrollLines\` at startup. */
	wheelScrollLines?: number
	/** Show datetimes above interactive transcript blocks. Disabled when unset. */
	timestamps?: boolean
	/** Display timezone for transcript timestamps: "local" (default), "UTC", or an IANA zone. */
	timezone?: string
}

/**
 * Normalize a TUI display timezone. Invalid values are ignored by config loading
 * so a malformed hand-edited file safely falls back to the system timezone.
 */
export function normalizeTuiTimezone(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const timezone = value.trim()
	if (!timezone || timezone.length > 100) return undefined
	if (timezone.toLowerCase() === "local") return "local"
	try {
		new Intl.DateTimeFormat("en-GB", { timeZone: timezone }).format(0)
		return timezone
	} catch {
		return undefined
	}
}

export interface ReviewConfig {
	/** Config-keyed custom lenses; invalid entries retain their validation error for --lens selection. */
	lenses: Record<string, CustomReviewLensConfigEntry>
	/** Structural errors that cannot be attributed to one lens key. */
	errors: string[]
}

export interface KimchiConfig {
	apiKey: string
	agentConfigDir: string
	/** KIMCHI_REGION → global config → DEFAULT_REGION; unknown values count as unset. */
	region: RegionId
	/**
	 * Self-hosted endpoints (global config selfHostedEndpoints; invalid values
	 * count as unset): the api, console, and llm origins as advertised by the
	 * install's discovery document (see src/self-hosted-discovery.ts — the
	 * only self-hosted flow).
	 * Account-level like `region`, so only the global config may set it.
	 * Only consulted when `region` is "self-hosted" — kept stored when
	 * switching away, so a switch back offers it as the login default.
	 */
	selfHostedEndpoints: SelfHostedEndpoints | undefined
	/** KIMCHI_BASE_URL env → project config → global config → the region's OpenAI base (this one includes the /openai/v1 path; a config-file custom value is stored as written). */
	llmEndpoint: string
	/**
	 * The user-configured LLM gateway base, undefined if not explicitly set.
	 * Always a base WITHOUT a path suffix — KIMCHI_BASE_URL stores it bare
	 * and the login flow stores `llmBaseUrl` — consumers append the path
	 * themselves via chatCompletionsApi/anthropicMessagesApi (see
	 * updateModelsConfig in src/models.ts and the login extension).
	 */
	customLlmEndpoint: string | undefined
	/** @deprecated Parsed only so upgrades can identify obsolete MCP configuration. */
	maxToolResultChars: number
	/** @deprecated Parsed only so upgrades can identify obsolete MCP configuration. */
	mcpSearchLimit: number
	/** @deprecated Parsed only so upgrades can identify obsolete MCP configuration. */
	mcpSearch: SearchStrategyConfig
	skillPaths?: string[]
	migrationState?: MigrationState
	onboarding: OnboardingConfig
	deviceId: string
	/** Memory embedding overrides — model and vector dimensions (see docs/memory-extension.md). */
	memoryEmbedding?: { model?: string; dims?: number }
	memoryExtraction?: { model?: string }
	tui?: TuiConfig
	/**
	 * Pinned reply language (e.g. "ko", "Korean", "fr"). When set, the system
	 * prompt tells the model to always answer in this language instead of
	 * mirroring the user's. Project config wins over global. Unset = mirror
	 * the user's language (see src/extensions/prompt-construction/system-prompt.ts).
	 */
	language?: string
	/** Custom review lenses from global and trusted project config. Project entries win by key. */
	review?: ReviewConfig
}

/** Longest accepted `language` value — a name or code, never a paragraph of instructions. */
export const MAX_LANGUAGE_SETTING_LENGTH = 40

/** Sentinel accepted by `kimchi config set language` and `/language` to unpin (mirror the user). */
export const LANGUAGE_AUTO = "auto"

/**
 * Characters a `language` value may contain: letters (any script) with their
 * combining marks, plain spaces, hyphens, apostrophes and parentheses \u2014 enough
 * for "ko", "zh-Hant", "pt-BR", "Brazilian Portuguese", "Portugu\u00eas (Brasil)",
 * "\ud55c\uad6d\uc5b4". Everything else (digits, punctuation, `<`/`>`, control bytes,
 * Unicode separators, bidi controls) is rejected: the value is interpolated
 * into the system prompt and the per-request reminder, and a trusted project
 * config can be attacker-authored, so an allowlist beats a denylist here.
 */
const LANGUAGE_SETTING_ALLOWED = /^[\p{L}\p{M} '()-]+$/u

/**
 * Validate a `language` setting value: trimmed, single-line, non-empty, at most
 * MAX_LANGUAGE_SETTING_LENGTH chars, drawn from LANGUAGE_SETTING_ALLOWED.
 * Returns undefined for anything else so an invalid config value falls back
 * to "mirror the user's language" instead of injecting text into the prompt.
 */
export function normalizeLanguageSetting(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined
	const value = raw.trim().replace(/ {2,}/g, " ")
	if (value.length === 0 || value.length > MAX_LANGUAGE_SETTING_LENGTH) return undefined
	if (!LANGUAGE_SETTING_ALLOWED.test(value)) return undefined
	// "auto" (any case) is the explicit unpin sentinel, on every surface — the
	// CLI, `/language`, and a hand-edited config file alike.
	if (value.toLowerCase() === LANGUAGE_AUTO) return LANGUAGE_AUTO
	return value
}

/**
 * Effective pinned language from the project (trusted) and global values.
 * Project wins, and an explicit project `"auto"` unpins a global pin — the
 * sentinel is resolved here, after precedence, so it never reaches the prompt.
 */
export function resolvePinnedLanguage(project: string | undefined, global: string | undefined): string | undefined {
	const language = project ?? global
	return language === LANGUAGE_AUTO ? undefined : language
}

/**
 * Resolve the API key the same way loadConfig does — environment variable,
 * then the trusted project .kimchi/config.json, then the global config —
 * without loadConfig's migration or re-login side effects. Used by
 * pre-session platform calls such as the org-policy fetch.
 */
export function resolveEffectiveApiKey(cwd: string = process.cwd()): string | undefined {
	const env = getEnvironmentApiKey()
	if (env) return env
	if (isProjectScopeAllowed(cwd)) {
		const project = readApiKeyFromConfigFile(resolve(cwd, ".kimchi", "config.json"))
		if (project) return project
	}
	return readApiKeyFromConfigFile()
}

/**
 * Read the Cast AI API key from the kimchi CLI config file.
 * Returns undefined if the file doesn't exist or the field is missing.
 */
export function readApiKeyFromConfigFile(configPath: string = KIMCHI_CONFIG_PATH): string | undefined {
	const permWarning = checkConfigFilePermissions(configPath)
	if (permWarning) console.warn(permWarning)
	try {
		const raw = readFileSync(configPath, "utf-8")
		const parsed = JSON.parse(raw)

		if (typeof parsed.apiKey === "string" && parsed.apiKey.length > 0) {
			return parsed.apiKey
		}
		if (typeof parsed.api_key === "string" && parsed.api_key.length > 0) {
			return parsed.api_key
		}
		return undefined
	} catch {
		return undefined
	}
}

function parseReviewConfig(value: unknown, source: CustomReviewLensSource): ReviewConfig | undefined {
	if (value === undefined) return undefined
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return { lenses: {}, errors: [`${source} config review must be an object.`] }
	}
	const raw = value as Record<string, unknown>
	const errors = Object.keys(raw)
		.filter((field) => field !== "lenses")
		.map((field) => `${source} config review has unknown field ${JSON.stringify(field)}.`)
	if (raw.lenses === undefined) return errors.length ? { lenses: {}, errors } : undefined
	if (raw.lenses === null || typeof raw.lenses !== "object" || Array.isArray(raw.lenses)) {
		errors.push(`${source} config review.lenses must be an object keyed by lens ID.`)
		return { lenses: {}, errors }
	}
	const reservedIds = REVIEW_LENSES.map((lens) => lens.id)
	const lenses = Object.fromEntries(
		Object.entries(raw.lenses).map(([id, entry]) => [
			id,
			parseCustomReviewLensConfigEntry(id, entry, source, reservedIds),
		]),
	)
	return { lenses, errors }
}

function readConfigExtras(
	configPath: string,
	source: CustomReviewLensSource = "global",
): {
	apiKey?: string
	llmEndpoint?: string
	region?: RegionId
	selfHostedEndpoints?: SelfHostedEndpoints
	maxToolResultChars?: number
	mcpSearchLimit?: number
	mcpSearch?: Partial<SearchStrategyConfig>
	skillPaths?: string[]
	migrationState?: MigrationState
	onboarding?: OnboardingConfig
	preferences?: PreferencesConfig
	deviceId?: string
	memoryEmbedding?: { model?: string; dims?: number }
	memoryExtraction?: { model?: string }
	tui?: TuiConfig
	language?: string
	review?: ReviewConfig
} {
	try {
		const raw = readFileSync(configPath, "utf-8")
		const parsed = JSON.parse(raw)
		const maxToolResultChars =
			typeof parsed.maxToolResultChars === "number" && parsed.maxToolResultChars > 0
				? parsed.maxToolResultChars
				: undefined
		const mcpSearchLimit =
			typeof parsed.mcpSearchLimit === "number" && parsed.mcpSearchLimit > 0 ? parsed.mcpSearchLimit : undefined
		let mcpSearch: Partial<SearchStrategyConfig> | undefined
		const s = parsed.mcpSearch
		if (s && typeof s === "object") {
			mcpSearch = {
				...(s.strategy === "bm25" || s.strategy === "regex" ? { strategy: s.strategy } : {}),
				...(typeof s.bm25K1 === "number" ? { bm25K1: s.bm25K1 } : {}),
				...(typeof s.bm25B === "number" ? { bm25B: s.bm25B } : {}),
				...(s.fieldWeights && typeof s.fieldWeights === "object"
					? {
							fieldWeights: {
								name:
									typeof s.fieldWeights.name === "number"
										? s.fieldWeights.name
										: SEARCH_STRATEGY_DEFAULTS.fieldWeights.name,
								description:
									typeof s.fieldWeights.description === "number"
										? s.fieldWeights.description
										: SEARCH_STRATEGY_DEFAULTS.fieldWeights.description,
								schemaKey:
									typeof s.fieldWeights.schemaKey === "number"
										? s.fieldWeights.schemaKey
										: SEARCH_STRATEGY_DEFAULTS.fieldWeights.schemaKey,
							},
						}
					: {}),
			}
		}
		const skillPaths =
			Array.isArray(parsed.skillPaths) && parsed.skillPaths.every((p: unknown) => typeof p === "string")
				? (parsed.skillPaths as string[])
				: undefined
		const migrationState =
			parsed.migrationState === "done" || parsed.migrationState === "skip-forever"
				? (parsed.migrationState as MigrationState)
				: undefined
		const onboarding = parseOnboardingConfig(parsed.onboarding)
		const preferences = parsePreferencesConfig(parsed.preferences)
		// Read apiKey (prefer camelCase, fall back to snake_case)
		let apiKey: string | undefined
		if (typeof parsed.apiKey === "string" && parsed.apiKey.length > 0) {
			apiKey = parsed.apiKey
		} else if (typeof parsed.api_key === "string" && parsed.api_key.length > 0) {
			apiKey = parsed.api_key
		}

		// Read llmEndpoint
		const llmEndpoint =
			typeof parsed.llmEndpoint === "string" && parsed.llmEndpoint.length > 0 ? parsed.llmEndpoint : undefined

		// Read region — an unknown value is treated as unset, not an error.
		const region = isRegionId(parsed.region) ? parsed.region : undefined

		// Read selfHostedEndpoints — the bases persisted at login, from the
		// discovery document or derived from a single base URL (account-level
		// like region, global config only). Every key must be a valid http(s)
		// URL; anything else counts as unset so a hand-edited value fails fast
		// with the actionable login error instead of producing broken
		// endpoints. The legacy selfHostedUrl key is no longer read — it was
		// never used outside experimental builds.
		const selfHostedEndpoints = normalizeSelfHostedEndpoints(parsed.selfHostedEndpoints)

		// Read deviceId (camelCase, then snake_case for backwards compat)
		const deviceId =
			(typeof parsed.deviceId === "string" && parsed.deviceId.length > 0 && parsed.deviceId) ||
			(typeof parsed.device_id === "string" && parsed.device_id.length > 0 && parsed.device_id) ||
			undefined

		// Read memory embedding overrides — model + vector dimensions.
		// Invalid parts are ignored (fall back to defaults), matching the
		// mcpSearch parse conventions.
		let memoryEmbedding: { model?: string; dims?: number } | undefined
		const me = parsed.memoryEmbedding
		if (me && typeof me === "object") {
			const model = typeof me.model === "string" && me.model.length > 0 ? me.model : undefined
			const dims = typeof me.dims === "number" && Number.isInteger(me.dims) && me.dims > 0 ? me.dims : undefined
			if (model !== undefined || dims !== undefined) {
				memoryEmbedding = {
					...(model !== undefined ? { model } : {}),
					...(dims !== undefined ? { dims } : {}),
				}
			}
		}

		// Read memory extraction model override — same parse conventions.
		let memoryExtraction: { model?: string } | undefined
		const mx = parsed.memoryExtraction
		if (mx && typeof mx === "object" && typeof mx.model === "string" && mx.model.length > 0) {
			memoryExtraction = { model: mx.model }
		}

		// Read TUI config. Invalid values are ignored, matching the other
		// optional config parse conventions. Fractional wheel values pass through
		// here — the pi-tui clamp floors them. Timestamps default to off and an
		// absent/invalid timezone resolves to the system zone at render time.
		let tui: TuiConfig | undefined
		const tc = parsed.tui
		if (tc && typeof tc === "object") {
			const wheelScrollLines =
				typeof tc.wheelScrollLines === "number" && Number.isFinite(tc.wheelScrollLines) && tc.wheelScrollLines >= 1
					? tc.wheelScrollLines
					: undefined
			const timestamps = typeof tc.timestamps === "boolean" ? tc.timestamps : undefined
			const timezone = normalizeTuiTimezone(tc.timezone)
			if (wheelScrollLines !== undefined || timestamps !== undefined || timezone !== undefined) {
				tui = {
					...(wheelScrollLines !== undefined ? { wheelScrollLines } : {}),
					...(timestamps !== undefined ? { timestamps } : {}),
					...(timezone !== undefined ? { timezone } : {}),
				}
			}
		}

		// Pinned reply language. Invalid values (non-string, empty, multi-line,
		// over-long) are ignored so the prompt falls back to mirroring the user.
		const language = normalizeLanguageSetting(parsed.language)
		const review = parseReviewConfig(parsed.review, source)

		return {
			apiKey,
			llmEndpoint,
			region,
			selfHostedEndpoints,
			maxToolResultChars,
			mcpSearchLimit,
			mcpSearch,
			skillPaths,
			migrationState,
			onboarding,
			deviceId,
			preferences,
			memoryEmbedding,
			memoryExtraction,
			tui,
			language,
			review,
		}
	} catch {
		return {}
	}
}

/**
 * Check if the config file has group/world-readable permission bits.
 * Returns a warning string if the file is too permissive (mode allows
 * group or world access), or undefined if the file doesn't exist or is
 * owner-only (0600 or stricter). Used by loadConfig and
 * readApiKeyFromConfigFile to warn users when their API key is exposed.
 *
 * Skipped on Windows: Node reports POSIX mode bits (typically 0666) that
 * don't reflect the actual ACLs, and `chmod` isn't a native command, so
 * the warning would be meaningless noise. Windows files under the user
 * profile are already protected by directory ACLs.
 */
// Paths whose permission warning has already been emitted this process.
// loadConfig() is uncached by design (post-trust config adoption depends on
// fresh reads), and the lazy configuredSkillPaths getter re-invokes it on every
// resources_discover event — without warn-once, a chmod-644 config would print
// the same warning per event. This is process-lifetime log hygiene, not
// per-session state.
const configPermissionWarnedPaths = new Set<string>()

export function checkConfigFilePermissions(configPath: string): string | undefined {
	if (process.platform === "win32") return undefined

	try {
		const stat = statSync(configPath)
		if ((stat.mode & 0o077) !== 0 && !configPermissionWarnedPaths.has(configPath)) {
			configPermissionWarnedPaths.add(configPath)
			const mode = (stat.mode & 0o777).toString(8)
			return `Warning: ${configPath} is group/world-readable (mode ${mode}). Run \`chmod 600 ${configPath}\` to restrict access to your API key.`
		}
	} catch {
		// File doesn't exist or is inaccessible — not a perm warning
	}
	return undefined
}

function readConfigObject(configPath: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(readFileSync(configPath, "utf-8"))
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>
		}
	} catch {
		// file missing or invalid
	}
	return undefined
}

function parseOnboardingConfig(value: unknown): OnboardingConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
	const raw = value as Record<string, unknown>
	const sessionModeWizardSeenAt =
		typeof raw.sessionModeWizardSeenAt === "string" && raw.sessionModeWizardSeenAt.length > 0
			? raw.sessionModeWizardSeenAt
			: undefined
	const tmuxKeyboardWarningSeenAt =
		typeof raw.tmuxKeyboardWarningSeenAt === "string" && raw.tmuxKeyboardWarningSeenAt.length > 0
			? raw.tmuxKeyboardWarningSeenAt
			: undefined
	const tmuxKeyboardWarningSeenText =
		typeof raw.tmuxKeyboardWarningSeenText === "string" && raw.tmuxKeyboardWarningSeenText.length > 0
			? raw.tmuxKeyboardWarningSeenText
			: undefined
	const hideSessionModeDialog = typeof raw.hideSessionModeDialog === "boolean" ? raw.hideSessionModeDialog : undefined
	const studioOnboardingSeenAt =
		typeof raw.studioOnboardingSeenAt === "string" && raw.studioOnboardingSeenAt.length > 0
			? raw.studioOnboardingSeenAt
			: undefined
	const claudeCodeInstructionsNoticeSeenAt =
		typeof raw.claudeCodeInstructionsNoticeSeenAt === "string" && raw.claudeCodeInstructionsNoticeSeenAt.length > 0
			? raw.claudeCodeInstructionsNoticeSeenAt
			: undefined

	return {
		...(sessionModeWizardSeenAt ? { sessionModeWizardSeenAt } : {}),
		...(tmuxKeyboardWarningSeenAt ? { tmuxKeyboardWarningSeenAt } : {}),
		...(tmuxKeyboardWarningSeenText ? { tmuxKeyboardWarningSeenText } : {}),
		...(hideSessionModeDialog !== undefined ? { hideSessionModeDialog } : {}),
		...(studioOnboardingSeenAt ? { studioOnboardingSeenAt } : {}),
		...(claudeCodeInstructionsNoticeSeenAt ? { claudeCodeInstructionsNoticeSeenAt } : {}),
	}
}

function parsePreferencesConfig(value: unknown): PreferencesConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
	const raw = value as Record<string, unknown>
	const hideTips = typeof raw.hideTips === "boolean" ? raw.hideTips : undefined

	return {
		...(hideTips !== undefined ? { hideTips } : {}),
	}
}

function effectiveRegion(fileRegion: unknown): RegionId {
	const envRegion = process.env[REGION_ENV]
	if (isRegionId(envRegion)) return envRegion
	return isRegionId(fileRegion) ? fileRegion : DEFAULT_REGION
}

/**
 * Read telemetry configuration from config.json without requiring an API key.
 * Safe to call before authentication is set up.
 *
 * Telemetry is enabled by default unless explicitly disabled. It can be disabled by:
 *   - KIMCHI_TELEMETRY_ENABLED env var set to a falsy value (0/false), or
 *   - config.json has telemetry.enabled = false
 *
 * Auth header resolution order:
 *   1. telemetry.headers in config.json (explicit override)
 *   2. KIMCHI_API_KEY env var → Authorization: Bearer <key>
 *   3. api_key in config.json → Authorization: Bearer <key>
 */
export function readTelemetryConfig(configPath?: string): TelemetryConfig {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	const envEnabled = process.env.KIMCHI_TELEMETRY_ENABLED
	let fileEnabled: boolean | undefined
	let fileConsentVersion: string | undefined
	let fileEndpoint: string | undefined
	let fileMetricsEndpoint: string | undefined
	let fileHeaders: Record<string, string> | undefined
	let fileRegion: unknown
	let selfHostedEndpointsFromFile: SelfHostedEndpoints | undefined

	try {
		const raw = readFileSync(path, "utf-8")
		const parsed = JSON.parse(raw)
		fileRegion = parsed.region
		selfHostedEndpointsFromFile = normalizeSelfHostedEndpoints(parsed.selfHostedEndpoints)
		const t = parsed.telemetry
		if (t && typeof t === "object") {
			if (typeof t.enabled === "boolean") fileEnabled = t.enabled
			if (typeof t.consentVersion === "string") fileConsentVersion = t.consentVersion
			if (typeof t.endpoint === "string" && t.endpoint.length > 0) fileEndpoint = t.endpoint
			if (typeof t.metricsEndpoint === "string" && t.metricsEndpoint.length > 0) fileMetricsEndpoint = t.metricsEndpoint
			if (t.headers && typeof t.headers === "object" && !Array.isArray(t.headers)) {
				fileHeaders = t.headers as Record<string, string>
			}
		}
	} catch {
		// missing or invalid config — use defaults
	}

	// Resolve auth headers: explicit config override takes priority, then API key
	let headers: Record<string, string>
	const apiKey = getEnvironmentApiKey() ?? readApiKeyFromConfigFile(path)
	if (fileHeaders) {
		headers = fileHeaders
	} else {
		headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
	}

	// Enabled by default; explicit config/env overrides either way
	const defaultEnabled = true
	const enabled =
		envEnabled !== undefined ? envEnabled !== "0" && envEnabled !== "false" : (fileEnabled ?? defaultEnabled)

	// Explicit telemetry.* config wins over the region defaults.
	const regionId = effectiveRegion(fileRegion)
	// Self-hosted telemetry URLs follow the same resolution as every other
	// endpoint: the env base (derived) when set, else the stored endpoints.
	// Without either, the placeholder entry's empty URLs make telemetry sends
	// fail (best-effort, like an unreachable host); endpoint resolution fails
	// fast elsewhere with the actionable error.
	const selfHostedEndpoints = selfHostedEndpointsFromFile
	const region = regionOrPlaceholder(regionId, selfHostedEndpoints)

	// Always inject a User-Agent so telemetry is traceable on the server side.
	const hasUserAgent = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")
	if (!hasUserAgent) {
		headers["User-Agent"] = `kimchi/${getVersion()}`
	}

	return {
		enabled,
		consentVersion: fileConsentVersion,
		endpoint: fileEndpoint ?? telemetryLogsUrl(region),
		metricsEndpoint: fileMetricsEndpoint ?? telemetryMetricsUrl(region),
		headers,
		apiKey: apiKey ?? "",
	}
}

/**
 * Read the project .kimchi/config.json extras, surfacing its permission
 * warning the same way the global read does. Only called when the project is
 * trusted (see loadConfig).
 */
function readProjectConfigExtras(projectPath: string): ReturnType<typeof readConfigExtras> {
	const projectPermWarning = checkConfigFilePermissions(projectPath)
	if (projectPermWarning) console.warn(projectPermWarning)
	return readConfigExtras(projectPath, "project")
}

/**
 * Load the kimchi configuration.
 *
 * Config precedence (highest to lowest):
 *   1. KIMCHI_API_KEY environment variable (highest precedence)
 *   2. Project .kimchi/config.json (if cwd provided — gated on project trust,
 *      see below)
 *   3. Global ~/.config/kimchi/config.json
 *
 * llmEndpoint follows the same shape with one more tier on top:
 * KIMCHI_BASE_URL environment variable (gateway base) > project config > global config.
 *
 * The project tier is gated on project trust (src/project-scope-trust.ts):
 * while the session cwd is untrusted, .kimchi/config.json is not read at
 * all, so a cloned repo cannot set the LLM endpoint, API key, skill paths,
 * search behavior, or custom review lenses until the folder is trusted.
 * Passing includeProject: false skips that tier even when trusted; manifest
 * reviews use it so only global custom lenses are eligible.
 *
 * For mcpSearch, a shallow merge is performed: project config overrides
 * individual keys, but global fills in any missing keys. Custom review lenses
 * merge by config key. For all other fields, project config completely replaces global.
 *
 * Returns `apiKey: ""` when no API key is present in the environment or config.
 */
export function loadConfig(options?: { configPath?: string; cwd?: string; includeProject?: boolean }): KimchiConfig {
	// Read global config
	const globalConfigPath = options?.configPath ?? KIMCHI_CONFIG_PATH
	const globalPermWarning = checkConfigFilePermissions(globalConfigPath)
	if (globalPermWarning) console.warn(globalPermWarning)
	const globalExtras = readConfigExtras(globalConfigPath)

	// Read project-level config — only when the project is trusted. An
	// untrusted repo must not influence the endpoint, API key, skill paths, or
	// anything else the harness acts on.
	const projectCwd = options?.cwd ?? process.cwd()
	const projectPath = resolve(projectCwd, ".kimchi", "config.json")
	const projectExtras =
		options?.includeProject !== false && isProjectScopeAllowed(projectCwd) ? readProjectConfigExtras(projectPath) : {}

	// Merge: project wins for scalars and same-key review lenses; shallow merge for mcpSearch.
	const extras = {
		apiKey: projectExtras.apiKey ?? globalExtras.apiKey,
		llmEndpoint: projectExtras.llmEndpoint ?? globalExtras.llmEndpoint,
		maxToolResultChars: projectExtras.maxToolResultChars ?? globalExtras.maxToolResultChars,
		mcpSearchLimit: projectExtras.mcpSearchLimit ?? globalExtras.mcpSearchLimit,
		mcpSearch: { ...globalExtras.mcpSearch, ...projectExtras.mcpSearch },
		skillPaths: projectExtras.skillPaths ?? globalExtras.skillPaths,
		migrationState: projectExtras.migrationState ?? globalExtras.migrationState,
		onboarding: globalExtras.onboarding,
		deviceId: projectExtras.deviceId ?? globalExtras.deviceId,
		memoryEmbedding: projectExtras.memoryEmbedding ?? globalExtras.memoryEmbedding,
		memoryExtraction: projectExtras.memoryExtraction ?? globalExtras.memoryExtraction,
		tui: projectExtras.tui ?? globalExtras.tui,
		language: resolvePinnedLanguage(projectExtras.language, globalExtras.language),
		review:
			globalExtras.review === undefined && projectExtras.review === undefined
				? undefined
				: {
						lenses: { ...globalExtras.review?.lenses, ...projectExtras.review?.lenses },
						errors: [...(globalExtras.review?.errors ?? []), ...(projectExtras.review?.errors ?? [])],
					},
	}

	// Region is account-level, so only the global config may set it.
	const region = effectiveRegion(globalExtras.region)

	// The self-hosted endpoints are region config: account-level (global
	// config only), stored by the login that ran endpoint discovery.
	const selfHostedEndpoints = globalExtras.selfHostedEndpoints

	// KIMCHI_BASE_URL repoints the whole LLM gateway (chat, router,
	// search, anthropic base) and outranks any configured llmEndpoint,
	// matching the KIMCHI_API_KEY env-wins rule.
	const envLlmBaseUrl = environmentLlmBaseUrl()
	const gateway = withLlmBaseUrl(regionOrPlaceholder(region, selfHostedEndpoints))

	return {
		apiKey: getEnvironmentApiKey() || extras.apiKey || "",
		agentConfigDir: getAgentConfigDir(),
		region,
		selfHostedEndpoints,
		llmEndpoint: envLlmBaseUrl ? openAiBaseUrl(gateway) : (extras.llmEndpoint ?? openAiBaseUrl(gateway)),
		customLlmEndpoint: envLlmBaseUrl ?? extras.llmEndpoint,
		maxToolResultChars: extras.maxToolResultChars ?? 10_000,
		mcpSearchLimit: extras.mcpSearchLimit ?? 5,
		mcpSearch: { ...SEARCH_STRATEGY_DEFAULTS, ...extras.mcpSearch },
		skillPaths: extras.skillPaths,
		migrationState: extras.migrationState,
		onboarding: extras.onboarding ?? {},
		deviceId: extras.deviceId ?? "",
		memoryEmbedding: extras.memoryEmbedding,
		memoryExtraction: extras.memoryExtraction,
		tui: extras.tui,
		language: extras.language,
		review: extras.review,
	}
}

/**
 * Map Kimchi's `tui.wheelScrollLines` onto pi's native settings.json key
 * `fullscreenWheelScrollLines` (upstream pi-tui 1.2 WheelScrollAccelerator;
 * "auto" default). Runs as part of the startup settings.json seeding in
 * cli.ts. Kimchi config wins over pi settings when set — the config key is
 * the canonical Kimchi surface (`kimchi config set tui.wheelScrollLines`).
 * Returns true when the settings record changed.
 */
export function syncWheelScrollToPiSettings(settings: Record<string, unknown>, config: KimchiConfig): boolean {
	const lines = config.tui?.wheelScrollLines
	if (lines === undefined) return false
	if (settings.fullscreenWheelScrollLines === lines) return false
	settings.fullscreenWheelScrollLines = lines
	return true
}

export interface ResolvedEndpoints extends RegionEndpoints {
	/** KIMCHI_BASE_URL env → project config → global config → the region's OpenAI base. */
	llmEndpoint: string
}

/**
 * Resolve every external endpoint the CLI talks to from the configured region.
 * Overrides: KIMCHI_WEB_APP_URL → webAppUrl, KIMCHI_REMOTE_ENDPOINT → platformApiUrl,
 * KIMCHI_BASE_URL → every llmBaseUrl-derived endpoint (chat, router, search).
 */
// The no-options resolution feeds render-time getters (billing links,
// login URLs) that run on every streaming render — memoize the loadConfig()
// disk read instead of re-reading and re-parsing the config files each call.
// Explicit-options callers stay uncached. The cache key covers KIMCHI_REGION
// and the global config stat, so out-of-process logins are picked up too.
let resolvedEndpointsConfigCache: { cfg: KimchiConfig; stamp: string } | undefined

function globalConfigStamp(): string {
	const env = `${process.env[REGION_ENV]}:${environmentLlmBaseUrl() ?? ""}`
	try {
		const st = statSync(KIMCHI_CONFIG_PATH)
		return `${env}:${st.mtimeMs}:${st.size}`
	} catch {
		return `${env}:missing`
	}
}

/** Drop the memoized config used by the default resolveEndpoints() path. */
export function invalidateResolvedEndpoints(): void {
	resolvedEndpointsConfigCache = undefined
}

/** Test-only: re-arm the one-time invalid KIMCHI_BASE_URL warning (module state that tests must not leak between cases). */
export function resetInvalidLlmBaseUrlWarningForTests(): void {
	warnedInvalidLlmBaseUrl = false
}

export function resolveEndpoints(options?: {
	configPath?: string
	cwd?: string
	/** A configuration the caller already loaded for the same options, so it is not read again. */
	config?: KimchiConfig
}): ResolvedEndpoints {
	let cfg: KimchiConfig
	if (options) {
		cfg = options.config ?? loadConfig(options)
	} else {
		const stamp = globalConfigStamp()
		if (resolvedEndpointsConfigCache?.stamp !== stamp) {
			resolvedEndpointsConfigCache = { cfg: loadConfig(), stamp }
		}
		cfg = resolvedEndpointsConfigCache.cfg
	}
	return {
		...endpointsForRegion(cfg.region, { endpoints: cfg.selfHostedEndpoints }),
		llmEndpoint: cfg.llmEndpoint,
	}
}

let warnedInvalidLlmBaseUrl = false

/** True for parseable absolute http(s) URLs — https:, ftp://host, "not a url" etc. all fail. */
function isValidHttpUrl(value: string): boolean {
	try {
		return /^https?:$/.test(new URL(value).protocol)
	} catch {
		return false
	}
}

/**
 * KIMCHI_BASE_URL env override: replaces the region's LLM gateway base.
 * Blank and trailing slashes are trimmed; a malformed value (e.g. "https://")
 * counts as unset and warns once, like an invalid KIMCHI_REGION — the harness
 * keeps running on the configured region instead of failing far away with an
 * opaque connection error.
 */
function environmentLlmBaseUrl(): string | undefined {
	const raw = process.env.KIMCHI_BASE_URL?.trim()
	if (!raw) return undefined
	const trimmed = raw.replace(/\/+$/, "")
	if (isValidHttpUrl(trimmed)) return trimmed
	if (!warnedInvalidLlmBaseUrl) {
		warnedInvalidLlmBaseUrl = true
		console.warn(
			`Ignoring invalid KIMCHI_BASE_URL="${raw}" (expected an http(s) URL, e.g. https://llm.example.com). Using the configured region's endpoints instead.`,
		)
	}
	return undefined
}

/** The region with the env gateway base applied, for deriving every llmBaseUrl-based endpoint. */
function withLlmBaseUrl(region: KimchiRegion): KimchiRegion {
	const base = environmentLlmBaseUrl()
	return base ? { ...region, llmBaseUrl: base } : region
}

/**
 * The self-hosted endpoints a bare `endpointsForRegion("self-hosted")` call
 * resolves: the global config's selfHostedEndpoints, stored by the login
 * that ran endpoint discovery (there is no env override — the endpoints
 * cannot be derived from a URL, only the install's document knows them).
 * Exported for callers that persist what they resolved (ACP authenticate()).
 */
export function resolveSelfHostedEndpoints(): SelfHostedEndpoints | undefined {
	return readConfigExtras(KIMCHI_CONFIG_PATH).selfHostedEndpoints
}

/**
 * The KimchiRegion for a region id, without the endpoint fail-fast: a
 * self-hosted region with stored endpoints is built via
 * discoveredSelfHostedRegion; anything else falls back to the REGIONS entry
 * (the self-hosted placeholder when no endpoints are configured). Used by
 * loadConfig/telemetry, which must keep working in the broken state so
 * `kimchi config region` can show it and `kimchi login` can fix it.
 */
function regionOrPlaceholder(region: RegionId, selfHostedEndpoints?: SelfHostedEndpoints): KimchiRegion {
	if (region !== "self-hosted") return REGIONS[region]
	return selfHostedEndpoints ? discoveredSelfHostedRegion(selfHostedEndpoints) : REGIONS[region]
}

/**
 * Clear, actionable error for a self-hosted region without endpoints. Never
 * silently fall back to another region's endpoints — a wrong-region request
 * with a valid-looking key is far harder to diagnose than this error.
 */
function missingSelfHostedBaseUrlError(): Error {
	return new Error(
		`Region "self-hosted" is selected but no console URL is configured. Run "kimchi login <console-url>" to discover the install's endpoints and store them.`,
	)
}

/**

 * Endpoints of a given region, with the same env overrides as resolveEndpoints().
 *
 * This and resolveEndpoints() are the only sanctioned entry points for region
 * endpoints — the low-level helpers in src/regions.ts bypass the env overrides
 * (see the note there). loadConfig() applies the same overrides to llmEndpoint.
 *
 * Self-hosted regions resolve from `options.endpoints` (fresh from the login
 * flow) or the global config's stored endpoints. A self-hosted region with no
 * resolvable endpoints throws
 * (see missingSelfHostedBaseUrlError) instead of silently falling back to
 * another region's endpoints.
 */
export function endpointsForRegion(region: RegionId, options?: { endpoints?: SelfHostedEndpoints }): RegionEndpoints {
	let resolved: KimchiRegion
	if (region === "self-hosted") {
		// Precedence: an explicit fresh `endpoints` from the login flow wins;
		// without one, the stored endpoints resolve (see
		// resolveSelfHostedEndpoints).
		const endpoints = options?.endpoints ?? resolveSelfHostedEndpoints()
		if (!endpoints) throw missingSelfHostedBaseUrlError()
		resolved = discoveredSelfHostedRegion(endpoints)
	} else {
		resolved = REGIONS[region]
	}
	const endpoints = regionEndpoints(withLlmBaseUrl(resolved))
	return {
		...endpoints,
		webAppUrl: process.env.KIMCHI_WEB_APP_URL ?? endpoints.webAppUrl,
		platformApiUrl: process.env.KIMCHI_REMOTE_ENDPOINT ?? endpoints.platformApiUrl,
	}
}

export type LegacyMcpConfigKey = "maxToolResultChars" | "mcpSearchLimit" | "mcpSearch"

/** Return only legacy MCP keys the user actually persisted, excluding defaults. */
export function getConfiguredLegacyMcpKeys(options?: { configPath?: string; cwd?: string }): LegacyMcpConfigKey[] {
	const globalConfigPath = options?.configPath ?? KIMCHI_CONFIG_PATH
	const projectConfigPath = resolve(options?.cwd ?? process.cwd(), ".kimchi", "config.json")
	const sources = [readConfigExtras(globalConfigPath), readConfigExtras(projectConfigPath)]
	const configured = new Set<LegacyMcpConfigKey>()
	for (const source of sources) {
		if (source.maxToolResultChars !== undefined) configured.add("maxToolResultChars")
		if (source.mcpSearchLimit !== undefined) configured.add("mcpSearchLimit")
		if (source.mcpSearch !== undefined && Object.keys(source.mcpSearch).length > 0) configured.add("mcpSearch")
	}
	return [...configured]
}

/**
 * Read the API key persisted in config files, ignoring KIMCHI_API_KEY.
 * Project config (trusted projects only) takes precedence over global — the
 * same ordering loadConfig applies before the env override is merged in.
 */
export function getSavedApiKey(): string | undefined {
	return (
		(isProjectScopeAllowed()
			? readApiKeyFromConfigFile(resolve(process.cwd(), ".kimchi", "config.json"))
			: undefined) ?? readApiKeyFromConfigFile()
	)
}

/** Explain an environment override without exposing either credential. */
export function getApiKeyMismatchWarning(savedKey = getSavedApiKey()): string | undefined {
	const envKey = getEnvironmentApiKey()
	if (!envKey || !savedKey || envKey === savedKey) return undefined
	return "KIMCHI_API_KEY in your environment differs from your saved key in config. Using the environment key."
}

export function getAgentConfigDir(): string {
	return process.env.KIMCHI_CODING_AGENT_DIR || defaultAgentDir()
}

function updateConfigFile(
	configPath: string,
	update: (raw: Record<string, unknown>) => void,
	options?: { createIfMissing?: boolean; strictJson?: boolean },
): void {
	const raw = options?.strictJson ? readJson(configPath) : readConfigObject(configPath)
	if (!raw && options?.createIfMissing === false) return
	const next = raw ?? {}
	update(next)
	writeJson(configPath, next)
}

function writeConfigField(key: string, value: unknown, configPath: string): void {
	updateConfigFile(configPath, (raw) => {
		raw[key] = value
	})
}

type ModelThinkingLevelDefaults = Record<string, string>

function parseModelThinkingLevelDefaults(value: unknown): ModelThinkingLevelDefaults {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {}
	const defaults: ModelThinkingLevelDefaults = Object.create(null)
	for (const [modelId, thinkingLevel] of Object.entries(value)) {
		if (modelId.length > 0 && typeof thinkingLevel === "string") defaults[modelId] = thinkingLevel
	}
	return defaults
}

/** Read flat concrete-model defaults without rewriting existing configuration. */
export function readModelThinkingLevelDefaults(configPath: string = KIMCHI_CONFIG_PATH): ModelThinkingLevelDefaults {
	return parseModelThinkingLevelDefaults(readConfigObject(configPath)?.modelEffortDefaults)
}

export function writeModelThinkingLevelDefault(
	modelId: string,
	thinkingLevel: string,
	configPath: string = KIMCHI_CONFIG_PATH,
): void {
	updateConfigFile(configPath, (raw) => {
		const defaults = parseModelThinkingLevelDefaults(raw.modelEffortDefaults)
		defaults[modelId] = thinkingLevel
		raw.modelEffortDefaults = defaults
	})
}

function updateOnboardingConfig(configPath: string, update: (onboarding: Record<string, unknown>) => void): void {
	updateConfigFile(configPath, (raw) => {
		const onboarding =
			raw.onboarding && typeof raw.onboarding === "object" && !Array.isArray(raw.onboarding)
				? { ...(raw.onboarding as Record<string, unknown>) }
				: {}
		update(onboarding)
		raw.onboarding = onboarding
	})
}

function readSurveyConfig(surveyId: string, configPath: string): SurveyConfig | undefined {
	try {
		const parsed = JSON.parse(readFileSync(configPath, "utf-8"))
		const surveys = parsed.surveys
		if (!surveys || typeof surveys !== "object" || Array.isArray(surveys)) return undefined
		const survey = (surveys as Record<string, unknown>)[surveyId]
		if (!survey || typeof survey !== "object" || Array.isArray(survey)) return undefined
		const seenAt = (survey as Record<string, unknown>).seenAt
		return typeof seenAt === "string" && seenAt.length > 0 ? { seenAt } : undefined
	} catch {
		return undefined
	}
}

function updateSurveyConfig(
	configPath: string,
	surveyId: string,
	update: (survey: Record<string, unknown>) => void,
): void {
	updateConfigFile(configPath, (raw) => {
		const surveys =
			raw.surveys && typeof raw.surveys === "object" && !Array.isArray(raw.surveys)
				? { ...(raw.surveys as Record<string, unknown>) }
				: {}
		const survey =
			surveys[surveyId] && typeof surveys[surveyId] === "object" && !Array.isArray(surveys[surveyId])
				? { ...(surveys[surveyId] as Record<string, unknown>) }
				: {}
		update(survey)
		surveys[surveyId] = survey
		raw.surveys = surveys
	})
}

export function readSessionModeWizardSeenAt(configPath?: string): string | undefined {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.sessionModeWizardSeenAt
}

export function writeSessionModeWizardSeenAt(seenAt: string, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateOnboardingConfig(path, (onboarding) => {
		onboarding.sessionModeWizardSeenAt = seenAt
	})
}

export function readTmuxKeyboardWarningSeenAt(configPath?: string): string | undefined {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.tmuxKeyboardWarningSeenAt
}

export function readTmuxKeyboardWarningSeenText(configPath?: string): string | undefined {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.tmuxKeyboardWarningSeenText
}

export function writeTmuxKeyboardWarningSeenAt(seenAt: string, seenText: string, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			const onboarding =
				raw.onboarding && typeof raw.onboarding === "object" && !Array.isArray(raw.onboarding)
					? { ...(raw.onboarding as Record<string, unknown>) }
					: {}
			onboarding.tmuxKeyboardWarningSeenAt = seenAt
			onboarding.tmuxKeyboardWarningSeenText = seenText
			raw.onboarding = onboarding
		},
		{ strictJson: true },
	)
}

export function readStudioOnboardingSeenAt(configPath?: string): string | undefined {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.studioOnboardingSeenAt
}

export function writeStudioOnboardingSeenAt(seenAt: string, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH

	updateOnboardingConfig(path, (onboarding) => {
		onboarding.studioOnboardingSeenAt = seenAt
	})
}

export function readClaudeCodeInstructionsNoticeSeenAt(configPath?: string): string | undefined {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.claudeCodeInstructionsNoticeSeenAt
}

export function writeClaudeCodeInstructionsNoticeSeenAt(seenAt: string, configPath?: string): void {
	updateOnboardingConfig(configPath ?? KIMCHI_CONFIG_PATH, (onboarding) => {
		onboarding.claudeCodeInstructionsNoticeSeenAt = seenAt
	})
}

export function readSurveySeenAt(surveyId: string, configPath?: string): string | undefined {
	return readSurveyConfig(surveyId, configPath ?? KIMCHI_CONFIG_PATH)?.seenAt
}

export function writeSurveySeenAt(surveyId: string, seenAt: string, configPath?: string): void {
	updateSurveyConfig(configPath ?? KIMCHI_CONFIG_PATH, surveyId, (survey) => {
		survey.seenAt = seenAt
	})
}

export function readHideSessionModeDialog(configPath?: string): boolean {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).onboarding?.hideSessionModeDialog === true
}

export function readHideTips(configPath?: string): boolean {
	return readConfigExtras(configPath ?? KIMCHI_CONFIG_PATH).preferences?.hideTips === true
}

function updatePreferencesConfig(configPath: string, update: (preferences: Record<string, unknown>) => void): void {
	updateConfigFile(configPath, (raw) => {
		const preferences =
			raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)
				? { ...(raw.preferences as Record<string, unknown>) }
				: {}
		update(preferences)
		raw.preferences = preferences
	})
}

export function writeHideTips(hidden: boolean, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updatePreferencesConfig(path, (preferences) => {
		preferences.hideTips = hidden
	})
}

export function writeMigrationState(state: MigrationState, configPath?: string): void {
	writeConfigField("migrationState", state, configPath ?? KIMCHI_CONFIG_PATH)
}

export function writeSkillPaths(paths: string[], configPath?: string): void {
	writeConfigField("skillPaths", paths, configPath ?? KIMCHI_CONFIG_PATH)
}

export interface WriteApiKeyOptions {
	llmEndpoint?: string
	/** Region selected at login. Stored alongside the key; when no custom
	 *  `llmEndpoint` is given, the region drives every endpoint and any stale
	 *  custom endpoint is dropped. */
	region?: RegionId
	/** Self-hosted endpoints (see src/self-hosted-discovery.ts) resolved at
	 *  login — from the install's discovery document, or derived from the
	 *  entered base URL on the manual fallback. Stored alongside `region` so
	 *  the derivation stays single-sourced. Left untouched when absent, so
	 *  switching away from self-hosted and back keeps the stored value. */
	selfHostedEndpoints?: SelfHostedEndpoints
}

export function writeApiKey(key: string, configPath?: string, options: WriteApiKeyOptions = {}): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		raw.apiKey = key
		if (options.region) raw.region = options.region
		// Normalize on write so hand-edited trailing slashes never reach the
		// derivation; an invalid value counts as unset (never stored).
		const selfHostedEndpoints = normalizeSelfHostedEndpoints(options.selfHostedEndpoints)
		if (selfHostedEndpoints) raw.selfHostedEndpoints = selfHostedEndpoints
		const llmEndpoint = options.llmEndpoint?.trim()
		if (llmEndpoint) {
			raw.llmEndpoint = llmEndpoint
		} else {
			// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
			delete raw.llmEndpoint
		}
		// Clear legacy snake_case key so we don't keep stale data
		// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
		delete raw.api_key
		// The pre-discovery selfHostedUrl key is superseded by selfHostedEndpoints
		// — remove it so it cannot shadow or confuse the stored endpoints.
		// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
		delete raw.selfHostedUrl
	})
	invalidateResolvedEndpoints()
}

/**
 * Persist only the selected region (SSO login path): browser SSO stores its
 * credential in Pi's auth.json, not in config.json, so it must not go through
 * writeApiKey (which would also set apiKey — the marker every
 * getApiKeySource()/startup-sync consumer treats as "API-key login").
 */
export function writeRegion(region: RegionId, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		raw.region = region
	})
	invalidateResolvedEndpoints()
}

export function writeDeviceId(id: string, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		raw.deviceId = id
		// Clear legacy snake_case key so we don't keep stale data
		// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
		delete raw.device_id
	})
}

/**
 * Persist telemetry.enabled in the kimchi config.json. Used by
 * `kimchi config telemetry on|off`. The reader (readTelemetryConfig) already
 * honours an env-var override, so this is a no-op for sessions where
 * KIMCHI_TELEMETRY_ENABLED is set — but the persisted value is still useful
 * for fresh shells.
 */
/**
 * Check whether the user has explicitly set a telemetry preference —
 * either via the KIMCHI_TELEMETRY_ENABLED env var or by persisting
 * telemetry.enabled in config.json. Returns false when neither is set,
 * meaning the user has never been asked / never chose.
 */
export function isTelemetryExplicitlyConfigured(configPath?: string): boolean {
	if (process.env.KIMCHI_TELEMETRY_ENABLED !== undefined) return true
	try {
		const path = configPath ?? KIMCHI_CONFIG_PATH
		const raw = readFileSync(path, "utf-8")
		const parsed = JSON.parse(raw)
		const t = parsed.telemetry
		if (t && typeof t === "object" && typeof t.enabled === "boolean") return true
	} catch {
		// missing or invalid config — not configured
	}
	return false
}

export function writeTelemetryEnabled(enabled: boolean, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		const t = (raw.telemetry as Record<string, unknown> | undefined) ?? {}
		// A different process may turn telemetry off and on between export attempts.
		if (t.enabled !== enabled) t.consentVersion = randomUUID()
		t.enabled = enabled
		raw.telemetry = t
	})
}

/** The user's PR-cost reporting choice, owned by the global config.json. */
export type PrReportingConsent = "on" | "off" | "follow-telemetry"

export interface PrReportingSync {
	protocol: 1
	state: "synchronized" | "pending" | "conflict"
	config: PrReportingConsent
	legacy: PrReportingConsent | null
	legacyVersion: number | null
}

export interface PrReportingPreferences {
	consent: PrReportingConsent | undefined
	sync: PrReportingSync | undefined
	invalidSync: boolean
}

function isConsent(value: unknown): value is PrReportingConsent {
	return value === "on" || value === "off" || value === "follow-telemetry"
}

function isSyncState(value: unknown): value is PrReportingSync["state"] {
	return value === "synchronized" || value === "pending" || value === "conflict"
}

function parseSync(value: unknown): PrReportingSync | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
	const candidate = value as Record<string, unknown>
	const { state, config, legacy, legacyVersion } = candidate
	if (
		candidate.protocol !== 1 ||
		!isSyncState(state) ||
		!isConsent(config) ||
		(legacy !== null && !isConsent(legacy)) ||
		(legacyVersion !== null &&
			(typeof legacyVersion !== "number" || !Number.isSafeInteger(legacyVersion) || legacyVersion < 0)) ||
		(legacy === null) !== (legacyVersion === null) ||
		(state === "synchronized" && (legacy === null || legacyVersion === null))
	) {
		return undefined
	}
	return {
		protocol: 1,
		state,
		config,
		legacy,
		legacyVersion: typeof legacyVersion === "number" ? legacyVersion : null,
	}
}

/** Temporary organization enforcement, stored apart from the user's saved PR-reporting preference. */
export interface PrReportingPolicy {
	protocol: 1
	enforcement: "on" | "off"
	previous: PrReportingConsent
}

export function readPrReportingPolicy(configPath?: string): { policy?: PrReportingPolicy; invalid: boolean } {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	try {
		const raw = readJson(path)
		const candidate = raw.prReportingPolicy
		if (candidate === undefined) return { invalid: false }
		if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return { invalid: true }
		const policy = candidate as Record<string, unknown>
		const enforcement = policy.enforcement
		const previous = policy.previous
		if (policy.protocol !== 1 || (enforcement !== "on" && enforcement !== "off") || !isConsent(previous))
			return { invalid: true }
		return { policy: { protocol: 1, enforcement, previous }, invalid: false }
	} catch (error) {
		console.error(`kimchi: could not read PR reporting policy from ${path}: ${configErrorMessage(error)}`)
		return { invalid: true }
	}
}

export function writePrReportingPolicy(
	enforcement: PrReportingPolicy["enforcement"],
	previous: PrReportingConsent,
	configPath?: string,
): void {
	updateConfigFile(
		configPath ?? KIMCHI_CONFIG_PATH,
		(raw) => {
			raw.prReportingPolicy = { protocol: 1, enforcement, previous } satisfies PrReportingPolicy
		},
		{ strictJson: true },
	)
}

export function clearPrReportingPolicy(configPath?: string): void {
	updateConfigFile(
		configPath ?? KIMCHI_CONFIG_PATH,
		(raw) => {
			raw.prReportingPolicy = undefined
		},
		{ strictJson: true },
	)
}

interface ConflictFallbackEntry {
	token: symbol
	sync: PrReportingSync | undefined
}

const conflictFallbacks = new Map<string, ConflictFallbackEntry>()

function conflictKey(path: string, config: PrReportingConsent): string {
	return `${resolve(path)}\0${config}`
}

function clearConflictFallback(path: string, config: PrReportingConsent): void {
	conflictFallbacks.delete(conflictKey(path, config))
}

/** Error text safe for logs: JSON parse messages can quote a window of the key-bearing config. */
export function configErrorMessage(error: unknown): string {
	return error instanceof SyntaxError ? "malformed JSON" : error instanceof Error ? error.message : String(error)
}

/** Read the user choice and its synchronization metadata without altering either. */
export function readPrReportingPreferences(configPath?: string): PrReportingPreferences {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	let raw: Record<string, unknown>
	try {
		raw = readJson(path)
	} catch (error) {
		console.error(`kimchi: could not read PR reporting consent from ${path}: ${configErrorMessage(error)}`)
		return { consent: undefined, sync: undefined, invalidSync: true }
	}
	if (!isConsent(raw.prReporting) && raw.prReporting !== undefined) {
		console.error(`kimchi: invalid prReporting value in ${path}; treating PR reporting as off`)
	}
	const candidate = raw.prReportingSync
	const sync = candidate === undefined ? undefined : parseSync(candidate)
	if (candidate !== undefined && !sync) {
		console.error(`kimchi: invalid prReportingSync metadata in ${path}; treating PR reporting as off`)
	}
	return {
		consent: isConsent(raw.prReporting) ? raw.prReporting : undefined,
		sync,
		invalidSync: (raw.prReporting !== undefined && !isConsent(raw.prReporting)) || (candidate !== undefined && !sync),
	}
}

function sameSync(left: PrReportingSync | undefined, right: PrReportingSync | undefined): boolean {
	if (left === right) return true
	if (!left || !right) return false
	return (
		left.protocol === right.protocol &&
		left.state === right.state &&
		left.config === right.config &&
		left.legacy === right.legacy &&
		left.legacyVersion === right.legacyVersion
	)
}

function hasActiveConflictFallback(path: string, preferences: PrReportingPreferences): boolean {
	if (!preferences.consent) return false
	const key = conflictKey(path, preferences.consent)
	const fallback = conflictFallbacks.get(key)
	if (!fallback) return false
	const sync = preferences.sync
	if (
		sync &&
		sync.config === preferences.consent &&
		!sameSync(sync, fallback.sync) &&
		(sync.state === "pending" || (sync.state === "synchronized" && sync.legacy === sync.config))
	) {
		conflictFallbacks.delete(key)
		return false
	}
	return true
}

function readLegacyReportingConsent(agentDir: string): PrReportingConsent | undefined {
	const path = join(agentDir, "pr-cost-reporting", "state.json")
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
		const state = parsed as Record<string, unknown>
		if (state.followsTelemetry) return "follow-telemetry"
		return typeof state.enabled === "boolean" ? (state.enabled ? "on" : "off") : undefined
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "follow-telemetry"
		console.error(
			`kimchi: could not read legacy reporting consent from ${path}: ${error instanceof Error ? error.message : String(error)}`,
		)
		return undefined
	}
}

/**
 * Why the live read answers "off" for a choice it cannot vouch for:
 * - `unreadable`: config.json, its consent keys or the legacy state cannot be read or are invalid;
 * - `conflict`: a recorded or unpersisted conflict waits for an explicit choice;
 * - `pending`: an explicit choice has not reached the legacy mirror yet;
 * - `mismatch`: the mirror and the synchronization record disagree, as after another build's choice.
 */
export type PrReportingConsentHold = "unreadable" | "conflict" | "pending" | "mismatch"

/**
 * The live upload-consent answer and, when it fails closed, the reason and the stored choice it
 * stands in for. A held answer is this process's caution, not the user's choice: nothing may
 * store it as one.
 */
export function inspectPrReportingConsent(
	configPath?: string,
	agentDir?: string,
): { consent: PrReportingConsent | undefined; hold?: PrReportingConsentHold; stored?: PrReportingConsent } {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	const preferences = readPrReportingPreferences(path)
	const held = (hold: PrReportingConsentHold) => ({ consent: "off" as const, hold, stored: preferences.consent })
	if (preferences.invalidSync) return held("unreadable")
	if (preferences.sync?.state === "conflict") return held("conflict")
	if (hasActiveConflictFallback(path, preferences)) return held("conflict")
	if (agentDir) {
		const legacy = readLegacyReportingConsent(agentDir)
		const sync = preferences.sync
		if (legacy === undefined) return held("unreadable")
		if (sync?.state === "pending") return held("pending")
		if (preferences.consent && preferences.consent !== legacy) return held("mismatch")
		if (sync && (sync.state !== "synchronized" || sync.config !== preferences.consent || sync.legacy !== legacy))
			return held("mismatch")
	}
	return { consent: preferences.consent, stored: preferences.consent }
}

/** Stored persisted conflicts and failed conflict writes both fail closed. */
export function readPrReportingConsent(configPath?: string, agentDir?: string): PrReportingConsent | undefined {
	return inspectPrReportingConsent(configPath, agentDir).consent
}

/** Whether stored inputs or an unpersisted conflict require an explicit choice. */
export function hasPrReportingConflict(configPath?: string): boolean {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	const preferences = readPrReportingPreferences(path)
	return preferences.sync?.state === "conflict" || hasActiveConflictFallback(path, preferences)
}

/** Seed a legacy default without replacing an existing user choice. */
export function initializePrReportingConsent(
	value: PrReportingConsent,
	configPath?: string,
	snapshot?: ReportingConsentSnapshot,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			if (raw.prReporting !== undefined) return
			raw.prReporting = value
			if (snapshot) {
				raw.prReportingSync = {
					protocol: 1,
					state: "synchronized",
					config: value,
					legacy: snapshot.choice,
					legacyVersion: snapshot.legacyVersion,
				} satisfies PrReportingSync
			}
		},
		{ strictJson: true },
	)
	clearConflictFallback(path, value)
}

/** Persist an explicit choice and the observed legacy snapshot before its queue write. */
export function writePrReportingConsent(
	value: PrReportingConsent,
	configPath?: string,
	snapshot?: ReportingConsentSnapshot,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			raw.prReporting = value
			raw.prReportingSync = {
				protocol: 1,
				state: "pending",
				config: value,
				legacy: snapshot?.choice ?? null,
				legacyVersion: snapshot?.legacyVersion ?? null,
			} satisfies PrReportingSync
		},
		{ strictJson: true },
	)
	clearConflictFallback(path, value)
}

/** Record only a completed synchronized pair, while config still owns that choice. */
export function writePrReportingSynchronized(
	value: PrReportingConsent,
	snapshot: ReportingConsentSnapshot,
	configPath?: string,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			if (raw.prReporting !== value) throw new Error("PR reporting consent changed during synchronization")
			raw.prReportingSync = {
				protocol: 1,
				state: "synchronized",
				config: value,
				legacy: snapshot.choice,
				legacyVersion: snapshot.legacyVersion,
			} satisfies PrReportingSync
		},
		{ strictJson: true },
	)
	clearConflictFallback(path, value)
}

/** Adopt a changed legacy preference only while config still has its expected prior value. */
export function adoptPrReportingConsent(
	value: PrReportingConsent,
	expected: PrReportingConsent,
	snapshot: ReportingConsentSnapshot,
	configPath?: string,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			if (raw.prReporting !== expected) throw new Error("PR reporting consent changed during synchronization")
			raw.prReporting = value
			raw.prReportingSync = {
				protocol: 1,
				state: "synchronized",
				config: value,
				legacy: snapshot.choice,
				legacyVersion: snapshot.legacyVersion,
			} satisfies PrReportingSync
		},
		{ strictJson: true },
	)
	clearConflictFallback(path, value)
}

/** Preserve conflicting inputs while making effective consent explicitly off. */
export function writePrReportingConflict(
	value: PrReportingConsent,
	snapshot: ReportingConsentSnapshot | null,
	configPath?: string,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	const key = conflictKey(path, value)
	const previous = conflictFallbacks.get(key)
	try {
		updateConfigFile(
			path,
			(raw) => {
				raw.prReportingSync = {
					protocol: 1,
					state: "conflict",
					config: value,
					legacy: snapshot?.choice ?? null,
					legacyVersion: snapshot?.legacyVersion ?? null,
				} satisfies PrReportingSync
			},
			{ strictJson: true },
		)
		if (conflictFallbacks.get(key)?.token === previous?.token) conflictFallbacks.delete(key)
	} catch (error) {
		conflictFallbacks.set(key, {
			token: previous?.token ?? Symbol("pr-reporting-conflict"),
			sync: readPrReportingPreferences(path).sync,
		})
		console.error(
			`kimchi: could not persist a PR-reporting conflict; blocking uploads for this config path: ${configErrorMessage(error)}`,
		)
	}
}

/** Only test fixtures may clear the shared fallback map. */
export function __resetPrReportingConflictFallbacksForTest(): void {
	conflictFallbacks.clear()
}

function writeTuiConfigValue(
	key: "wheelScrollLines" | "timestamps" | "timezone",
	value: number | boolean | string,
	configPath?: string,
): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		const tui: Record<string, unknown> =
			raw.tui && typeof raw.tui === "object" && !Array.isArray(raw.tui) ? { ...raw.tui } : {}
		tui[key] = value
		raw.tui = tui
	})
}

export function writeTuiWheelScrollLines(lines: number, configPath?: string): void {
	writeTuiConfigValue("wheelScrollLines", lines, configPath)
}

export function writeTuiTimestamps(enabled: boolean, configPath?: string): void {
	writeTuiConfigValue("timestamps", enabled, configPath)
}

export function writeTuiTimezone(timezone: string, configPath?: string): void {
	writeTuiConfigValue("timezone", timezone, configPath)
}

/**
 * The explicit global value, or undefined when the key is missing or not a
 * boolean. `kimchi config get` needs this to tell "off" from "default".
 */
export function readWebFetchAllowPrivateNetworksSetting(configPath: string = KIMCHI_CONFIG_PATH): boolean | undefined {
	const webFetch = readConfigObject(configPath)?.webFetch
	if (!webFetch || typeof webFetch !== "object" || Array.isArray(webFetch)) return undefined
	const value = (webFetch as Record<string, unknown>).allowPrivateNetworks
	return typeof value === "boolean" ? value : undefined
}

/**
 * True when the project .kimchi/config.json under `cwd` has the key, with any
 * value. The key is never read from there, so `kimchi config` can say why a
 * value set in the project has no effect.
 */
export function projectConfigHasWebFetchAllowPrivateNetworks(cwd: string): boolean {
	const webFetch = readConfigObject(resolve(cwd, ".kimchi", "config.json"))?.webFetch
	if (!webFetch || typeof webFetch !== "object" || Array.isArray(webFetch)) return false
	return Object.hasOwn(webFetch, "allowPrivateNetworks")
}

export function readWebFetchAllowPrivateNetworks(configPath: string = KIMCHI_CONFIG_PATH): boolean {
	return readWebFetchAllowPrivateNetworksSetting(configPath) === true
}

export function writeWebFetchAllowPrivateNetworks(enabled: boolean, configPath?: string): void {
	updateConfigFile(configPath ?? KIMCHI_CONFIG_PATH, (raw) => {
		const webFetch: Record<string, unknown> =
			raw.webFetch && typeof raw.webFetch === "object" && !Array.isArray(raw.webFetch) ? { ...raw.webFetch } : {}
		webFetch.allowPrivateNetworks = enabled
		raw.webFetch = webFetch
	})
}

/**

 * Pin (or, with `undefined`, unpin) the reply language in the global config.
 * The value must already be normalized (see normalizeLanguageSetting); the
 * `kimchi config set language` and `/language` surfaces validate before
 * calling this.
 */
export function writeLanguage(language: string | undefined, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		if (language === undefined) {
			// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
			delete raw.language
		} else {
			raw.language = language
		}
	})
}

export function clearApiKey(configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(
		path,
		(raw) => {
			// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
			delete raw.apiKey
			// biome-ignore lint/performance/noDelete: explicit removal is clearer than relying on JSON.stringify to silently drop undefined values
			delete raw.api_key
		},
		{ createIfMissing: false },
	)
}

/**
 * Read a stored git token for a specific host from the global config.
 * Tokens are stored under `gitTokens.<host>` (e.g. `gitTokens["github.com"]`).
 */
export function readGitToken(host: string, configPath?: string): string | undefined {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	try {
		const raw = readFileSync(path, "utf-8")
		const parsed = JSON.parse(raw)
		const tokens = parsed.gitTokens
		if (tokens && typeof tokens === "object" && !Array.isArray(tokens)) {
			const token = (tokens as Record<string, unknown>)[host]
			if (typeof token === "string" && token.length > 0) {
				return token
			}
		}
		return undefined
	} catch {
		return undefined
	}
}

/**
 * Persist a git token for a specific host in the global config.
 * Stored under `gitTokens.<host>` alongside the API key, following the same
 * security model (plaintext in `~/.config/kimchi/config.json`).
 */
export function writeGitToken(host: string, token: string, configPath?: string): void {
	const path = configPath ?? KIMCHI_CONFIG_PATH
	updateConfigFile(path, (raw) => {
		const gitTokens =
			raw.gitTokens && typeof raw.gitTokens === "object" && !Array.isArray(raw.gitTokens)
				? { ...(raw.gitTokens as Record<string, unknown>) }
				: {}
		gitTokens[host] = token
		raw.gitTokens = gitTokens
	})
}
