import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { getCapabilities } from "@earendil-works/pi-tui"
import { renderUserImagePreviewGallery, type UserImagePreviewEntry } from "./user-image-preview-row.js"
import type { UserImagePreviewDisplaySettings } from "./user-image-preview-settings.js"

interface DraftImagePreviewOptions {
	sources: () => readonly UserImagePreviewEntry[]
	isFullscreen: () => boolean
	terminalSettings: () => UserImagePreviewDisplaySettings
	theme: Theme
}

/** Whether the current TUI can display any draft preview. */
function canShowDraftImagePreview(
	options: Pick<DraftImagePreviewOptions, "isFullscreen" | "terminalSettings">,
): boolean {
	if (!options.isFullscreen()) return false
	const settings = options.terminalSettings()
	return settings.showImages && Boolean(getCapabilities().images)
}

/** Compact right-aligned image row shown by the above-editor widget. */
export function createDraftImagePreviewComponent(options: DraftImagePreviewOptions): Component {
	let cachedKey: string | undefined
	let cachedLines: readonly string[] = []
	return {
		render(width: number): readonly string[] {
			if (!canShowDraftImagePreview(options)) {
				cachedKey = undefined
				cachedLines = []
				return []
			}
			const settings = options.terminalSettings()
			const sources = options.sources()
			if (sources.length === 0) {
				cachedKey = undefined
				cachedLines = []
				return []
			}

			const configuredWidth = settings.imageWidthCells
			const key = `${width}:${configuredWidth}:${sources
				.map((source) => `${source.id}:${source.visibility}`)
				.join("|")}`
			if (cachedKey === key) return cachedLines

			const gallery = renderUserImagePreviewGallery(sources, {
				width,
				availableWidth: width,
				configuredWidth,
				align: "right",
				color: (text) => options.theme.fg("muted", text),
			})
			cachedLines = gallery.lines
			cachedKey = key
			return cachedLines
		},
		invalidate(): void {
			cachedKey = undefined
			cachedLines = []
		},
	}
}
