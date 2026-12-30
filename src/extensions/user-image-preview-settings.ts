export interface UserImagePreviewDisplaySettings {
	showImages: boolean
}

interface UserImagePreviewSettingsProvider {
	getSettings(): { terminal?: { showImages?: boolean } }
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
		value: { showImages: terminal?.showImages ?? true },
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
