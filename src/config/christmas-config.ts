import { join } from "node:path"
import { getAgentDir } from "@earendil-works/pi-coding-agent"
import { invalidateJsonCache, readJson, readJsonCached, writeJson } from "./json.js"

/**
 * Christmas mode — the master gate for all seasonal effects.
 *
 * The season runs December 1–26 inclusive (auto mode). Every effect consults
 * `isChristmasActive()`; nothing Christmas-related renders or runs outside
 * it unless the user forces `on` via settings or the `KIMCHI_XMAS` env var.
 *
 * Precedence: environment variable over settings file — the env var exists so
 * tests, e2e runs, and demos can force the season at will.
 */

export type ChristmasMode = "auto" | "on" | "off"

const CHRISTMAS_KEY = "christmas"
const SEASON_START_DAY = 1
const SEASON_END_DAY = 26

function getSettingsPath(): string {
	return join(getAgentDir(), "settings.json")
}

/** Drop the cached settings read. Exposed for test isolation only. */
export function _invalidateChristmasConfigCache(): void {
	invalidateJsonCache(getSettingsPath())
}

function parseMode(value: unknown): ChristmasMode | undefined {
	return value === "on" || value === "off" || value === "auto" ? value : undefined
}

/** Narrowing guard for a user-provided mode string. */
export function isChristmasMode(value: unknown): value is ChristmasMode {
	return parseMode(value) !== undefined
}

function readSettingsMode(): ChristmasMode {
	try {
		const settings = readJsonCached(getSettingsPath()) as Record<string, unknown>
		return parseMode(settings[CHRISTMAS_KEY]) ?? "auto"
	} catch {
		return "auto"
	}
}

function parseEnvMode(value: string | undefined): ChristmasMode | undefined {
	if (!value) return undefined
	const normalized = value.trim().toLowerCase()
	if (["on", "1", "true", "yes"].includes(normalized)) return "on"
	if (["off", "0", "false", "no"].includes(normalized)) return "off"
	if (normalized === "auto") return "auto"
	return undefined
}

/** The env-var override currently in effect, if any (invalid values are
 *  ignored — they don't override the settings value). Exported for the
 *  /christmas command's override notice. */
export function readChristmasEnvMode(): ChristmasMode | undefined {
	return parseEnvMode(process.env.KIMCHI_XMAS)
}

/** Effective mode: `KIMCHI_XMAS` env override, else the settings value. */
export function readChristmasMode(): ChristmasMode {
	return parseEnvMode(process.env.KIMCHI_XMAS) ?? readSettingsMode()
}

/** True during the Christmas season (December 1–26, local time). */
export function isChristmasSeason(now: Date): boolean {
	return now.getMonth() === 11 && now.getDate() >= SEASON_START_DAY && now.getDate() <= SEASON_END_DAY
}

/** The master gate: mode `on` always, `off` never, `auto` during the season. */
export function isChristmasActive(now: Date = new Date()): boolean {
	const mode = readChristmasMode()
	if (mode === "on") return true
	if (mode === "off") return false
	return isChristmasSeason(now)
}

/** Persist the christmas mode preference into settings.json
 *  (read-modify-write of the shared settings file). */
export function writeChristmasMode(mode: ChristmasMode): void {
	const path = getSettingsPath()
	const settings = readJson(path)
	settings[CHRISTMAS_KEY] = mode
	writeJson(path, settings)
	invalidateJsonCache(path)
}
