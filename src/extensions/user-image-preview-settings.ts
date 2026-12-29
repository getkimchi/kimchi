export interface UserImagePreviewDisplaySettings {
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
