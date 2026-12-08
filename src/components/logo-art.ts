import type { Theme } from "@earendil-works/pi-coding-agent"
import { RST_FG } from "../ansi.js"
import { startFolderLabel } from "../commands/remote-start-decision.js"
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

/**
 * One-line pixel cloud before REMOTE in the header and status line (block characters, not an emoji).
 * Same glyph as the window/tab title (`REMOTE_TITLE_ICON`) so every surface agrees.
 */
export const REMOTE_CLOUD_ICON = "▄▀█▀▄"

export function buildInfoLines(
	theme: Theme,
	{ folderMaxWidth, getBranch }: { folderMaxWidth?: number; getBranch?(): string | undefined } = {},
): string[] {
	if (!cachedVersion) cachedVersion = getVersion()
	const dim = theme.getFgAnsi("dim")
	const branchColor = theme.getFgAnsi("mdLink")
	const workspace = readRemoteWorkspacePresentation()
	let folder = workspace ? startFolderLabel(workspace) : getFolder()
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
		lines.push(`${branchColor}${REMOTE_CLOUD_ICON} REMOTE · ${workspace.workspaceName}${RST_FG}`)
	} else {
		lines.push(`${branchColor}LOCAL${RST_FG}`)
	}
	lines.push(`${dim}v${cachedVersion}${RST_FG}${vdot}${dim}${folder}${RST_FG}`)
	if (branch) {
		const worktreeLabel = workspace?.worktree ? "on" : "off"
		lines.push(`${branchColor}${branch}${RST_FG}${dim} (default) · Worktree ${worktreeLabel}${RST_FG}`)
	}
	return lines
}
