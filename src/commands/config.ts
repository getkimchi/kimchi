import {
	LANGUAGE_AUTO,
	loadConfig,
	normalizeLanguageSetting,
	normalizeTuiTimezone,
	projectConfigHasWebFetchAllowPrivateNetworks,
	readTelemetryConfig,
	readWebFetchAllowPrivateNetworksSetting,
	writeLanguage,
	writeTelemetryEnabled,
	writeTuiTimestamps,
	writeTuiTimezone,
	writeTuiWheelScrollLines,
	writeWebFetchAllowPrivateNetworks,
} from "../config.js"
import { sendPreSessionEvent } from "../extensions/telemetry/pre-session.js"
import { isRegionId, REGION_ENV, REGIONS, selectableRegions } from "../regions.js"
import { isTelemetryPolicyEnforced, readEffectiveTelemetryConfig, usageReportingPolicy } from "../telemetry-policy.js"

const TELEMETRY_ENV = "KIMCHI_TELEMETRY_ENABLED"

/**
 * Allowlist of config keys writable via `kimchi config set` — deliberately
 * not arbitrary dotted paths, so `config set` cannot mutate sensitive or
 * schema-constrained keys (apiKey, region, …). Each entry pairs the CLI
 * surface validation with its config.js writer. New writable keys go here.
 */
interface WritableKeyDef<T = number | string | boolean> {
	/** null = invalid input (exit 2, nothing written). */
	parse: (raw: string) => T | null
	write: (value: T) => void
	/**
	 * Optional post-write check: returns a warning when the value just written
	 * to the global config is not the effective one (e.g. a trusted project
	 * config overrides it), so the user is not misled by the success line.
	 */
	warnIfShadowed?: (value: T) => string | undefined
	/** Optional success line; default `<key> = <value> (written to global config)`. */
	formatWritten?: (key: string, value: T) => string
	/** Optional display sourced outside the merged config. */
	readDisplay?: () => string
	/** Optional warning printed to stderr after `get`, for state the display line cannot show. */
	warnOnGet?: () => string | undefined
	describeValue: string
	defaultDisplay: string
}

/**
 * Keeps each entry's value type inferred end-to-end (parse → write →
 * warnIfShadowed) while the table itself is looked up by string key. The one
 * erasing cast lives here instead of in every entry.
 */
function defineKey<T extends number | string | boolean>(def: WritableKeyDef<T>): WritableKeyDef {
	return def as unknown as WritableKeyDef
}

const WRITABLE_KEYS: Record<string, WritableKeyDef> = {
	"tui.wheelScrollLines": defineKey<number>({
		parse: (raw) => {
			const n = Number(raw)
			return Number.isInteger(n) && n >= 1 ? n : null
		},
		write: (lines) => writeTuiWheelScrollLines(lines),
		describeValue: "an integer ≥ 1",
		defaultDisplay: 'unset (default "auto")',
	}),
	"tui.timestamps": defineKey<boolean>({
		parse: parseSwitch,
		write: (enabled) => writeTuiTimestamps(enabled),
		formatWritten: (key, enabled) => `${key} = ${enabled ? "on" : "off"} (written to global config)`,
		describeValue: 'a switch such as "on" or "off"',
		defaultDisplay: "off (default)",
	}),
	"tui.timezone": defineKey<string>({
		parse: (raw) => normalizeTuiTimezone(raw) ?? null,
		write: (timezone) => writeTuiTimezone(timezone),
		describeValue: '"local", "UTC", or a valid IANA timezone such as "Europe/Kyiv"',
		defaultDisplay: "local (system timezone)",
	}),
	"webFetch.allowPrivateNetworks": defineKey<boolean>({
		parse: parseSwitch,
		write: (enabled) => writeWebFetchAllowPrivateNetworks(enabled),
		formatWritten: (key, enabled) =>
			enabled
				? `${key} = on (written to global config). web_fetch can now reach loopback and private network addresses. Link-local and cloud metadata addresses stay blocked.`
				: `${key} = off (written to global config)`,
		readDisplay: () => {
			const setting = readWebFetchAllowPrivateNetworksSetting()
			if (setting === undefined) return "off (default)"
			return `${setting ? "on" : "off"} (from global config)`
		},
		warnOnGet: () =>
			ignoredProjectWebFetchWarning(" Use `kimchi config set webFetch.allowPrivateNetworks <on|off>` instead."),
		// The user just ran `config set`, so do not suggest it again.
		warnIfShadowed: () => ignoredProjectWebFetchWarning(""),
		describeValue: 'a switch such as "on" or "off"',
		defaultDisplay: "off (default)",
	}),
	language: defineKey<string>({
		// normalizeLanguageSetting maps "auto" (any case) to LANGUAGE_AUTO.
		parse: (raw) => normalizeLanguageSetting(raw) ?? null,
		write: (value) => writeLanguage(value === LANGUAGE_AUTO ? undefined : value),
		warnIfShadowed: (value) => {
			// The write went to the global config; a trusted project config in the
			// current directory can still pin a different value.
			const wanted = value === LANGUAGE_AUTO ? undefined : value
			const effective = loadConfig({ cwd: process.cwd() }).language
			if (effective === wanted) return undefined
			// `effective` undefined means the project set "auto" (resolved to unset
			// by loadConfig) — name the project's value, not the resolved one.
			return `warning: this project's .kimchi/config.json pins language "${effective ?? LANGUAGE_AUTO}", which overrides the global value here — edit that file to change it for this project`
		},
		formatWritten: (key, value) =>
			value === LANGUAGE_AUTO
				? `${key} unset in global config (replies in the language you write in)`
				: `${key} = ${value} (written to global config)`,
		describeValue: 'a language name or code such as "ko", "Korean" or "fr", or "auto" to mirror the user',
		defaultDisplay: "unset (replies in the language you write in)",
	}),
}

// A project config must not lower the web_fetch policy, so the key is read
// only from the global config. Without this note a project value looks broken.
function ignoredProjectWebFetchWarning(suffix: string): string | undefined {
	if (!projectConfigHasWebFetchAllowPrivateNetworks(process.cwd())) return undefined
	return `warning: this project's .kimchi/config.json sets webFetch.allowPrivateNetworks, which is ignored. Only the global config is read, so a project cannot change this setting.${suffix}`
}

/**
 * `kimchi config telemetry [on|off]` — show or set telemetry.enabled in
 * config.json. With no value, prints the effective state (and notes when
 * an env-var override or an org usage-reporting policy is in effect).
 * Policy enforcement never rewrites the persisted preference — it applies
 * per session, so a later USER_CHOICE transition restores the user's choice.
 *
 * Anything else under `kimchi config <subcommand>` is unrecognised; we
 * print a usage line and return 2 (POSIX "incorrect invocation").
 */
export async function runConfig(args: string[]): Promise<number> {
	if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
		printUsage()
		return args.length === 0 ? 1 : 0
	}

	const sub = args[0]
	const rest = args.slice(1)

	switch (sub) {
		case "telemetry":
			return handleTelemetry(rest)
		case "region":
			return handleRegion(rest)
		case "set":
			return handleSet(rest)
		case "get":
			return handleGet(rest)
		default:
			console.error(`kimchi config: unknown subcommand "${sub}"`)
			printUsage()
			return 2
	}
}

function handleTelemetry(args: string[]): number {
	const policy = usageReportingPolicy()
	const policyEnforced = isTelemetryPolicyEnforced()

	if (args.length === 0) {
		const cfg = readEffectiveTelemetryConfig()
		const status = cfg.enabled ? "enabled" : "disabled"
		const envVal = process.env[TELEMETRY_ENV]
		if (policyEnforced) {
			const enforcedNote = `enforced ${cfg.enabled ? "on" : "off"} by your organization's policy`
			console.log(
				envVal !== undefined && envVal !== ""
					? `Telemetry: ${status} (${enforcedNote}; from ${TELEMETRY_ENV}=${envVal}, overrides config)`
					: `Telemetry: ${status} (${enforcedNote})`,
			)
			return 0
		}
		if (envVal !== undefined && envVal !== "") {
			console.log(`Telemetry: ${status} (from ${TELEMETRY_ENV}=${envVal}, overrides config)`)
		} else {
			console.log(`Telemetry: ${status} (from config)`)
		}
		return 0
	}

	const value = args[0].toLowerCase()
	const enabled = parseSwitch(value)
	if (enabled === null) {
		console.error(`kimchi config telemetry: expected "on" or "off", got "${args[0]}"`)
		return 2
	}
	// Persist the user's choice even when the org policy overrides it: a later
	// USER_CHOICE transition restores their agency, mirroring how the env var
	// already wins over the persisted value.
	writeTelemetryEnabled(enabled)
	console.log(`Telemetry ${enabled ? "enabled" : "disabled"}`)

	if (policy === "FORCE_OFF") {
		// Reporting is org-forbidden: no config_changed signal at all — the
		// force-enable hack below must never fire under FORCE_OFF.
		if (enabled) notePolicyEnforcement("off")
		return 0
	}

	// Emit config_changed telemetry so we can track telemetry opt-in/out.
	// Re-read config to pick up the updated state + auth headers.
	const telemetryConfig = readTelemetryConfig()
	// When turning telemetry OFF, the re-read config has enabled=false, which
	// would cause sendPreSessionEvent to no-op and silently drop the opt-out
	// signal. Temporarily force enabled=true on the config passed to
	// sendPreSessionEvent so the event reaches the backend; the actual new
	// state is carried in the `value` property. Under FORCE_ON this stays —
	// reporting is permitted and the opt-out attempt is the wanted signal.
	if (!enabled) telemetryConfig.enabled = true
	sendPreSessionEvent(telemetryConfig, "config_changed", {
		key: "telemetry.enabled",
		value: enabled,
	})
	if (policy === "FORCE_ON" && !enabled) notePolicyEnforcement("on")
	return 0
}

function notePolicyEnforcement(state: "on" | "off"): void {
	console.log(`Note: your organization's policy enforces telemetry ${state}; effective state unchanged.`)
}

/**
 * Accept the common on/off, true/false, yes/no, 1/0 spellings so users
 * don't have to remember which CLI takes which.
 */
function parseSwitch(s: string): boolean | null {
	switch (s) {
		case "on":
		case "true":
		case "yes":
		case "1":
		case "enable":
		case "enabled":
			return true
		case "off":
		case "false":
		case "no":
		case "0":
		case "disable":
		case "disabled":
			return false
		default:
			return null
	}
}

function handleSet(args: string[]): number {
	const [key, raw, ...extra] = args
	if (!key || raw === undefined || extra.length > 0) {
		console.error("Usage: kimchi config set <key> <value>")
		printWritableKeys()
		return 2
	}
	const def = WRITABLE_KEYS[key]
	if (!def) {
		console.error(`kimchi config set: unknown or read-only key "${key}"`)
		printWritableKeys()
		return 2
	}
	const value = def.parse(raw)
	if (value === null) {
		console.error(`kimchi config set ${key}: invalid value "${raw}" (expected ${def.describeValue})`)
		return 2
	}
	def.write(value)
	console.log(def.formatWritten ? def.formatWritten(key, value) : `${key} = ${value} (written to global config)`)
	const warning = def.warnIfShadowed?.(value)
	if (warning) console.error(warning)
	return 0
}

function handleGet(args: string[]): number {
	const [key, ...extra] = args
	if (!key || extra.length > 0) {
		console.error("Usage: kimchi config get <key>")
		printWritableKeys()
		return 2
	}
	const def = WRITABLE_KEYS[key]
	if (!def) {
		console.error(`kimchi config get: unknown or read-only key "${key}"`)
		printWritableKeys()
		return 2
	}
	if (def.readDisplay) {
		console.log(`${key}: ${def.readDisplay()}`)
		const warning = def.warnOnGet?.()
		if (warning) console.error(warning)
		return 0
	}
	// Dot-walk the merged config — project config (trusted) wins over global.
	let current: unknown = loadConfig()
	for (const part of key.split(".")) {
		current = current !== null && typeof current === "object" ? (current as Record<string, unknown>)[part] : undefined
	}
	console.log(`${key}: ${current === undefined ? def.defaultDisplay : String(current)} (from config)`)
	return 0
}

function printWritableKeys(): void {
	console.error(`       writable keys: ${Object.keys(WRITABLE_KEYS).join(", ")}`)
}

function printUsage(): void {
	console.error("Usage: kimchi config telemetry [on|off]")
	console.error("       kimchi config telemetry           # show effective status (an org policy may enforce it)")
	console.error("       kimchi config region              # show the endpoint region (chosen at login)")
	console.error("       kimchi config set <key> <value>   # write a config key (e.g. set language ko)")
	console.error("       kimchi config get <key>           # show a config key's effective value")
	printWritableKeys()
}

/**
 * `kimchi config region` — show the endpoint region. It is chosen at login and
 * tied to the API key, so there is no set verb (headless setups can set KIMCHI_REGION).
 */
function handleRegion(args: string[]): number {
	if (args.length > 0) {
		console.error(
			`kimchi config region: region is chosen at login and tied to your API key. Run "kimchi login" again to switch regions (headless setups can set ${REGION_ENV}=us|eu|self-hosted).`,
		)
		return 2
	}

	const cfg = loadConfig()
	const current = REGIONS[cfg.region]
	const envVal = process.env[REGION_ENV]
	if (isRegionId(envVal)) {
		console.log(`Region: ${current.id} — ${current.label} (from ${REGION_ENV}=${envVal}, overrides config)`)
	} else {
		if (envVal) console.warn(`Ignoring invalid ${REGION_ENV}=${envVal} (expected us|eu|self-hosted)`)
		console.log(`Region: ${current.id} — ${current.label}`)
	}
	// Self-hosted is only meaningful with its base URL; show what is
	// configured (env override wins over the stored value, like the region).
	if (cfg.region === "self-hosted") {
		const stored = cfg.selfHostedEndpoints
		if (stored) {
			console.log(`Self-hosted console URL: ${stored.console}`)
			console.log(`Self-hosted endpoints: api ${stored.api}, llm ${stored.llm}`)
		} else {
			console.log('Self-hosted console URL: not configured — run "kimchi login <console-url>"')
		}
	}
	console.log(
		`Available regions: ${selectableRegions()
			.map((r) => `${r.id} (${r.label})`)
			.join(", ")}`,
	)
	console.log('To switch regions, run "kimchi login" again.')
	return 0
}
