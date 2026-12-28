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

/** Whether the current TUI can display any draft preview. */
export function canShowDraftImagePreview(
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
			if (!canShowDraftImagePreview(options)) return []
			const settings = options.terminalSettings()
			const sources = options.sources(settings.previewMode)
			if (sources.length === 0) return []

			const configuredWidth = settings.imageWidthCells
			const selectedId = options.selectedId()
			const key = `${width}:${configuredWidth}:${selectedId}:${sources
				.map((source) => `${source.id}:${source.visibility}`)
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
