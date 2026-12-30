import type { ImageContent } from "@earendil-works/pi-ai"
import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	Image,
	type ImageDimensions,
} from "@earendil-works/pi-tui"
import { getImageLineExtent } from "@earendil-works/pi-tui/dist/terminal-image.js"
import { themeBgRgb } from "../utils/theme-rgb.js"
import type { UserImagePreviewMode } from "./user-image-preview-settings.js"
import { calculateUserImagePreviewSize } from "./user-image-preview-size.js"

const KITTY_IMAGE_PREFIX = "\x1b_G"
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File="
// Below text but above opaque cell backgrounds, so cmux does not hide previews.
const KITTY_TRANSMISSION_PREFIX = `${KITTY_IMAGE_PREFIX}a=T,`
const KITTY_BELOW_TEXT_PREFIX = `${KITTY_IMAGE_PREFIX}z=-1,a=T,`
const SMALL_IMAGE_MAX_ROWS = 8
const SMALL_MIN_INNER_COLUMNS = 24
const EXPANDED_VERTICAL_CHROME_ROWS = 12
const MAX_GALLERY_IMAGES = 3

export type UserImagePreviewVisibility = "collapsed" | "small" | "expanded"

export interface ImagePreviewHitRegion {
	id: number
	startX: number
	endX: number
	startY: number
	endY: number
}

/** Accent hover; muted frames on light message backgrounds, dim elsewhere. */
export function userImagePreviewFrameColor(theme: Theme | undefined, text: string, hovered = false): string {
	if (!theme) return text
	if (hovered) return theme.fg("accent", text)
	const background = themeBgRgb(theme, "userMessageBg")
	const isLight =
		background !== null && (0.2126 * background.r + 0.7152 * background.g + 0.0722 * background.b) / 255 > 0.5
	return theme.fg(isLight ? "borderMuted" : "dim", text)
}

export function imagePreviewRegionAt(
	regions: readonly ImagePreviewHitRegion[],
	x: number,
	y: number,
): ImagePreviewHitRegion | undefined {
	return regions.find((region) => x >= region.startX && x < region.endX && y >= region.startY && y < region.endY)
}

export interface UserImagePreviewEntry {
	id: number
	source: () => ImageContent | undefined
	visibility: UserImagePreviewVisibility
}

interface UserImagePreviewGalleryOptions {
	terminalColumns: number
	terminalRows: number
	availableWidth: number
	selectedId?: number
	hoveredId?: number
	color: (text: string) => string
	borderColor: (text: string, hovered: boolean) => string
}

interface UserImagePreviewGallery {
	lines: string[]
	regions: ImagePreviewHitRegion[]
}

interface UserImagePreviewGalleryRenderer {
	render(
		entries: readonly UserImagePreviewEntry[],
		options: UserImagePreviewGalleryOptions,
		sessionId?: string,
	): UserImagePreviewGallery
	invalidate(): void
}

interface CachedPreviewEntry {
	source: ImageContent
	dimensions: ImageDimensions
	images: Map<string, Image>
}

type UserImagePreviewImageCache = Map<number, CachedPreviewEntry>
type RenderedEntry = { entry: UserImagePreviewEntry; lines: readonly string[]; cellWidth: number }

function fallbackVisibility(mode: UserImagePreviewMode): UserImagePreviewVisibility {
	return mode === "always" ? "small" : "collapsed"
}

/** Resolve a stored interaction against automatic preview visibility. */
export function resolveUserImagePreviewVisibility(
	selection: UserImagePreviewVisibility | undefined,
	mode: UserImagePreviewMode,
): UserImagePreviewVisibility {
	const fallback = fallbackVisibility(mode)
	return mode === "always" && selection === "collapsed" ? fallback : (selection ?? fallback)
}

/** Return the visibility after one marker click, or current when it cannot enlarge. */
export function cycleUserImagePreviewVisibility(
	selection: UserImagePreviewVisibility | undefined,
	mode: UserImagePreviewMode,
): UserImagePreviewVisibility {
	const current = resolveUserImagePreviewVisibility(selection, mode)
	return mode === "always"
		? current === "expanded"
			? "small"
			: "expanded"
		: current === "small"
			? "expanded"
			: current === "collapsed"
				? "small"
				: "collapsed"
}

/** Apply one image/marker click to an owner's visibility map, keeping at most one expanded image. */
export function applyUserImagePreviewClick(
	visibility: Map<number, UserImagePreviewVisibility>,
	id: number,
	mode: UserImagePreviewMode,
): void {
	const next = cycleUserImagePreviewVisibility(visibility.get(id), mode)
	if (next === "expanded") {
		for (const [otherId, otherVisibility] of visibility) {
			if (otherId !== id && otherVisibility === "expanded") {
				if (mode === "always") visibility.delete(otherId)
				else visibility.set(otherId, "small")
			}
		}
		visibility.set(id, "expanded")
		return
	}
	if (mode === "always") visibility.delete(id)
	else visibility.set(id, next)
}

/** Keep the selected image in the three-cell row, preserving first-marker order. */
function selectGalleryEntries<T extends { id: number }>(entries: readonly T[], selectedId: number | undefined): T[] {
	const latest = entries.slice(-MAX_GALLERY_IMAGES)
	const selected = entries.find((entry) => entry.id === selectedId)
	if (!selected || latest.includes(selected)) return latest
	const recent = latest.slice(-2)
	return entries.filter((entry) => entry.id === selected.id || recent.includes(entry))
}

/** Component-owned image instances, retained only for the current layout. */
export function createUserImagePreviewGalleryRenderer(): UserImagePreviewGalleryRenderer {
	const images: UserImagePreviewImageCache = new Map()
	let cacheKey: string | undefined

	return {
		render(entries, options, sessionId) {
			const nextKey = JSON.stringify([
				options.terminalColumns,
				options.terminalRows,
				options.availableWidth,
				getCapabilities().images,
				sessionId,
			])
			if (cacheKey !== nextKey) images.clear()
			cacheKey = nextKey
			return renderGallery(entries, options, images)
		},
		invalidate() {
			cacheKey = undefined
			images.clear()
		},
	}
}

function smallInnerColumns(options: UserImagePreviewGalleryOptions, imageCount: number): number {
	const thirdOfTerminal = Math.floor(options.terminalColumns / 3) - 2
	return Math.max(
		1,
		Math.min(Math.max(SMALL_MIN_INNER_COLUMNS, thirdOfTerminal), Math.floor(options.availableWidth / imageCount) - 2),
	)
}

function renderEntry(
	entry: UserImagePreviewEntry,
	maxInnerColumns: number,
	maxImageRows: number,
	options: UserImagePreviewGalleryOptions,
	imageCache: UserImagePreviewImageCache,
): RenderedEntry | undefined {
	const source = imageCache.get(entry.id)?.source ?? entry.source()
	if (!source) {
		imageCache.delete(entry.id)
		return undefined
	}
	const dimensions = imageCache.get(entry.id)?.dimensions ??
		getImageDimensions(source.data, source.mimeType) ?? {
			widthPx: 800,
			heightPx: 600,
		}
	const size = calculateUserImagePreviewSize(dimensions, getCellDimensions(), maxInnerColumns, maxImageRows)
	const sizeKey = `${size.columns}:${size.rows}`
	const sizes = imageCache.get(entry.id)?.images ?? new Map<string, Image>()
	let image = sizes.get(sizeKey)
	if (!image) {
		image = new Image(
			source.data,
			source.mimeType,
			{ fallbackColor: options.color },
			{ maxWidthCells: size.columns, maxHeightCells: size.rows },
		)
	}
	const body = image.render(size.columns + 2)
	if (!body.some((line) => line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX))) {
		sizes.delete(sizeKey)
		return undefined
	}
	sizes.set(sizeKey, image)
	imageCache.set(entry.id, { source, dimensions, images: sizes })

	// Use the rendered extent so the frame always hugs the scaled image. Native
	// iTerm2 rows declare physical columns; Kitty payloads occupy no text columns.
	const scaledWidth = Math.max(
		1,
		...body.map((line) => {
			const extent = getImageLineExtent(line)
			return extent ? extent.endCol - extent.startCol : 1
		}),
	)
	const innerWidth = Math.min(size.columns, scaledWidth)
	const border = (text: string) => options.borderColor(text, entry.id === options.hoveredId)
	const top = border(`╭${"─".repeat(innerWidth)}╮`)
	const bottom = border(`╰${"─".repeat(innerWidth)}╯`)
	const content = body.map((line: string) => {
		const pixels = line.replaceAll(KITTY_TRANSMISSION_PREFIX, KITTY_BELOW_TEXT_PREFIX)
		let padding = innerWidth
		if (pixels.includes(ITERM2_IMAGE_PREFIX)) {
			const extent = getImageLineExtent(pixels)
			const imageWidth = extent ? extent.endCol - extent.startCol : innerWidth
			padding = Math.max(0, innerWidth - imageWidth)
		}
		return `${border("│")}${pixels}${" ".repeat(padding)}${border("│")}`
	})
	return { entry, lines: [top, ...content, bottom], cellWidth: innerWidth + 2 }
}

/** Render a single preview or a horizontal gallery and its image click regions. */
function renderGallery(
	entries: readonly UserImagePreviewEntry[],
	options: UserImagePreviewGalleryOptions,
	imageCache: UserImagePreviewImageCache,
): UserImagePreviewGallery {
	const visibleEntries = entries.filter((entry) => entry.visibility !== "collapsed")
	if (visibleEntries.length === 0) return { lines: [], regions: [] }
	const availableWidth = Math.max(1, Math.floor(options.availableWidth))
	const shown = selectGalleryEntries(visibleEntries, options.selectedId)
	if (availableWidth < shown.length * 3) return { lines: [], regions: [] }

	const expandedIndex = shown.findIndex((entry) => entry.visibility === "expanded")
	const smallWidth = smallInnerColumns(options, shown.length)
	const rendered: Array<RenderedEntry | undefined> = shown.map((entry, index) =>
		index === expandedIndex ? undefined : renderEntry(entry, smallWidth, SMALL_IMAGE_MAX_ROWS, options, imageCache),
	)
	if (expandedIndex >= 0) {
		const neighbourWidth = rendered.reduce((total, item) => total + (item?.cellWidth ?? 0), 0)
		const expandedWidth = availableWidth - neighbourWidth - 2
		const maxRows = Math.max(1, Math.floor(options.terminalRows) - EXPANDED_VERTICAL_CHROME_ROWS)
		rendered[expandedIndex] = renderEntry(shown[expandedIndex], expandedWidth, maxRows, options, imageCache)
	}

	const visible = rendered.filter((item): item is RenderedEntry => item !== undefined)
	const renderedIds = new Set(visible.map(({ entry }) => entry.id))
	for (const id of imageCache.keys()) {
		if (!renderedIds.has(id)) imageCache.delete(id)
	}
	if (visible.length === 0) return { lines: [], regions: [] }

	const rowCount = Math.max(...visible.map(({ lines }) => lines.length))
	const rowLines: string[] = []
	for (let row = 0; row < rowCount; row++) {
		rowLines.push(visible.map(({ lines, cellWidth }) => lines[row] ?? " ".repeat(cellWidth)).join(""))
	}
	let nextRegionX = 0
	const regions = visible.map(({ entry, cellWidth, lines }) => {
		const startX = nextRegionX
		nextRegionX += cellWidth
		return { id: entry.id, startX, endX: nextRegionX, startY: 0, endY: lines.length }
	})
	const remainder = visibleEntries.length - shown.length
	if (remainder > 0) rowLines.push(options.color(`+${remainder} images`))
	return { lines: rowLines, regions }
}
