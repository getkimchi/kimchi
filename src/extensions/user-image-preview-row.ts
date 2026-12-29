import type { ImageContent } from "@earendil-works/pi-ai"
import { Image } from "@earendil-works/pi-tui"
import { getImageLineExtent } from "@earendil-works/pi-tui/dist/terminal-image.js"
import { compactUserImagePreviewWidthCells, expandedUserImagePreviewWidthCells } from "./user-image-preview-width.js"

const KITTY_IMAGE_PREFIX = "\x1b_G"
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File="
// Below text but above opaque cell backgrounds, so cmux does not hide previews.
const KITTY_BELOW_TEXT_PREFIX = `${KITTY_IMAGE_PREFIX}z=-1,`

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
	align: "left" | "right"
	color: (text: string) => string
}

interface UserImagePreviewGallery {
	lines: string[]
	regions: ImagePreviewHitRegion[]
}

export function defaultUserImagePreviewVisibility(imageCount: number): UserImagePreviewVisibility {
	return imageCount > 1 ? "small" : "configured"
}

/** Return the visibility after one sent-image click, without mutating session state. */
export function cycleUserImagePreviewVisibility(
	selection: UserImagePreviewVisibility | undefined,
	imageCount: number,
): UserImagePreviewVisibility {
	const fallback = defaultUserImagePreviewVisibility(imageCount)
	return (selection ?? fallback) === "expanded" ? fallback : "expanded"
}

/** Render one bordered image, never its metadata-only fallback. */
function renderBorderedImage(
	source: ImageContent,
	innerWidth: number,
	color: (text: string) => string,
): readonly string[] {
	const cellWidth = innerWidth + 2
	const image = new Image(source.data, source.mimeType, { fallbackColor: color }, { maxWidthCells: innerWidth })
	const body = image.render(cellWidth)
	if (!body.some((line: string) => line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX))) return []

	const top = color(`┌${"─".repeat(innerWidth)}┐`)
	const bottom = color(`└${"─".repeat(innerWidth)}┘`)
	const content = body.map((line: string) => {
		const pixels = line.replaceAll(KITTY_IMAGE_PREFIX, KITTY_BELOW_TEXT_PREFIX)
		let padding = innerWidth
		if (pixels.includes(ITERM2_IMAGE_PREFIX)) {
			const extent = getImageLineExtent(pixels)
			padding = Math.max(0, innerWidth - (extent ? extent.endCol - extent.startCol : innerWidth))
		}
		// Real padding keeps measured and physical columns aligned. The trade-off
		// is that WezTerm may clear the image's first row under these spaces.
		return `${color("│")}${pixels}${" ".repeat(padding)}${color("│")}`
	})
	return [top, ...content, bottom]
}

/** Render a single preview or a horizontal gallery and its image click regions. */
export function renderUserImagePreviewGallery(
	entries: readonly UserImagePreviewEntry[],
	options: UserImagePreviewGalleryOptions,
): UserImagePreviewGallery {
	if (entries.length === 0) return { lines: [], regions: [] }
	const configuredWidth = Math.max(1, Math.floor(options.configuredWidth))
	const availableWidth = Math.max(1, Math.floor(options.availableWidth))
	const expandedWidth = expandedUserImagePreviewWidthCells(options.width, availableWidth)
	const shown = entries.slice(-3)
	if (availableWidth < shown.length * 3) return { lines: [], regions: [] }

	const stageWidth = shown.some((entry) => entry.visibility === "expanded")
		? expandedWidth
		: shown.length === 1 && shown[0].visibility === "configured"
			? Math.min(configuredWidth, expandedWidth)
			: compactUserImagePreviewWidthCells(options.width, configuredWidth)
	const innerWidth = Math.max(1, Math.min(stageWidth, Math.floor(availableWidth / shown.length) - 2))
	const cellWidth = innerWidth + 2
	const pad = options.align === "right" ? " ".repeat(Math.max(0, availableWidth - cellWidth * shown.length)) : ""
	const rendered = shown.flatMap((entry) => {
		const source = entry.source()
		if (!source) return []
		const imageLines = renderBorderedImage(source, innerWidth, options.color)
		return imageLines.length === 0 ? [] : [{ entry, imageLines }]
	})
	const rowCount = Math.max(0, ...rendered.map(({ imageLines }) => imageLines.length))
	if (rowCount === 0) return { lines: [], regions: [] }
	const emptyCell = " ".repeat(cellWidth)
	const rowLines: string[] = []
	for (let row = 0; row < rowCount; row++) {
		rowLines.push(pad + rendered.map(({ imageLines }) => imageLines[row] ?? emptyCell).join(""))
	}
	const regions =
		rendered.length === 1
			? // The whole single-preview row cycles its only image; galleries need per-cell identity.
				[{ id: rendered[0].entry.id, startX: 0, endX: options.width, startY: 0, endY: rowLines.length }]
			: rendered.map(({ entry }, index) => ({
					id: entry.id,
					startX: pad.length + index * cellWidth,
					endX: pad.length + (index + 1) * cellWidth,
					startY: 0,
					endY: rowLines.length,
				}))
	const remainder = entries.length - shown.length
	if (remainder > 0) rowLines.push(pad + options.color(`+${remainder} images`))
	return { lines: rowLines, regions }
}
