import type { ImageContent } from "@earendil-works/pi-ai"
import { getCapabilities, Image } from "@earendil-works/pi-tui"
import { getImageLineExtent } from "@earendil-works/pi-tui/dist/terminal-image.js"
import { compactUserImagePreviewWidthCells, expandedUserImagePreviewWidthCells } from "./user-image-preview-width.js"

const KITTY_IMAGE_PREFIX = "\x1b_G"
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File="
// Below text but above opaque cell backgrounds, so cmux does not hide previews.
const KITTY_TRANSMISSION_PREFIX = `${KITTY_IMAGE_PREFIX}a=T,`
const KITTY_BELOW_TEXT_PREFIX = `${KITTY_IMAGE_PREFIX}z=-1,a=T,`

export type UserImagePreviewVisibility = "small" | "expanded" | "configured"

export interface ImagePreviewHitRegion {
	id: number
	startX: number
	endX: number
	startY: number
	endY: number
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
	width: number
	availableWidth: number
	configuredWidth: number
	maxHeightCells?: number
	align: "left" | "right"
	color: (text: string) => string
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

type UserImagePreviewImageCache = Map<number, Map<number, Image>>

/** Component-owned image instances, retained only for the current layout. */
export function createUserImagePreviewGalleryRenderer(): UserImagePreviewGalleryRenderer {
	const images: UserImagePreviewImageCache = new Map()
	let cacheKey: string | undefined
	return {
		render(entries, options, sessionId) {
			const nextKey = JSON.stringify([
				options.width,
				options.availableWidth,
				options.configuredWidth,
				options.maxHeightCells,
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

export function defaultUserImagePreviewVisibility(imageCount: number): UserImagePreviewVisibility {
	return imageCount > 1 ? "small" : "configured"
}

/** Render one bordered image, never its metadata-only fallback. */
function renderBorderedImage(
	image: Image,
	innerWidth: number,
	color: (text: string) => string,
	fitFrameToScaledImage: boolean,
): { lines: readonly string[]; innerWidth: number } | undefined {
	const body = image.render(innerWidth + 2)
	if (!body.some((line: string) => line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX))) {
		return undefined
	}

	// Only the explicit draft height budget changes frame sizing. Sent previews
	// retain their allocated cells when pi-tui applies its default height bound.
	const scaledWidth = fitFrameToScaledImage
		? Math.max(
				1,
				...body.map((line) => {
					const extent = getImageLineExtent(line)
					return extent ? extent.endCol - extent.startCol : 1
				}),
			)
		: innerWidth
	const framedWidth = Math.min(innerWidth, scaledWidth)
	const top = color(`┌${"─".repeat(framedWidth)}┐`)
	const bottom = color(`└${"─".repeat(framedWidth)}┘`)
	const content = body.map((line: string) => {
		const pixels = line.replaceAll(KITTY_TRANSMISSION_PREFIX, KITTY_BELOW_TEXT_PREFIX)
		const extent = getImageLineExtent(pixels)
		const imageWidth = extent ? extent.endCol - extent.startCol : framedWidth
		const padding =
			fitFrameToScaledImage || pixels.includes(ITERM2_IMAGE_PREFIX)
				? Math.max(0, framedWidth - imageWidth)
				: framedWidth
		// Real padding keeps measured and physical columns aligned. The trade-off
		// is that WezTerm may clear the image's first row under these spaces.
		return `${color("│")}${pixels}${" ".repeat(padding)}${color("│")}`
	})
	return { lines: [top, ...content, bottom], innerWidth: framedWidth }
}

/** Render a single preview or a horizontal gallery and its image click regions. */
function renderGallery(
	entries: readonly UserImagePreviewEntry[],
	options: UserImagePreviewGalleryOptions,
	imageCache: UserImagePreviewImageCache,
): UserImagePreviewGallery {
	if (entries.length === 0) return { lines: [], regions: [] }
	const configuredWidth = Math.max(1, Math.floor(options.configuredWidth))
	const availableWidth = Math.max(1, Math.floor(options.availableWidth))
	const expandedWidth = expandedUserImagePreviewWidthCells(options.width, availableWidth)
	const shown = entries.slice(-3)
	if (availableWidth < shown.length * 3) return { lines: [], regions: [] }

	const compactWidth = compactUserImagePreviewWidthCells(options.width, configuredWidth)
	const smallInnerWidth = Math.max(1, Math.min(compactWidth, Math.floor(availableWidth / shown.length) - 2))
	const smallCellWidth = smallInnerWidth + 2
	const expandedIndex = shown.findIndex((entry) => entry.visibility === "expanded")
	const innerWidths = shown.map((entry, index) => {
		if (index === expandedIndex) {
			const availableExpandedWidth = availableWidth - smallCellWidth * (shown.length - 1) - 2
			return Math.max(smallInnerWidth, Math.min(expandedWidth, availableExpandedWidth))
		}
		if (shown.length === 1 && entry.visibility === "configured") {
			return Math.max(1, Math.min(configuredWidth, expandedWidth, availableWidth - 2))
		}
		return smallInnerWidth
	})
	const renderedIds = new Set<number>()
	const rendered = shown.flatMap((entry, index) => {
		const innerWidth = innerWidths[index]
		const sizes = imageCache.get(entry.id) ?? new Map<number, Image>()
		let image = sizes.get(innerWidth)
		if (!image) {
			const source = entry.source()
			if (!source) {
				imageCache.delete(entry.id)
				return []
			}
			image = new Image(
				source.data,
				source.mimeType,
				{ fallbackColor: options.color },
				{ maxWidthCells: innerWidth, maxHeightCells: options.maxHeightCells },
			)
		}
		const bordered = renderBorderedImage(image, innerWidth, options.color, options.maxHeightCells !== undefined)
		if (!bordered) {
			sizes.delete(innerWidth)
			return []
		}
		sizes.set(innerWidth, image)
		imageCache.set(entry.id, sizes)
		renderedIds.add(entry.id)
		return [{ entry, imageLines: bordered.lines, cellWidth: bordered.innerWidth + 2 }]
	})
	for (const id of imageCache.keys()) {
		if (!renderedIds.has(id)) imageCache.delete(id)
	}
	const rowCount = Math.max(0, ...rendered.map(({ imageLines }) => imageLines.length))
	if (rowCount === 0) return { lines: [], regions: [] }
	const renderedWidth = rendered.reduce((total, { cellWidth }) => total + cellWidth, 0)
	const pad = options.align === "right" ? " ".repeat(Math.max(0, availableWidth - renderedWidth)) : ""
	const rowLines: string[] = []
	for (let row = 0; row < rowCount; row++) {
		rowLines.push(pad + rendered.map(({ imageLines, cellWidth }) => imageLines[row] ?? " ".repeat(cellWidth)).join(""))
	}
	let nextRegionX = pad.length
	const regions =
		rendered.length === 1
			? // The whole single-preview row cycles its only image; galleries need per-cell identity.
				[{ id: rendered[0].entry.id, startX: 0, endX: options.width, startY: 0, endY: rowLines.length }]
			: rendered.map(({ entry, cellWidth }) => {
					const startX = nextRegionX
					nextRegionX += cellWidth
					return { id: entry.id, startX, endX: nextRegionX, startY: 0, endY: rowLines.length }
				})
	const remainder = entries.length - shown.length
	if (remainder > 0) rowLines.push(pad + options.color(`+${remainder} images`))
	return { lines: rowLines, regions }
}
