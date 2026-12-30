import { visibleWidth } from "@earendil-works/pi-tui"
import { extractAnsiCode } from "@earendil-works/pi-tui/dist/utils.js"

/**
 * The canonical inline `[Image #N]` marker format shared by the prompt
 * editor (atomic delete/jump, marker-set sync) and the clipboard-image
 * extension (build/parse/strip at submit). One module owns the grammar so
 * the two sides can never drift apart.
 *
 * Distinct from `parseImageReferences` in image-registry.ts, which is a
 * deliberately lenient reader (`[Image   #N]`, any whitespace) for prose
 * references; markers the editor renders are always the canonical form below.
 */

const MARKER_RE = /\[Image #(\d+)\]/g
const TRAILING_MARKER_RE = /\[Image #(\d+)\]$/
const LEADING_MARKER_RE = /^\[Image #(\d+)\]/
const HIT_MARKER_RE = /\[Image\s+#(\d+)\]/g

export interface ImagePreviewHitRegion {
	id: number
	startX: number
	endX: number
	startY: number
	endY: number
}

function withoutTerminalControls(line: string): string {
	let result = ""
	for (let index = 0; index < line.length; ) {
		const ansi = extractAnsiCode(line, index)
		if (ansi) {
			index += ansi.length
			continue
		}
		const character = String.fromCodePoint(line.codePointAt(index) ?? 0)
		result += character
		index += character.length
	}
	return result
}

/** Image marker hit rectangles measured in terminal cells on decorated lines. */
export function collectImageMarkerRegions(
	lines: readonly string[],
	include: (id: number) => boolean = () => true,
): ImagePreviewHitRegion[] {
	const regions: ImagePreviewHitRegion[] = []
	for (let y = 0; y < lines.length; y++) {
		const plain = withoutTerminalControls(lines[y])
		for (const match of plain.matchAll(HIT_MARKER_RE)) {
			const id = Number(match[1])
			if (match.index === undefined || !include(id)) continue
			const startX = visibleWidth(plain.slice(0, match.index))
			regions.push({ id, startX, endX: startX + visibleWidth(match[0]), startY: y, endY: y + 1 })
		}
		if (y + 1 >= lines.length) continue
		const firstHalf = plain.match(/\[Image\s*$/)
		if (!firstHalf || firstHalf.index === undefined) continue
		const secondHalf = withoutTerminalControls(lines[y + 1]).match(/^(\s*)#(\d+)\]/)
		if (!secondHalf) continue
		const id = Number(secondHalf[2])
		if (!include(id)) continue
		const firstStart = visibleWidth(plain.slice(0, firstHalf.index))
		const firstEnd = visibleWidth(plain.slice(0, firstHalf.index + "[Image".length))
		regions.push({ id, startX: firstStart, endX: firstEnd, startY: y, endY: y + 1 })
		const secondStart = secondHalf[1].length
		const secondWidth = secondHalf[0].length - secondHalf[1].length
		regions.push({ id, startX: secondStart, endX: secondStart + secondWidth, startY: y + 1, endY: y + 2 })
	}
	return regions
}

export function imagePreviewRegionAt(
	regions: readonly ImagePreviewHitRegion[],
	x: number,
	y: number,
): ImagePreviewHitRegion | undefined {
	return regions.find((region) => x >= region.startX && x < region.endX && y >= region.startY && y < region.endY)
}

/** Render the canonical `[Image #N]` marker for an id. */
export function buildImageMarker(id: number): string {
	return `[Image #${id}]`
}

/** All marker ids present in `text`, deduped. */
export function parseImageMarkers(text: string): Set<number> {
	const ids = new Set<number>()
	for (const m of text.matchAll(MARKER_RE)) ids.add(Number(m[1]))
	return ids
}

/** Remove the markers for `ids` from `text` (one trailing space each). */
export function stripImageMarkers(text: string, ids: number[]): string {
	if (ids.length === 0) return text
	const re = new RegExp(`\\[Image #(?:${ids.join("|")})\\] ?`, "g")
	return text.replace(re, "")
}

/**
 * The full marker anchored at the end of `beforeCursor` (the marker a
 * backspace would delete), or null.
 */
export function trailingImageMarker(beforeCursor: string): string | null {
	return beforeCursor.match(TRAILING_MARKER_RE)?.[0] ?? null
}

/**
 * The full marker anchored at the start of `afterCursor` (the marker a
 * forward-delete or right-arrow sits against), or null.
 */
export function leadingImageMarker(afterCursor: string): string | null {
	return afterCursor.match(LEADING_MARKER_RE)?.[0] ?? null
}
