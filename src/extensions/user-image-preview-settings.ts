import { join } from "node:path"
import { defaultAgentDir } from "../agent-dir.js"
import { invalidateJsonCache, readJson, readJsonCached, writeJson } from "../config/json.js"

export const USER_IMAGE_PREVIEW_MODES = ["on-click", "always"] as const
export type UserImagePreviewMode = (typeof USER_IMAGE_PREVIEW_MODES)[number]

const SETTINGS_KEY = "userImagePreviews"
const DEFAULT_MODE: UserImagePreviewMode = "always"

function agentDir(): string {
	return process.env.KIMCHI_CODING_AGENT_DIR ?? defaultAgentDir()
}

function settingsPath(): string {
	return join(agentDir(), "settings.json")
}

export function isUserImagePreviewMode(value: unknown): value is UserImagePreviewMode {
	return USER_IMAGE_PREVIEW_MODES.includes(value as UserImagePreviewMode)
}

export function readUserImagePreviewMode(): UserImagePreviewMode {
	try {
		const stored = readJsonCached(settingsPath())[SETTINGS_KEY]
		return isUserImagePreviewMode(stored) ? stored : DEFAULT_MODE
	} catch {
		return DEFAULT_MODE
	}
}

export function writeUserImagePreviewMode(mode: UserImagePreviewMode): { ok: true } | { ok: false; error: string } {
	const path = settingsPath()
	let settings: Record<string, unknown>
	try {
		settings = readJson(path, { requireObject: true })
	} catch (error) {
		return { ok: false, error: `Cannot parse ${path}: ${error instanceof Error ? error.message : String(error)}` }
	}
	try {
		writeJson(path, { ...settings, [SETTINGS_KEY]: mode })
		renderSettingsCache = undefined
		return { ok: true }
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) }
	}
}

export interface UserImagePreviewDisplaySettings {
	previewMode: UserImagePreviewMode
	showImages: boolean
	imageWidthCells: number
}

interface UserImagePreviewSettingsProvider {
	getSettings(): { terminal?: { showImages?: boolean; imageWidthCells?: number } }
}

let renderSettingsCache:
	| { provider: UserImagePreviewSettingsProvider | undefined; value: UserImagePreviewDisplaySettings }
	| undefined

/** One complete preview-settings snapshot per synchronous render pass. */
export function readUserImagePreviewDisplaySettings(
	provider: UserImagePreviewSettingsProvider | undefined,
): UserImagePreviewDisplaySettings {
	const cached = renderSettingsCache
	if (cached && cached.provider === provider) return cached.value
	const terminal = provider?.getSettings().terminal
	const entry = {
		provider,
		value: {
			previewMode: readUserImagePreviewMode(),
			showImages: terminal?.showImages ?? true,
			imageWidthCells: Math.max(1, Math.floor(terminal?.imageWidthCells ?? 60)),
		},
	}
	renderSettingsCache = entry
	queueMicrotask(() => {
		if (renderSettingsCache === entry) renderSettingsCache = undefined
	})
	return entry.value
}

/** @internal */
export function __resetUserImagePreviewSettingsForTest(): void {
	renderSettingsCache = undefined
	invalidateJsonCache(settingsPath())
}
