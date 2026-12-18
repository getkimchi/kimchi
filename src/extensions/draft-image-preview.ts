import type { ImageContent } from "@earendil-works/pi-ai"
import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { getCapabilities } from "@earendil-works/pi-tui"
import { renderBorderedImagePreview, selectUserImagePreviewEntries } from "./user-image-preview-row.js"
import { compactUserImagePreviewWidthCells, expandedUserImagePreviewWidthCells } from "./user-image-preview-width.js"

export interface DraftImagePreviewSource {
	id: number
	image: ImageContent
	size: "small" | "expanded" | "configured"
}

interface DraftImagePreviewOptions {
	sources: () => readonly DraftImagePreviewSource[]
	selectedId: () => number | undefined
	terminalSettings: () => { showImages?: boolean; imageWidthCells?: number } | undefined
	theme: Theme
}

/** Compact right-aligned image row shown by the above-editor widget. */
export function createDraftImagePreviewComponent(options: DraftImagePreviewOptions): Component {
	let cachedKey: string | undefined
	let cachedLines: readonly string[] = []
	return {
		render(width: number): readonly string[] {
			const sources = options.sources()
			const settings = options.terminalSettings()
			if (sources.length === 0 || settings?.showImages === false || !getCapabilities().images) return []

			const configuredWidth = settings?.imageWidthCells ?? 60
			const expandedWidth = expandedUserImagePreviewWidthCells(width, Math.max(1, width - 2))
			const selectedId = options.selectedId()
			const shown = selectUserImagePreviewEntries(sources, selectedId)
			const expanded = shown.some((source) => source.size === "expanded")
			const stageWidth = expanded
				? expandedWidth
				: sources.length === 1 && sources[0].size === "configured"
					? Math.min(Math.floor(configuredWidth), expandedWidth)
					: compactUserImagePreviewWidthCells(width, Math.floor(configuredWidth))
			const columnWidth = Math.max(1, Math.min(stageWidth, Math.floor(width / shown.length)))
			const key = `${width}:${columnWidth}:${selectedId}:${sources.map((source) => `${source.id}:${source.image.mimeType}:${source.image.data}`).join("|")}`
			if (cachedKey === key) return cachedLines

			const rendered = shown.map((source) =>
				renderBorderedImagePreview(source.image, columnWidth, columnWidth + 2, (text) =>
					options.theme.fg("muted", text),
				),
			)
			const rowCount = Math.max(0, ...rendered.map((imageLines) => imageLines.length))
			const rowLines: string[] = []
			const emptyCell = " ".repeat(columnWidth + 2)
			for (let row = 0; row < rowCount; row++) {
				rowLines.push(rendered.map((imageLines) => imageLines[row] ?? emptyCell).join(""))
			}
			const remainder = sources.length - shown.length
			if (remainder > 0) rowLines.push(options.theme.fg("muted", `+${remainder} images`))
			const previewWidth = Math.max(1, shown.length * (columnWidth + 2))
			const pad = " ".repeat(Math.max(0, width - previewWidth))
			cachedLines = rowLines.map((line) => pad + line)
			cachedKey = key
			return cachedLines
		},
		invalidate(): void {
			cachedKey = undefined
			cachedLines = []
		},
	}
}
