import type { ImageContent } from "@earendil-works/pi-ai"
import { Image } from "@earendil-works/pi-tui"

const KITTY_IMAGE_PREFIX = "\x1b_G"
const ITERM2_IMAGE_PREFIX = "\x1b]1337;File="
// Below INT32_MIN / 2: under text and cells with non-default backgrounds,
// keeping Pi's jump-to-latest indicator readable above preview pixels.
const KITTY_BELOW_TEXT_PREFIX = `${KITTY_IMAGE_PREFIX}z=-1073741825,`

/** Keep the selected image in the three-cell row, preserving first-marker order. */
export function selectUserImagePreviewEntries<T extends { id: number }>(
	entries: readonly T[],
	selectedId: number | undefined,
): T[] {
	const latest = entries.slice(-3)
	const selected = entries.find((entry) => entry.id === selectedId)
	if (!selected || latest.includes(selected)) return latest
	const recent = latest.slice(-2)
	return entries.filter((entry) => entry.id === selected.id || recent.includes(entry))
}

/** Render one bordered image, never its metadata-only fallback. */
export function renderBorderedImagePreview(
	source: ImageContent,
	width: number,
	availableWidth: number,
	color: (text: string) => string,
): readonly string[] {
	if (availableWidth < 3) return []
	const innerWidth = Math.max(1, Math.min(availableWidth - 2, width))
	const image = new Image(source.data, source.mimeType, { fallbackColor: color }, { maxWidthCells: width })
	const body = image.render(availableWidth)
	const hasGraphics = body.some((line) => line.includes(KITTY_IMAGE_PREFIX) || line.includes(ITERM2_IMAGE_PREFIX))
	if (!hasGraphics) return []

	const top = color(`┌${"─".repeat(innerWidth)}┐`)
	const bottom = color(`└${"─".repeat(innerWidth)}┘`)
	const content = body.map((line) => {
		const pixels = line.replaceAll(KITTY_IMAGE_PREFIX, KITTY_BELOW_TEXT_PREFIX)
		return `${color("│")}${pixels || " ".repeat(innerWidth)}${color("│")}`
	})
	return [top, ...content, bottom]
}
