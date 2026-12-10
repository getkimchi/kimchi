import type { Component } from "@earendil-works/pi-tui"
import { matchesKey } from "@earendil-works/pi-tui"
import { fg } from "../../../ansi.js"
import { formatRelativeTime } from "../../../components/relative-time.js"
import type { QuotaUsage } from "../../../sandbox/cloud/types.js"
import { truncateLinesToWidth } from "../../../truncate-lines.js"
import type { TeleportContext } from "../types.js"
import { formatK8sBytes, formatMillicores } from "./format-bytes.js"
import { type QuotaInput, quotaLines, settleQuota } from "./quota-footer.js"
import type { CombinedStatus, SessionRow } from "./sessions-table.js"
import type { WorkspaceRow } from "./workspaces-table.js"

// Must match the maxHeight in the overlay options below. The panel sizes its
// scrollable viewport so that the bordered chrome fits inside maxHeight, and
// always emits the same line count regardless of selection, which keeps
// the pi-tui overlay compositor from shifting the chat content underneath.
const MAX_HEIGHT_PCT = 0.8

// Lines outside the scrollable body:
//   top border (1) + header (1) + divider (1)
//   + top scroll indicator (1) + bottom scroll indicator (1)
//   + quota summary or empty rows (2) + hint (1) + bottom border (1)
const CHROME_LINES = 9

/** A session nested under a workspace. Structurally identical to SessionRow. */
export type RemoteSessionNode = SessionRow

export interface RemoteWorkspaceNode {
	row: WorkspaceRow
	/** Visible sessions, already sorted by lastActivityAt desc. */
	sessions: RemoteSessionNode[]
	/** True when the worker could not be reached (auth/listSessions failed). */
	unreachable: boolean
}

export type RemoteSessionsResult =
	| { action: "open-terminal"; node: RemoteWorkspaceNode }
	| { action: "new-session"; node: RemoteWorkspaceNode }
	| { action: "open-session"; node: RemoteSessionNode }
	| { action: "create-workspace" }

interface PickerTui {
	requestRender(force?: boolean): void
	terminal: { rows: number; cols?: number }
}

type View = { level: "workspaces" } | { level: "sessions"; workspace: RemoteWorkspaceNode; workspaceIndex: number }

function formatAbsoluteTime(d: Date): string {
	// Stable, locale-independent representation for the details view.
	return d
		.toISOString()
		.replace("T", " ")
		.replace(/\.\d{3}Z$/, " UTC")
}

function dim(s: string): string {
	return `\x1b[2m${s}\x1b[22m`
}

function pad(s: string, width: number): string {
	if (s.length >= width) return s
	return s + " ".repeat(width - s.length)
}

function truncate(s: string, width: number): string {
	if (s.length <= width) return s
	if (width <= 1) return s.slice(0, width)
	return `${s.slice(0, width - 1)}…`
}

function computeVisibleWindow(selected: number, total: number, maxVisible: number): { start: number; end: number } {
	if (total <= maxVisible) return { start: 0, end: total }
	const half = Math.floor(maxVisible / 2)
	let start = selected - half
	if (start < 0) start = 0
	if (start + maxVisible > total) start = total - maxVisible
	return { start, end: start + maxVisible }
}

const STATUS_LABEL: Record<CombinedStatus, string> = {
	active: "active",
	disconnected: "disconnected",
	idle: "idle",
	completed: "completed",
	unreachable: "unreachable",
}

function statusLabel(s: CombinedStatus): string {
	const text = STATUS_LABEL[s]
	switch (s) {
		case "active":
			return fg("36", text)
		case "disconnected":
			return fg("33", text)
		case "unreachable":
			return fg("31", text)
		case "idle":
		case "completed":
			return dim(text)
	}
}

const HEADERS = {
	name: "WORKSPACE",
	session: "SESSION",
	sessions: "SESSIONS",
	status: "STATUS",
	lastActivity: "LAST ACTIVITY",
}

const MIN_COL_WIDTH = 8
/** Spaces between table columns (SESSIONS / STATUS / LAST ACTIVITY especially). */
const COL_GAP = "   "
const COL_GAP_WIDTH = COL_GAP.length

type Entry =
	| { kind: "new-workspace" }
	| { kind: "workspace"; node: RemoteWorkspaceNode }
	| { kind: "session"; node: RemoteSessionNode }

const NEW_WORKSPACE_LABEL = "+ Create new workspace"

function entryStatus(entry: Entry): CombinedStatus {
	if (entry.kind === "new-workspace") return "idle"
	if (entry.kind === "session") return entry.node.status
	return entry.node.unreachable ? "unreachable" : entry.node.row.status
}

function entryLastActivity(entry: Entry): Date | undefined {
	if (entry.kind === "new-workspace") return undefined
	return entry.kind === "session" ? entry.node.lastActivityAt : entry.node.row.lastActivityAt
}

function entryNameText(entry: Entry): string {
	if (entry.kind === "new-workspace") return NEW_WORKSPACE_LABEL
	if (entry.kind === "workspace") {
		const name = entry.node.row.displayName || entry.node.row.name || "-"
		const count = entry.node.sessions.length
		if (count === 0) return name
		return `${name} ›`
	}
	return entry.node.sessionName || "-"
}

export class RemoteSessionsPanel implements Component {
	private selectedIndex = 0
	private view: View = { level: "workspaces" }
	private readonly now = new Date()
	/** Details overlay for the selected entry, toggled with `i`. */
	private showDetails = false
	private quota: QuotaUsage | undefined
	private disposed = false

	constructor(
		readonly nodes: RemoteWorkspaceNode[],
		private readonly tui: PickerTui,
		private readonly done: (result: RemoteSessionsResult | undefined) => void,
		/** Org/user quota for the footer summary — a settled value or an
		 *  in-flight (pre-caught) fetch that fills the footer when it settles.
		 *  Undefined omits it. */
		quota?: QuotaInput,
	) {
		// Land on the first real workspace when present; keep create selected when empty.
		this.selectedIndex = nodes.length > 0 ? 1 : 0
		settleQuota(quota, {
			isDisposed: () => this.disposed,
			set: (q) => {
				this.quota = q
			},
			requestRender: () => this.tui.requestRender(),
		})
	}

	private entries(): Entry[] {
		if (this.view.level === "sessions") {
			return this.view.workspace.sessions.map((session) => ({ kind: "session" as const, node: session }))
		}
		return [{ kind: "new-workspace" }, ...this.nodes.map((node) => ({ kind: "workspace" as const, node }))]
	}

	/** Map a workspaces-list selection index to the underlying `nodes` index. */
	private workspaceIndexFromSelection(selectedIndex: number): number {
		return selectedIndex - 1
	}

	private drillIntoWorkspace(selectedIndex: number): void {
		const node = this.nodes[this.workspaceIndexFromSelection(selectedIndex)]
		if (!node) return
		this.view = { level: "sessions", workspace: node, workspaceIndex: selectedIndex }
		this.selectedIndex = 0
		this.tui.requestRender()
	}

	private drillOut(): boolean {
		if (this.view.level !== "sessions") return false
		this.selectedIndex = this.view.workspaceIndex
		this.view = { level: "workspaces" }
		this.tui.requestRender()
		return true
	}

	handleInput(data: string): void {
		if (matchesKey(data, "i")) {
			const entry = this.entries()[this.selectedIndex]
			if (!entry || entry.kind === "new-workspace") return
			this.showDetails = !this.showDetails
			this.tui.requestRender()
			return
		}
		if (this.showDetails) {
			// While the details view is open, only close keys act.
			if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "x")) {
				this.showDetails = false
				this.tui.requestRender()
			}
			return
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selectedIndex = Math.min(this.entries().length - 1, this.selectedIndex + 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "right")) {
			if (this.view.level !== "workspaces") return
			const entry = this.entries()[this.selectedIndex]
			if (entry?.kind !== "workspace") return
			this.drillIntoWorkspace(this.selectedIndex)
			return
		}
		if (matchesKey(data, "left")) {
			this.drillOut()
			return
		}
		if (matchesKey(data, "return") || matchesKey(data, "c")) {
			if (this.view.level === "workspaces" && matchesKey(data, "c")) {
				this.done({ action: "create-workspace" })
				return
			}
			const entry = this.entries()[this.selectedIndex]
			if (!entry) return
			if (entry.kind === "new-workspace") {
				this.done({ action: "create-workspace" })
				return
			}
			if (matchesKey(data, "c")) return
			if (entry.kind === "workspace") {
				this.done({ action: "open-terminal", node: entry.node })
			} else {
				if (entry.node.sessionName === "") return
				this.done({ action: "open-session", node: entry.node })
			}
			return
		}
		if (matchesKey(data, "n")) {
			let workspace: RemoteWorkspaceNode | undefined
			if (this.view.level === "sessions") {
				workspace = this.view.workspace
			} else {
				const entry = this.entries()[this.selectedIndex]
				if (entry?.kind === "workspace") workspace = entry.node
			}
			if (!workspace) return
			this.done({ action: "new-session", node: workspace })
			return
		}
		if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "x")) {
			if (this.drillOut()) return
			this.done(undefined)
		}
	}

	private detailsFields(entry: Entry): [string, string][] {
		const rel = (d?: Date) => (d ? formatRelativeTime(d, this.now) : "-")
		const abs = (d?: Date) => (d ? formatAbsoluteTime(d) : "-")
		if (entry.kind === "new-workspace") {
			return [
				["Type", "action"],
				["Action", "Create a new remote workspace"],
			]
		}
		if (entry.kind === "workspace") {
			const { row } = entry.node
			return [
				["Type", "workspace"],
				["Name", row.name || "-"],
				["ID", row.id],
				["Host", row.host || "-"],
				["CPU", row.cpuMillicores !== undefined ? formatMillicores(row.cpuMillicores) : "-"],
				["RAM", row.ramBytes !== undefined ? formatK8sBytes(row.ramBytes) : "-"],
				["Storage", row.pvcSizeBytes !== undefined ? formatK8sBytes(row.pvcSizeBytes) : "-"],
				["Status", entry.node.unreachable ? "unreachable" : row.status],
				["Sessions", String(row.sessionCount)],
				["Created", abs(row.createdAt)],
				["Last activity", `${rel(row.lastActivityAt)} (${abs(row.lastActivityAt)})`],
			]
		}
		const parent =
			this.view.level === "sessions" ? this.view.workspace : this.nodes.find((n) => n.sessions.includes(entry.node))
		return [
			["Type", "session"],
			["Session", entry.node.sessionName || "-"],
			["Workspace", entry.node.workspaceName || "-"],
			["Workspace ID", entry.node.workspaceId],
			["Workspace Host", parent?.row.host || "-"],
			["Status", entry.node.status],
			["Client connected", entry.node.clientConnected ? "yes" : "no"],
			["Last activity", `${rel(entry.node.lastActivityAt)} (${abs(entry.node.lastActivityAt)})`],
		]
	}

	render(width: number): string[] {
		const entries = this.entries()
		const b = (s: string) => fg("2", s)
		const innerW = Math.max(1, width - 2)
		const contentW = innerW - 2

		const lastLabel = (entry: Entry) => {
			const d = entryLastActivity(entry)
			return d ? formatRelativeTime(d, this.now) : "-"
		}

		const nameHeader = this.view.level === "sessions" ? HEADERS.session : HEADERS.name
		const showSessionsCol = this.view.level === "workspaces"
		const tableEntries = entries.filter((e) => e.kind !== "new-workspace")
		const sessionsLabel = (entry: Entry): string => {
			if (entry.kind !== "workspace") return ""
			return String(entry.node.row.sessionCount)
		}
		const statusWidth = Math.max(
			HEADERS.status.length,
			...(tableEntries.length ? tableEntries.map((e) => STATUS_LABEL[entryStatus(e)].length) : [1]),
			1,
		)
		const lastWidth = Math.max(
			HEADERS.lastActivity.length,
			...(tableEntries.length ? tableEntries.map((e) => lastLabel(e).length) : [1]),
			1,
		)
		const sessionsWidth = showSessionsCol
			? Math.max(
					HEADERS.sessions.length,
					...(tableEntries.length ? tableEntries.map((e) => sessionsLabel(e).length) : [1]),
					1,
				)
			: 0

		// Name is the only flex column.
		const gapCount = showSessionsCol ? 3 : 2
		const fixedNoFlex =
			2 /* prefix */ + statusWidth + lastWidth + (showSessionsCol ? sessionsWidth : 0) + gapCount * COL_GAP_WIDTH
		const nameW = Math.max(MIN_COL_WIDTH, contentW - fixedNoFlex)

		const headerCells = showSessionsCol
			? [
					pad(nameHeader, nameW),
					pad(HEADERS.sessions, sessionsWidth),
					pad(HEADERS.status, statusWidth),
					HEADERS.lastActivity,
				]
			: [pad(nameHeader, nameW), pad(HEADERS.status, statusWidth), HEADERS.lastActivity]
		const headerLine = headerCells.join(COL_GAP)

		const ansiRow = (content: string, rawLen: number) =>
			`${b("│")} ${content}${" ".repeat(Math.max(0, contentW - rawLen))} ${b("│")}`
		const emptyRow = () => `${b("│")}${" ".repeat(innerW)}${b("│")}`

		const formatPlain = (entry: Entry): string => {
			const name = pad(truncate(entryNameText(entry), nameW), nameW)
			const status = pad(STATUS_LABEL[entryStatus(entry)], statusWidth)
			const last = pad(lastLabel(entry), lastWidth)
			if (!showSessionsCol) return [name, status, last].join(COL_GAP)
			const sessions = pad(sessionsLabel(entry), sessionsWidth)
			return [name, sessions, status, last].join(COL_GAP)
		}

		const formatStyled = (entry: Entry): { styled: string; plainLen: number } => {
			const name = pad(truncate(entryNameText(entry), nameW), nameW)
			const statusPlain = STATUS_LABEL[entryStatus(entry)]
			const statusPadding = " ".repeat(Math.max(0, statusWidth - statusPlain.length))
			const statusCell = `${statusLabel(entryStatus(entry))}${statusPadding}`
			const last = pad(lastLabel(entry), lastWidth)
			if (!showSessionsCol) {
				const styled = [name, statusCell, last].join(COL_GAP)
				const plainCombined = [name, pad(statusPlain, statusWidth), last].join(COL_GAP)
				return { styled, plainLen: plainCombined.length }
			}
			const sessions = pad(sessionsLabel(entry), sessionsWidth)
			const styled = [name, sessions, statusCell, last].join(COL_GAP)
			const plainCombined = [name, sessions, pad(statusPlain, statusWidth), last].join(COL_GAP)
			return { styled, plainLen: plainCombined.length }
		}

		const formatNewWorkspaceRow = (isSelected: boolean): { content: string; rawLen: number } => {
			const label = NEW_WORKSPACE_LABEL
			if (isSelected) {
				const raw = `> ${label}`
				return { content: fg("36", raw), rawLen: raw.length }
			}
			// Match ordinary workspace rows: plain text when not selected (no accent).
			return { content: `  ${label}`, rawLen: label.length + 2 }
		}

		const lines: string[] = []

		const titleText =
			this.view.level === "sessions"
				? ` Remote workspace: ${this.view.workspace.row.displayName || this.view.workspace.row.name || "Sessions"} `
				: " Remote workspaces "
		const borderLen = Math.max(0, innerW - titleText.length)
		const leftB = Math.floor(borderLen / 2)
		const rightB = borderLen - leftB
		lines.push(`${b(`╭${"─".repeat(leftB)}`)}${dim(titleText)}${b(`${"─".repeat(rightB)}╮`)}`)

		if (this.showDetails) {
			const entry = entries[this.selectedIndex]
			const detailTitle = entry ? `  ${entry.kind}: ${entryNameText(entry).replace(/ ›$/, "")}` : ""
			const titleClipped = truncate(detailTitle, contentW)
			lines.push(ansiRow(dim(titleClipped), titleClipped.length))
		} else {
			lines.push(ansiRow(dim(`  ${headerLine}`), headerLine.length + 2))
		}
		lines.push(b(`├${"─".repeat(innerW)}┤`))

		// Viewport height derived from MAX_HEIGHT_PCT so the panel always emits
		// exactly `viewportRows + 2 indicator rows` of body output regardless of
		// selection or entries count — this prevents the row-shift that would
		// otherwise jostle chat content underneath as the user navigates.
		const overlayMaxRows = Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT)
		const viewportRows = Math.max(1, overlayMaxRows - CHROME_LINES)

		if (this.showDetails) {
			const entry = entries[this.selectedIndex]
			if (entry) {
				const fields = this.detailsFields(entry)
				const labelW = Math.max(...fields.map(([k]) => k.length))
				const rowText = (k: string, v: string) => `  ${pad(k, labelW)}  ${truncate(v, contentW - labelW - 4)}`
				lines.push(emptyRow())
				const shown = fields.slice(0, viewportRows)
				for (const [k, v] of shown) {
					const text = rowText(k, v)
					lines.push(ansiRow(dim(text), text.length))
				}
				for (let i = shown.length; i < viewportRows; i++) lines.push(emptyRow())
				lines.push(emptyRow())
			}
		} else if (entries.length === 0) {
			lines.push(emptyRow())
			const text = "  (no sessions in this workspace)"
			lines.push(ansiRow(dim(text), text.length))
			for (let i = 1; i < viewportRows; i++) lines.push(emptyRow())
			lines.push(emptyRow())
		} else {
			const { start, end } = computeVisibleWindow(this.selectedIndex, entries.length, viewportRows)

			if (start > 0) {
				const text = `  ↑ ${start} more`
				lines.push(ansiRow(dim(text), text.length))
			} else {
				lines.push(emptyRow())
			}

			for (let i = start; i < end; i++) {
				const entry = entries[i] as Entry
				const isSelected = i === this.selectedIndex
				if (entry.kind === "new-workspace") {
					const row = formatNewWorkspaceRow(isSelected)
					lines.push(ansiRow(row.content, row.rawLen))
					continue
				}
				if (isSelected) {
					const plain = formatPlain(entry)
					const raw = `> ${plain}`
					lines.push(ansiRow(fg("36", raw), raw.length))
				} else {
					const { styled, plainLen } = formatStyled(entry)
					lines.push(ansiRow(`  ${styled}`, plainLen + 2))
				}
			}
			for (let i = end - start; i < viewportRows; i++) lines.push(emptyRow())

			if (end < entries.length) {
				const text = `  ↓ ${entries.length - end} more`
				lines.push(ansiRow(dim(text), text.length))
			} else {
				lines.push(emptyRow())
			}
		}

		// Reserved footer lines: the quota summary (user line + org line) when
		// available, otherwise empty rows — the panel always emits the same
		// line count either way.
		for (const line of quotaLines(this.quota)) {
			if (line) {
				const text = truncate(`  ${line}`, contentW)
				lines.push(ansiRow(dim(text), text.length))
			} else {
				lines.push(emptyRow())
			}
		}
		const hint = this.showDetails
			? "i: back  esc/q/x: close details"
			: this.view.level === "sessions"
				? "←: workspaces  ↑/↓: navigate  enter: open  n: new session  i: details  esc: back"
				: "↑/↓: navigate  enter: open/create  c: create workspace  →: sessions  n: new session  i: details  esc: close"
		lines.push(ansiRow(dim(`  ${hint}`), hint.length + 2))
		lines.push(b(`╰${"─".repeat(innerW)}╯`))

		return truncateLinesToWidth(lines, width)
	}

	invalidate(): void {}
	dispose(): void {
		this.disposed = true
	}
}

export function createRemoteSessionsPanel(
	nodes: RemoteWorkspaceNode[],
	tui: PickerTui,
	done: (result: RemoteSessionsResult | undefined) => void,
	quota?: QuotaInput,
): RemoteSessionsPanel & { dispose(): void } {
	return new RemoteSessionsPanel(nodes, tui, done, quota)
}

export function pickRemoteSessions(
	ctx: TeleportContext,
	nodes: RemoteWorkspaceNode[],
	quota?: QuotaInput,
): Promise<RemoteSessionsResult | undefined> {
	return ctx.ui.custom<RemoteSessionsResult | undefined>(
		(tui, _theme, _kb, done) => new RemoteSessionsPanel(nodes, tui, done, quota),
		{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%" } },
	)
}
