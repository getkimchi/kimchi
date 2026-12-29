import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { getCapabilities } from "@earendil-works/pi-tui"
import { createUserImagePreviewGalleryRenderer, type UserImagePreviewEntry } from "./user-image-preview-row.js"
import type { UserImagePreviewDisplaySettings } from "./user-image-preview-settings.js"

interface DraftImagePreviewOptions {
	sources: () => readonly UserImagePreviewEntry[]
	isFullscreen: () => boolean
	terminalSettings: () => UserImagePreviewDisplaySettings
	terminalRows: () => number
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

const DRAFT_GALLERY_MIN_HEIGHT_CELLS = 4
const DRAFT_GALLERY_HEIGHT_DIVISOR = 3

/** Compact right-aligned image row shown by the above-editor widget. */
export function createDraftImagePreviewComponent(options: DraftImagePreviewOptions): Component {
	const galleryRenderer = createUserImagePreviewGalleryRenderer()
	let cachedKey: string | undefined
	let cachedLines: readonly string[] = []
	const clear = () => {
		cachedKey = undefined
		cachedLines = []
		galleryRenderer.invalidate()
	}
	return {
		render(width: number): readonly string[] {
			if (!canShowDraftImagePreview(options)) {
				clear()
				return []
			}
			const settings = options.terminalSettings()
			const sources = options.sources()
			if (sources.length === 0) {
				clear()
				return []
			}

			const terminalRows = Math.max(0, Math.floor(options.terminalRows()))
			if (terminalRows < DRAFT_GALLERY_MIN_HEIGHT_CELLS) {
				clear()
				return []
			}
			const maxHeightCells = Math.max(
				DRAFT_GALLERY_MIN_HEIGHT_CELLS,
				Math.floor(terminalRows / DRAFT_GALLERY_HEIGHT_DIVISOR),
			)
			const configuredWidth = settings.imageWidthCells
			const key = `${width}:${configuredWidth}:${maxHeightCells}:${getCapabilities().images}:${sources
				.map((source) => `${source.id}:${source.visibility}`)
				.join("|")}`
			if (cachedKey === key) return cachedLines

			const gallery = galleryRenderer.render(sources, {
				width,
				availableWidth: width,
				configuredWidth,
				maxHeightCells: maxHeightCells - 2,
				align: "right",
				color: (text) => options.theme.fg("muted", text),
			})
			cachedLines = gallery.lines
			cachedKey = key
			return cachedLines
		},
		invalidate: clear,
	}
}
