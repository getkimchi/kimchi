import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { RST_FG, TRUECOLOR } from "../ansi.js"
import { isChristmasActive } from "../config/christmas-config.js"
import { getVersion } from "../utils.js"
import { buildCompactLogoLines, buildInfoLines, buildLogoLines, type LogoArtOptions } from "./logo-art.js"

// Box chrome: left border + divider + right border ("│" × 3).
const CHROME = 3
// Spaces flanking the right-cell text.
const CELL_PAD = 1
// Minimum readable tip measure for the right column.
const RIGHT_MIN = 12
// Maximum per-side symmetric gutter around the logo content.
const GUTTER_MAX = 10
// Smallest right-column width at which the full word-art is still shown (the
// logo sits flush against the box edges at that point); below it the header
// switches to the pepper-only mark.
const FULL_LOGO_RIGHT_MIN = 9

/**
 * Replacement for the header's default right column. The text comes from the
 * caller, so this component never imports feature code.
 */
export interface HeaderPromo {
	label?: string
	lines: string[]
	/** Shown under the rule. A right-column notice takes its place. */
	secondary?: string
}

export interface LogoHeaderOptions {
	getBranch?(): string | undefined
	getRightColumnNotice?(): string | undefined
	getPromo?(theme: Theme): HeaderPromo | undefined
	/** Clock for the Christmas animation frame (tests inject a fake one). */
	now?(): number
}

// ── Christmas snowfall ─────────────────────────────────────────────────────────
// Deterministic particles: every flake's position is a pure function of the
// animation frame, so renders are reproducible in tests and there is no
// mutable particle state to reset between sessions. Flakes are drawn only
// into blank cells of the finished header (borders, logo, and text are never
// overwritten), so the layout never shifts.

const SNOW_FLAKE_GLYPHS = ["❄", "❅", "·"] as const
const SNOW_BRIGHT_FG = TRUECOLOR ? "\x1b[38;2;235;240;244m" : "\x1b[38;5;253m"
const SNOW_DIM_FG = TRUECOLOR ? "\x1b[38;2;168;178;190m" : "\x1b[38;5;145m"

/** Deterministic hash → [0, 1). */
function snowRandom(seed: number): number {
	const x = Math.sin(seed * 12.9898) * 43758.5453
	return x - Math.floor(x)
}

interface SnowCell {
	glyph: string
	color: string
}

/** Snowflake cells for one animation frame, keyed by `row * width + col`.
 *  Each flake falls one row every `speed` frames and drifts one column every
 *  `driftEvery` frames; both, plus its lane, glyph, and color tier, derive
 *  deterministically from its index. Exported for tests. */
export function snowCells(frame: number, width: number, height: number): Map<number, SnowCell> {
	const cells = new Map<number, SnowCell>()
	if (width < 8 || height < 3) return cells
	const count = Math.max(3, Math.floor(width / 9))
	for (let i = 0; i < count; i++) {
		const speed = 2 + Math.floor(snowRandom(i * 7 + 1) * 4)
		const row = (Math.floor(snowRandom(i * 29 + 11) * height * speed) + Math.floor(frame / speed)) % height
		const drift = snowRandom(i * 41 + 29) < 0.5 ? -1 : 1
		const driftEvery = 6 + Math.floor(snowRandom(i * 43 + 31) * 10)
		// Positive modulo: JS `%` keeps the sign of a negative dividend, and the
		// drift term grows without bound over a long-lived session — a plain
		// `%` would eventually go negative and desync the key space.
		const rawCol = Math.floor(snowRandom(i * 13 + 5) * width) + drift * Math.floor(frame / driftEvery)
		const col = ((rawCol % width) + width) % width
		const glyphRoll = snowRandom(i * 31 + 17)
		const glyph =
			glyphRoll < 0.6 ? SNOW_FLAKE_GLYPHS[0] : glyphRoll < 0.85 ? SNOW_FLAKE_GLYPHS[1] : SNOW_FLAKE_GLYPHS[2]
		const color = snowRandom(i * 37 + 23) < 0.5 ? SNOW_BRIGHT_FG : SNOW_DIM_FG
		cells.set(row * width + col, { glyph, color })
	}
	return cells
}

/** Insert snowflake glyphs into the blank cells of one rendered line.
 *  Walks code points, passes ANSI SGR sequences through untouched, and only
 *  ever replaces a literal space. Some header spans contain interior spaces
 *  (a folder name), so after inserting `color + glyph + RST_FG` the walker
 *  re-emits the span's most recent SGR — a flake inside a colored span
 *  doesn't strip its color for the rest of the line. Single-SGR spans only:
 *  a future span stacking two SGRs (dim then color) would need a stack, not
 *  just the last one — no current header span does that. Exported for tests. */
export function overlaySnow(line: string, cells: Map<number, SnowCell>, row: number, width: number): string {
	if (cells.size === 0 || line.length === 0) return line
	let out = ""
	let col = 0
	let rest = line
	// The SGR most recently seen, so a flake landing inside an open span
	// (e.g. the dim folder name, which can contain spaces) re-opens the
	// span's color instead of stripping it for the rest of the line.
	let lastSgr = ""
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are required for matching real terminal output
	const sgr = /^\x1b\[[\d;]*m/
	while (rest.length > 0) {
		const sgrMatch = sgr.exec(rest)
		if (sgrMatch) {
			lastSgr = sgrMatch[0]
			out += sgrMatch[0]
			rest = rest.slice(sgrMatch[0].length)
			continue
		}
		const cp = String.fromCodePoint(rest.codePointAt(0) ?? 32)
		rest = rest.slice(cp.length)
		const cell = cells.get(row * width + col)
		out += cell && cp === " " ? `${cell.color}${cell.glyph}${RST_FG}${lastSgr}` : cp
		col += 1
	}
	return out
}

export interface HeaderLayout {
	span: number
	rightColWidth: number
}

/** Animation cadence (ms): frame = `floor(now / this)`, sampled on invalidate.
 *  The repaint timer lives in christmas/header-snow.ts. */
export const LOGO_SNOW_INTERVAL_MS = 200

/**
 * Compute the two-cell header layout for a requested terminal width.
 *
 * The right column is granted at least `RIGHT_MIN` columns and then takes
 * all remaining width. The logo cell keeps up to `GUTTER_MAX` columns of
 * symmetric gutter on each side, which caps the logo cell at the same
 * 56-col maximum the old pad cascade had (10 + 36 + 10). At degenerate
 * widths the right column is clamped to 1 and the final tail-truncation in
 * the caller absorbs the overflow.
 */
export function computeHeaderLayout(width: number, logoWidth: number): HeaderLayout {
	const slack = width - CHROME - 2 * CELL_PAD - logoWidth - RIGHT_MIN
	let gutter = slack >= 0 ? Math.min(GUTTER_MAX, Math.floor(slack / 2)) : 0
	let rightColWidth = width - CHROME - 2 * CELL_PAD - logoWidth - 2 * gutter
	// Degenerate widths (e.g. < 26 for compact) can't honour all floors.
	if (rightColWidth < 1) {
		rightColWidth = Math.max(1, width - CHROME - 2 * CELL_PAD - logoWidth)
		gutter = 0
	}
	const span = Math.max(logoWidth, logoWidth + 2 * gutter)
	return { span, rightColWidth }
}

export class LogoHeader implements Component {
	private readonly theme: Theme
	private readonly getBranch?: () => string | undefined
	private readonly getRightColumnNotice?: () => string | undefined
	private readonly getPromo?: (theme: Theme) => HeaderPromo | undefined
	private readonly now: () => number
	private logoLines!: string[]
	private compactLogoLines!: string[]
	/** Christmas effects (Santa hat + snowfall) are on for this header. */
	private christmas = false
	/** Animation frame the cached art was built for. */
	private artFrame = -1
	/** Line count of the last render() — the header's on-screen footprint. */
	private renderedRows = 0

	constructor(theme: Theme, opts?: LogoHeaderOptions) {
		this.theme = theme
		this.getBranch = opts?.getBranch
		this.getRightColumnNotice = opts?.getRightColumnNotice
		this.getPromo = opts?.getPromo
		this.now = opts?.now ?? Date.now
		this.rebuildArt()
	}

	invalidate(): void {
		this.rebuildArt()
	}

	/** The animation frame for the current wall-clock time. */
	private frameAtNow(): number {
		return Math.floor(this.now() / LOGO_SNOW_INTERVAL_MS)
	}

	private rebuildArt(): void {
		this.artFrame = this.frameAtNow()
		this.christmas = isChristmasActive()
		const opts: LogoArtOptions = { christmas: this.christmas, frame: this.artFrame }
		this.logoLines = buildLogoLines(this.theme, opts)
		this.compactLogoLines = buildCompactLogoLines(this.theme, opts)
	}

	/** Line count of the most recent render(), or 0 before the first one. */
	renderedHeight(): number {
		return this.renderedRows
	}

	render(width: number): string[] {
		const { theme } = this
		const accentOpen = theme.getFgAnsi("accent")

		// The header is a two-cell box: a left cell holding the logo + info
		// lines, and a right cell holding the tips. The left cell's content
		// is always horizontally centered in its span, which gives the logo
		// symmetric gutters that grow smoothly with width and collapses
		// gracefully when the right column claims more space.

		// Variant. The full word-art fits once the right column can keep
		// FULL_LOGO_RIGHT_MIN columns with the logo flush against the box
		// edges; below that, switch to the pepper-only mark.
		const fullLogoWidth = Math.max(...this.logoLines.map((l) => visibleWidth(l)))
		const isCompact = width < fullLogoWidth + CHROME + 2 * CELL_PAD + FULL_LOGO_RIGHT_MIN
		const logoLines = isCompact ? this.compactLogoLines : this.logoLines
		const logoWidth = Math.max(...logoLines.map((l) => visibleWidth(l)))
		const logoHeight = logoLines.length
		const midGap = 2

		// Allocation. Give the right column a bounded measure; let the logo
		// cell keep up to GUTTER_MAX of symmetric padding on each side; once
		// the right column hits RIGHT_MAX, any remaining slack returns to the
		// gutters so the box stays centered at very wide widths.
		const { span, rightColWidth } = computeHeaderLayout(width, logoWidth)

		// Compute how much room the version prefix takes so we can tell
		// buildInfoLines how much space remains for the folder before the
		// whole line would exceed the left column width.
		const versionStr = getVersion()
		const versionPrefixWidth = 1 + versionStr.length + 3 // "v" + version + " · "
		const folderMaxWidth = Math.max(4, span - versionPrefixWidth)

		const infoLines = buildInfoLines(theme, { folderMaxWidth, getBranch: this.getBranch })

		// Truncate each info line so it never exceeds the left column width.
		const infoLinesFitted = infoLines.map((line) => {
			const w = visibleWidth(line)
			return w > span ? truncateToWidth(line, span) : line
		})

		const rightLines = this.rightColumnLines(rightColWidth)

		// Left column: generous vertical padding plus centered logo + info lines
		const infoLineCount = infoLinesFitted.length
		const unitHeight = logoHeight + midGap + infoLineCount
		const minVerticalPad = 2
		const leftContentHeight = unitHeight + 2 * minVerticalPad
		const totalHeight = Math.max(rightLines.length, leftContentHeight)

		const logoTop = Math.floor((totalHeight - unitHeight) / 2)
		const infoRowStart = logoTop + logoHeight + midGap

		const accentBorder = (char: string) => accentOpen + char + RST_FG
		const result: string[] = []

		// Top border
		const borderInner = Math.max(0, width - 2)
		result.push(accentBorder(`┌${"─".repeat(borderInner)}┐`))

		for (let row = 0; row < totalHeight; row++) {
			let leftContent = ""
			if (row >= logoTop && row < logoTop + logoHeight) {
				leftContent = logoLines[row - logoTop]
			}
			if (row >= infoRowStart && row < infoRowStart + infoLineCount) {
				leftContent = infoLinesFitted[row - infoRowStart]
			}

			// Horizontally center content within the left cell span.
			const contentWidth = visibleWidth(leftContent)
			const hPad = Math.floor((span - contentWidth) / 2)
			const leftPadded = " ".repeat(hPad) + leftContent + " ".repeat(span - contentWidth - hPad)

			const rightContent = rightLines[row] || ""
			const rightVisible = visibleWidth(rightContent)
			const rightPadded = rightContent + " ".repeat(Math.max(0, rightColWidth - rightVisible))

			const line =
				accentBorder("│") +
				leftPadded +
				accentBorder("│") +
				" ".repeat(CELL_PAD) +
				rightPadded +
				" ".repeat(CELL_PAD) +
				accentBorder("│")

			result.push(line)
		}

		// Bottom border
		result.push(accentBorder(`└${"─".repeat(borderInner)}┘`))

		// On terminals narrower than the logo every body line would overflow;
		// pi-tui treats an over-wide line as a fatal crash, so hard-truncate
		// every row here.
		const fitted = result.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line))
		this.renderedRows = fitted.length

		// Christmas snowfall: drawn only into blank cells of the finished
		// header, never over borders, the logo, or tip text. Lines containing
		// double-width glyphs (a CJK folder/branch name) are skipped: the
		// overlay walker counts code points, which would drift from the
		// visible-column keys on such lines.
		if (!this.christmas) return fitted
		const cells = snowCells(this.artFrame, width, fitted.length)
		return fitted.map((line, row) => {
			// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are required for matching real terminal output
			const plainLength = [...line.replace(/\x1b\[[\d;]*m/g, "")].length
			if (plainLength !== visibleWidth(line)) return line
			return overlaySnow(line, cells, row, width)
		})
	}

	private rightColumnLines(rightColWidth: number): string[] {
		const { theme } = this
		const wrap = (text: string) => wrapTextWithAnsi(text, rightColWidth)
		const hrLine = theme.getFgAnsi("accent") + "─".repeat(Math.max(0, rightColWidth)) + RST_FG
		const notice = this.getRightColumnNotice?.()

		const promo = this.getPromo?.(theme)
		if (promo) {
			const under = notice ?? promo.secondary
			return [
				...(promo.label ? wrap(promo.label) : []),
				...promo.lines.flatMap(wrap),
				...(under ? [hrLine, ...wrap(under)] : []),
			]
		}

		const accentText = (text: string) => theme.fg("accent", text)
		const labelLine = "Kimchi's special:"
		const tip1Text = `Use ${accentText("/ferment <objective>")} to implement a task and open its PR.`
		const tip2Text =
			notice ?? "Ferment opens a PR, then watches and fixes CI failures and review feedback automatically."
		return [...wrap(labelLine), ...wrap(tip1Text), hrLine, ...wrap(tip2Text)]
	}
}
