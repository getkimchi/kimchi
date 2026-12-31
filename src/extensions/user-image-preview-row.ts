import type { ImageContent } from "@earendil-works/pi-ai"
import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	Image,
	type ImageDimensions,
} from "@earendil-works/pi-tui"
import { getImageLineExtent, registerKittyImageMetadata } from "@earendil-works/pi-tui/dist/terminal-image.js"
import { themeBgRgb } from "../utils/theme-rgb.js"
import { calculateUserImagePreviewSize } from "./user-image-preview-size.js"
import { createPreviewThumbnail, type PreviewThumbnail, queuePreviewThumbnail } from "./user-image-preview-thumbnail.js"

const KITTY_IMAGE_PREFIX = "\x1b_G"
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File="
// Below text but above opaque cell backgrounds, so cmux does not hide previews.
const KITTY_TRANSMISSION_PREFIX = `${KITTY_IMAGE_PREFIX}a=T,`
const KITTY_BELOW_TEXT_PREFIX = `${KITTY_IMAGE_PREFIX}z=-1,a=T,`
const SMALL_IMAGE_MAX_ROWS = 8
const SMALL_MIN_INNER_COLUMNS = 24
const EXPANDED_VERTICAL_CHROME_ROWS = 12
const MAX_GALLERY_IMAGES = 3
const THUMBNAIL_PIXEL_SCALE = 2

export type UserImagePreviewVisibility = "small" | "expanded"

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

export interface UserImagePreviewGalleryOptions {
	terminalColumns: number
	terminalRows: number
	availableWidth: number
	hoveredId?: number
	color: (text: string) => string
	borderColor: (text: string, hovered: boolean) => string
	onImageReady?: () => void
}

interface UserImagePreviewGallery {
	lines: string[]
	regions: ImagePreviewHitRegion[]
	/** False when a shown entry did not draw, so the next render must retry. */
	complete: boolean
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
	/** Not asked for yet = undefined, queued = "pending", prepared = a thumbnail, unusable = null (draw the original). */
	thumbnail?: "pending" | PreviewThumbnail | null
}

type UserImagePreviewImageCache = Map<number, CachedPreviewEntry>
type RenderedEntry = { entry: UserImagePreviewEntry; lines: readonly string[]; cellWidth: number; pending?: boolean }

/** Component-owned image instances, retained only for the current layout. */
export function createUserImagePreviewGalleryRenderer(): UserImagePreviewGalleryRenderer {
	const images: UserImagePreviewImageCache = new Map()
	let imageKey: string | undefined
	// The last complete render, returned while its key holds.
	let resultKey: string | undefined
	let lastResult: UserImagePreviewGallery | undefined
	return {
		render(entries, options, sessionId) {
			const nextImageKey = JSON.stringify([
				options.terminalColumns,
				options.terminalRows,
				options.availableWidth,
				getCapabilities().images,
				sessionId,
			])
			const nextResultKey = JSON.stringify([
				nextImageKey,
				entries.map((entry) => [entry.id, entry.visibility]),
				options.hoveredId,
				getCellDimensions(),
				options.color("x"),
				options.borderColor("x", false),
				options.borderColor("x", true),
			])
			if (resultKey === nextResultKey && lastResult) return lastResult
			if (imageKey !== nextImageKey) {
				images.clear()
				imageKey = nextImageKey
			}
			resultKey = nextResultKey
			lastResult = undefined
			const result = renderGallery(entries, options, images)
			if (result.complete) lastResult = result
			return result
		},
		invalidate() {
			imageKey = undefined
			resultKey = undefined
			lastResult = undefined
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
	const existing = imageCache.get(entry.id)
	const source = existing?.source ?? entry.source()
	if (!source) {
		imageCache.delete(entry.id)
		return undefined
	}
	const dimensions = existing?.dimensions ??
		getImageDimensions(source.data, source.mimeType) ?? {
			widthPx: 800,
			heightPx: 600,
		}
	const cell = getCellDimensions()
	const size = calculateUserImagePreviewSize(dimensions, cell, maxInnerColumns, maxImageRows)
	const sizeKey = `${entry.visibility}:${size.columns}:${size.rows}`
	const cached = existing ?? {
		source,
		dimensions,
		images: new Map<string, Image>(),
	}
	const maxWidth = size.columns * cell.widthPx * THUMBNAIL_PIXEL_SCALE
	const maxHeight = size.rows * cell.heightPx * THUMBNAIL_PIXEL_SCALE
	const wantsThumbnail =
		getCapabilities().images === "kitty" &&
		entry.visibility === "small" &&
		(dimensions.widthPx > maxWidth || dimensions.heightPx > maxHeight)
	let image = cached.images.get(sizeKey)
	let pending = false
	let body: readonly string[]
	if (!image && wantsThumbnail && cached.thumbnail === undefined) {
		queueThumbnail(imageCache, entry.id, cached, maxWidth, maxHeight, options.onImageReady)
	}
	const thumbnail = wantsThumbnail ? cached.thumbnail : null
	const prepared = thumbnail && thumbnail !== "pending" ? thumbnail : undefined
	if (!image && thumbnail === "pending") {
		pending = true
		body = Array.from({ length: size.rows }, () => "")
	} else {
		const previewSource = prepared?.content ?? source
		image ??= new Image(
			previewSource.data,
			previewSource.mimeType,
			{ fallbackColor: options.color },
			{ maxWidthCells: size.columns, maxHeightCells: size.rows },
			prepared?.dimensions,
		)
		body = image.render(size.columns + 2)
		if (!body.some((line) => line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX))) {
			cached.images.delete(sizeKey)
			return undefined
		}
		if (prepared?.content && !cached.images.has(sizeKey)) {
			registerThumbnailBitmap(image, prepared.content, size)
		}
		cached.images.set(sizeKey, image)
	}
	imageCache.set(entry.id, cached)

	// Use the rendered extent so the frame always hugs the scaled image. Native
	// iTerm2 rows declare physical columns; Kitty payloads occupy no text columns.
	const scaledWidth = Math.max(
		1,
		...body.map((line) => {
			const extent = getImageLineExtent(line)
			return extent ? extent.endCol - extent.startCol : 1
		}),
	)
	const innerWidth = pending ? size.columns : Math.min(size.columns, scaledWidth)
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
	return { entry, lines: [top, ...content, bottom], cellWidth: innerWidth + 2, pending }
}

/** The layout uses the original dimensions, but Kitty crops in pixels of the uploaded picture. */
function registerThumbnailBitmap(image: Image, content: ImageContent, size: { columns: number; rows: number }): void {
	const bitmap = getImageDimensions(content.data, content.mimeType)
	const imageId = image.getImageId()
	if (bitmap && imageId !== undefined) {
		registerKittyImageMetadata({ imageId, columns: size.columns, rows: size.rows, ...bitmap })
	}
}

function queueThumbnail(
	imageCache: UserImagePreviewImageCache,
	entryId: number,
	cached: CachedPreviewEntry,
	maxWidth: number,
	maxHeight: number,
	onImageReady: (() => void) | undefined,
): void {
	cached.thumbnail = "pending"
	queuePreviewThumbnail(async () => {
		if (imageCache.get(entryId) !== cached) return
		const thumbnail = await createPreviewThumbnail(cached.source, maxWidth, maxHeight)
		if (imageCache.get(entryId) !== cached) return
		cached.thumbnail = thumbnail ?? null
		if (thumbnail) cached.dimensions = thumbnail.dimensions
		onImageReady?.()
	})
}

/** Render a single preview or a horizontal gallery and its image click regions. */
function renderGallery(
	entries: readonly UserImagePreviewEntry[],
	options: UserImagePreviewGalleryOptions,
	imageCache: UserImagePreviewImageCache,
): UserImagePreviewGallery {
	if (entries.length === 0) return { lines: [], regions: [], complete: true }
	const availableWidth = Math.max(1, Math.floor(options.availableWidth))
	const shown = entries.slice(-MAX_GALLERY_IMAGES)
	if (availableWidth < shown.length * 3) return { lines: [], regions: [], complete: true }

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
	if (visible.length === 0) return { lines: [], regions: [], complete: false }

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
	const remainder = entries.length - shown.length
	if (remainder > 0) rowLines.push(options.color(`+${remainder} image${remainder === 1 ? "" : "s"}`))
	return { lines: rowLines, regions, complete: rendered.every((item) => item !== undefined && !item.pending) }
}
