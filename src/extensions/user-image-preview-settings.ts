import { readConfigSetting, writeConfigSetting } from "../config/settings.js"

export const USER_IMAGE_PREVIEW_MODES = ["on-click", "always"] as const
export type UserImagePreviewMode = (typeof USER_IMAGE_PREVIEW_MODES)[number]

const SETTINGS_KEY = "userImagePreviews"
const DEFAULT_MODE: UserImagePreviewMode = "always"

export function isUserImagePreviewMode(value: unknown): value is UserImagePreviewMode {
	return USER_IMAGE_PREVIEW_MODES.includes(value as UserImagePreviewMode)
}

export function readUserImagePreviewMode(): UserImagePreviewMode {
	return readConfigSetting(SETTINGS_KEY, isUserImagePreviewMode, DEFAULT_MODE)
}

export function writeUserImagePreviewMode(mode: UserImagePreviewMode): { ok: true } | { ok: false; error: string } {
	try {
		writeConfigSetting(SETTINGS_KEY, mode)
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
}
