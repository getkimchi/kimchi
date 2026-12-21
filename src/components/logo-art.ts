import type { Theme } from "@earendil-works/pi-coding-agent"
import { RST_FG, TRUECOLOR } from "../ansi.js"
import { isChristmasActive } from "../config/christmas-config.js"
import { getFolder, getGitBranch, getVersion } from "../utils.js"

let cachedVersion: string | undefined

/** Truncate a file-system path to fit `maxWidth` while preserving the basename. */
export function truncatePath(path: string, maxWidth: number): string {
	if (path.length <= maxWidth) return path

	const lastSlash = path.lastIndexOf("/")
	if (lastSlash <= 0 || lastSlash >= path.length - 1) {
		return `${path.slice(0, Math.max(0, maxWidth - 3))}...`
	}

	const dir = path.slice(0, lastSlash)
	const basename = path.slice(lastSlash + 1)
	const ellipsis = "..."
	const sep = "/"
	const minPrefixLen = 1

	// Try: dirPrefix + ".../" + basename
	for (
		let prefixLen = Math.min(dir.length, maxWidth - ellipsis.length - sep.length - basename.length);
		prefixLen >= minPrefixLen;
		prefixLen--
	) {
		const candidate = dir.slice(0, prefixLen) + ellipsis + sep + basename
		if (candidate.length <= maxWidth) return candidate
	}

	// Fall back to simple right truncation
	return `${path.slice(0, Math.max(0, maxWidth - 3))}...`
}

// The pepper mark columns, shared by the full word-art and the compact
// variant so the two can't drift apart.
const PEPPER_ROWS = ["     █▀", "    ███", "▄  ▄███", "▀████▀"]

// The "kimchi" word-art columns that follow the pepper in the full logo.
const WORD_ROWS = [
	"  █  █ ▀█▀ █▄ ▄█ ▄▀▀ █  █ ▀█▀",
	"  █▀▄   █  █ ▀ █ █   █▀▀█  █",
	"  █  █  █  █   █ █▄▄ █  █  █",
	"   ▀  ▀ ▀▀▀ ▀   ▀  ▀▀ ▀  ▀ ▀▀▀",
]

// ── Christmas mode art ──────────────────────────────────────────────────
// A Santa hat drawn above the pepper mark: red cone flopping right, white
// trim sitting on the pepper's stem, pompom twinkling with the animation frame.
// See config/christmas-config.ts for the season gate.
const SANTA_HAT_POMPOM_A = "▄▀▄"
const SANTA_HAT_POMPOM_B = "▀▄▀"
const SANTA_HAT_CONE_ROW = "   ▄▄█████▀▀"
const SANTA_HAT_TRIM_ROW = " ▀▀▀▀▀▀▀▀▀▀▀"
/** Pompom twinkle period: one shape swap every 4 animation frames (~0.8s at
 *  the header snow cadence) — gentle, not strobing. */
const SANTA_HAT_TWINKLE_FRAMES = 4

const SANTA_RED_FG = TRUECOLOR ? "\x1b[38;2;211;47;47m" : "\x1b[38;5;196m"
const SANTA_WHITE_FG = TRUECOLOR ? "\x1b[38;2;245;245;245m" : "\x1b[38;5;231m"

export interface LogoArtOptions {
	/** Draw the Christmas Santa hat above the pepper (season-gated). */
	christmas?: boolean
	/** Animation frame driving the pompom twinkle. */
	frame?: number
}

/** The three Santa-hat rows, colorized, each padded to `padTo` visible
 *  columns so every logo line has uniform width and the layout's per-line
 *  centering keeps the hat aligned over the pepper. */
export function buildSantaHatLines(frame: number, padTo: number): string[] {
	const pompom = Math.floor(frame / SANTA_HAT_TWINKLE_FRAMES) % 2 === 0 ? SANTA_HAT_POMPOM_A : SANTA_HAT_POMPOM_B
	const rows = [
		{ text: `       ${pompom}`, color: SANTA_WHITE_FG },
		{ text: SANTA_HAT_CONE_ROW, color: SANTA_RED_FG },
		{ text: SANTA_HAT_TRIM_ROW, color: SANTA_WHITE_FG },
	]
	return rows.map(({ text, color }) => {
		const pad = " ".repeat(Math.max(0, padTo - [...text].length))
		return `${color}${text}${RST_FG}${pad}`
	})
}

/** Plain (uncolorized) Santa-hatted pepper mark — the hat + pepper rows
 *  only, reused by the Christmas snow globe. */
export function plainChristmasPepperRows(): string[] {
	return [`       ${SANTA_HAT_POMPOM_A}`, SANTA_HAT_CONE_ROW, SANTA_HAT_TRIM_ROW, ...PEPPER_ROWS]
}

export function buildLogoLines(theme: Theme, opts: LogoArtOptions = {}): string[] {
	const L = theme.getFgAnsi("accent")
	const G = theme.getFgAnsi("bashMode")
	const body = [
		`${G}${PEPPER_ROWS[0]}${RST_FG}${L}${WORD_ROWS[0]}${RST_FG}`,
		...PEPPER_ROWS.slice(1).map((pepper, i) => `${L}${pepper}${WORD_ROWS[i + 1]}${RST_FG}`),
	]
	if (opts.christmas ?? isChristmasActive()) {
		// Pad the hat to the widest body row so per-line centering keeps the
		// hat aligned over the pepper (rows share column 0 within the span).
		const padTo = Math.max(...body.map(artWidth))
		return [...buildSantaHatLines(opts.frame ?? 0, padTo), ...body]
	}
	return body
}

/** Visible width of ANSI-colorized art lines (single-width glyphs only). */
function artWidth(line: string): number {
	// The logo art is built exclusively from single-width box-drawing glyphs,
	// so stripping SGR sequences and counting code points is exact here.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences are required for matching real terminal output
	return [...line.replace(/\x1b\[[\d;]*m/g, "")].length
}

/**
 * Pepper-only variant of the logo art for narrow terminals where the full
 * word-art would leave no room for the rest of the header.
 */
export function buildCompactLogoLines(theme: Theme, opts: LogoArtOptions = {}): string[] {
	const L = theme.getFgAnsi("accent")
	const G = theme.getFgAnsi("bashMode")
	const body = [`${G}${PEPPER_ROWS[0]}${RST_FG}`, ...PEPPER_ROWS.slice(1).map((pepper) => `${L}${pepper}${RST_FG}`)]
	if (opts.christmas ?? isChristmasActive()) {
		// Hat rows (12 wide) are wider than the bare pepper (7): pad the
		// pepper rows to the same width so per-line centering stays aligned.
		const width = Math.max(...body.map(artWidth), SANTA_HAT_CONE_ROW.length)
		const paddedBody = body.map((line) => {
			const pad = " ".repeat(Math.max(0, width - artWidth(line)))
			return `${line}${pad}`
		})
		return [...buildSantaHatLines(opts.frame ?? 0, width), ...paddedBody]
	}
	return body
}

export function buildInfoLines(
	theme: Theme,
	{ folderMaxWidth, getBranch }: { folderMaxWidth?: number; getBranch?(): string | undefined } = {},
): string[] {
	if (!cachedVersion) cachedVersion = getVersion()
	const dim = theme.getFgAnsi("dim")
	const branchColor = theme.getFgAnsi("mdLink")
	let folder = getFolder()
	if (folderMaxWidth !== undefined && folder.length > folderMaxWidth) {
		folder = truncatePath(folder, folderMaxWidth)
	}
	const branch = getBranch ? getBranch() : getGitBranch()
	const vdot = ` ${dim}·${RST_FG} `
	const lines: string[] = [`${dim}v${cachedVersion}${RST_FG}${vdot}${dim}${folder}${RST_FG}`]
	if (branch) {
		lines.push(`${branchColor}${branch}${RST_FG}`)
	}
	return lines
}
