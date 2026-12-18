import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { defaultAgentDir } from "../agent-dir.js"

export const USER_IMAGE_PREVIEW_MODES = ["on-click", "always"] as const
export type UserImagePreviewMode = (typeof USER_IMAGE_PREVIEW_MODES)[number]

const SETTINGS_KEY = "userImagePreviews"
const DEFAULT_MODE: UserImagePreviewMode = "always"
const CACHE_TTL_MS = 5_000

let cache: { path: string; value: UserImagePreviewMode; timestamp: number } | undefined

function agentDir(): string {
	return process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir()
}

function settingsPath(): string {
	return join(agentDir(), "settings.json")
}

export function isUserImagePreviewMode(value: unknown): value is UserImagePreviewMode {
	return USER_IMAGE_PREVIEW_MODES.includes(value as UserImagePreviewMode)
}

function readSettings(path: string): { settings: Record<string, unknown>; error?: never } | { error: string } {
	if (!existsSync(path)) return { settings: {} }
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as unknown
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "expected a JSON object" }
		return { settings: parsed as Record<string, unknown> }
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) }
	}
}

export function readUserImagePreviewMode(): UserImagePreviewMode {
	const path = settingsPath()
	const now = Date.now()
	if (cache?.path === path && now - cache.timestamp < CACHE_TTL_MS) return cache.value
	const loaded = readSettings(path)
	const stored = "settings" in loaded ? loaded.settings[SETTINGS_KEY] : undefined
	const value = isUserImagePreviewMode(stored) ? stored : DEFAULT_MODE
	cache = { path, value, timestamp: now }
	return value
}

export function writeUserImagePreviewMode(mode: UserImagePreviewMode): { ok: true } | { ok: false; error: string } {
	const path = settingsPath()
	const loaded = readSettings(path)
	if ("error" in loaded) return { ok: false, error: `Cannot parse ${path}: ${loaded.error}` }
	try {
		const dir = dirname(path)
		mkdirSync(dir, { recursive: true })
		const temporary = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`)
		try {
			writeFileSync(temporary, `${JSON.stringify({ ...loaded.settings, [SETTINGS_KEY]: mode }, null, "\t")}\n`, {
				mode: 0o600,
			})
			renameSync(temporary, path)
		} finally {
			rmSync(temporary, { force: true })
		}
		cache = { path, value: mode, timestamp: Date.now() }
		return { ok: true }
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

/** @internal */
export function __resetUserImagePreviewSettingsForTest(): void {
	cache = undefined
}
