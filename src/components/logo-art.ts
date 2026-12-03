import type { Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { RST_FG } from "../ansi.js"
import { displayBranch, readRemoteWorkspacePresentation } from "../extensions/remote-workspace-prototype-context.js"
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

export function buildLogoLines(theme: Theme): string[] {
	const L = theme.getFgAnsi("accent")
	const G = theme.getFgAnsi("bashMode")
	return [
		`${G}${PEPPER_ROWS[0]}${RST_FG}${L}${WORD_ROWS[0]}${RST_FG}`,
		...PEPPER_ROWS.slice(1).map((pepper, i) => `${L}${pepper}${WORD_ROWS[i + 1]}${RST_FG}`),
	]
}

/**
 * Pepper-only variant of the logo art for narrow terminals where the full
 * word-art would leave no room for the rest of the header.
 */
export function buildCompactLogoLines(theme: Theme): string[] {
	const L = theme.getFgAnsi("accent")
	const G = theme.getFgAnsi("bashMode")
	return [`${G}${PEPPER_ROWS[0]}${RST_FG}`, ...PEPPER_ROWS.slice(1).map((pepper) => `${L}${pepper}${RST_FG}`)]
}

/** Single-column cloud, used when there is no room for the block-art cloud. Never the double-width emoji form. */
export const REMOTE_ICON = "\u2601"

/**
 * Block-art cloud for the Remote header, three rows tall like the pepper logo. The REMOTE label sits on the
 * middle row, so the cloud is vertically centred on it. All rows are the same width.
 */
export const CLOUD_ART = ["  ▄██▄▄  ", "▄███████▄", " ▀▀▀▀▀▀▀ "] as const
const CLOUD_GAP = "  "

/**
 * The "cloud + REMOTE label" block as equal-width rows. Each header line is centred on its own, so equal
 * widths are what keep the cloud's rows lined up. Falls back to a single line with the small glyph when the
 * block would not fit in `maxWidth`.
 */
export function buildRemoteLabelLines(label: string, color: string, maxWidth?: number): string[] {
	const artWidth = visibleWidth(CLOUD_ART[0])
	const blockWidth = artWidth + CLOUD_GAP.length + visibleWidth(label)
	if (maxWidth !== undefined && blockWidth > maxWidth) return [`${color}${REMOTE_ICON} ${label}${RST_FG}`]
	const middle = Math.floor(CLOUD_ART.length / 2)
	return CLOUD_ART.map((row, index) => {
		const text = index === middle ? `${CLOUD_GAP}${label}` : ""
		const padding = " ".repeat(blockWidth - artWidth - visibleWidth(text))
		return `${color}${row}${text}${padding}${RST_FG}`
	})
}

export function buildInfoLines(
	theme: Theme,
	{
		folderMaxWidth,
		maxWidth,
		getBranch,
	}: { folderMaxWidth?: number; maxWidth?: number; getBranch?(): string | undefined } = {},
): string[] {
	if (!cachedVersion) cachedVersion = getVersion()
	const dim = theme.getFgAnsi("dim")
	const branchColor = theme.getFgAnsi("mdLink")
	const workspace = readRemoteWorkspacePresentation()
	let folder = workspace ? (workspace.startsInHome ? "~" : "/sandbox") : getFolder()
	if (folderMaxWidth !== undefined && folder.length > folderMaxWidth) {
		folder = truncatePath(folder, folderMaxWidth)
	}
	// Remote: the label leads, then version and sandbox path, then the branch this session started from
	// (picked at startup). Local: version and folder, then the checked-out branch.
	// The "main" display name applies to the Remote session's branch only. The local header shows the real
	// checkout, which must stay exactly what git reports.
	const branch = workspace
		? workspace.branch === undefined
			? undefined
			: displayBranch(workspace.branch)
		: getBranch
			? getBranch()
			: getGitBranch()
	const vdot = ` ${dim}·${RST_FG} `
	const lines: string[] = []
	if (workspace) {
		// A cloud to the left of the label marks the session as remote; the label sits on its middle row.
		lines.push(...buildRemoteLabelLines(`REMOTE · ${workspace.workspaceName}`, branchColor, maxWidth))
	}
	lines.push(`${dim}v${cachedVersion}${RST_FG}${vdot}${dim}${folder}${RST_FG}`)
	if (branch) {
		lines.push(`${branchColor}${branch}${RST_FG}`)
	}
	return lines
}
