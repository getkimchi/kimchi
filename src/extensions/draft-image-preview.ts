import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { getCapabilities } from "@earendil-works/pi-tui"
import { renderUserImagePreviewGallery, type UserImagePreviewEntry } from "./user-image-preview-row.js"
import type { UserImagePreviewDisplaySettings, UserImagePreviewMode } from "./user-image-preview-settings.js"

interface DraftImagePreviewOptions {
	sources: (mode: UserImagePreviewMode) => readonly UserImagePreviewEntry[]
	selectedId: () => number | undefined
	isFullscreen: () => boolean
	terminalSettings: () => UserImagePreviewDisplaySettings
	theme: Theme
}

/** Compact right-aligned image row shown by the above-editor widget. */
export function createDraftImagePreviewComponent(options: DraftImagePreviewOptions): Component {
	let cachedKey: string | undefined
	let cachedLines: readonly string[] = []
	let nextImageIdentity = 1
	const imageIdentities = new WeakMap<object, number>()
	const imageIdentity = (image: object): number => {
		let identity = imageIdentities.get(image)
		if (identity === undefined) {
			identity = nextImageIdentity++
			imageIdentities.set(image, identity)
		}
		return identity
	}
	return {
		render(width: number): readonly string[] {
			const settings = options.terminalSettings()
			if (!options.isFullscreen() || settings.showImages === false || !getCapabilities().images) return []
			const sources = options.sources(settings.previewMode)
			if (sources.length === 0) return []

			const configuredWidth = settings.imageWidthCells
			const selectedId = options.selectedId()
			const key = `${width}:${configuredWidth}:${selectedId}:${sources
				.map((source) => `${source.id}:${source.visibility}:${imageIdentity(source.source)}`)
				.join("|")}`
			if (cachedKey === key) return cachedLines

			cachedLines = renderUserImagePreviewGallery(sources, {
				width,
				availableWidth: width,
				configuredWidth,
				selectedId,
				align: "right",
				color: (text) => options.theme.fg("muted", text),
			}).lines
			cachedKey = key
			return cachedLines
		},
		invalidate(): void {
			cachedKey = undefined
			cachedLines = []
		},
	}
}
