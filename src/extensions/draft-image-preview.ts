import type { ImageContent } from "@earendil-works/pi-ai"
import type { Theme } from "@earendil-works/pi-coding-agent"
import { type Component, getCapabilities, Image } from "@earendil-works/pi-tui"
import { compactUserImagePreviewWidthCells, expandedUserImagePreviewWidthCells } from "./user-image-preview-width.js"

export interface DraftImagePreviewSource {
	id: number
	image: ImageContent
	size: "small" | "expanded" | "configured"
}

interface DraftImagePreviewOptions {
	source: () => DraftImagePreviewSource | undefined
	terminalSettings: () => { showImages?: boolean; imageWidthCells?: number } | undefined
	theme: Theme
}

/** Compact right-aligned image shown by the above-editor widget. */
export function createDraftImagePreviewComponent(options: DraftImagePreviewOptions): Component {
	let image: Image | undefined
	let imageSourceKey: string | undefined
	return {
		render(width: number): readonly string[] {
			const source = options.source()
			const settings = options.terminalSettings()
			if (!source || settings?.showImages === false || !getCapabilities().images) return []

			const configuredWidth = settings?.imageWidthCells ?? 60
			const expandedWidth = expandedUserImagePreviewWidthCells(width, Math.max(1, width - 2))
			const smallWidth =
				source.size === "expanded"
					? expandedWidth
					: source.size === "configured"
						? Math.min(Math.floor(configuredWidth), expandedWidth)
						: compactUserImagePreviewWidthCells(width, Math.floor(configuredWidth))
			const previewWidth = Math.max(1, Math.min(width, smallWidth + 2))
			const sourceKey = `${source.image.mimeType}:${source.image.data}:${smallWidth}`
			if (!image || imageSourceKey !== sourceKey) {
				image = new Image(
					source.image.data,
					source.image.mimeType,
					{ fallbackColor: (text) => options.theme.fg("muted", text) },
					{ maxWidthCells: smallWidth },
				)
				imageSourceKey = sourceKey
			}
			const lines = image.render(previewWidth)
			const pad = " ".repeat(Math.max(0, width - previewWidth))
			return lines.map((line) => pad + line)
		},
		invalidate(): void {
			image?.invalidate()
		},
	}
}
