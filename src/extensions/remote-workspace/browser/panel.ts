import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../../../components/relative-time.js"
import type { QuotaUsage } from "../../../sandbox/cloud/types.js"
import { truncateLinesToWidth } from "../../../truncate-lines.js"
import { withRawInputCapture } from "../../shared-input.js"
import type { TeleportContext } from "../../teleport/types.js"
import { formatK8sBytes, formatVcpu } from "../../teleport/ui/format-bytes.js"
import { type QuotaInput, quotaLines, settleQuota } from "../../teleport/ui/quota-footer.js"
import type { CombinedStatus } from "../../teleport/ui/sessions-table.js"
import type { WorkspaceRow } from "../../teleport/ui/workspaces-table.js"
import type { RemoteSessionNode, RemoteWorkspaceNode } from "../service.js"
import { cell, fitColumns, GAP, packHint, type TableColumn } from "./layout.js"
import { decodeSearchText, matchesQuery, type SearchState } from "./search.js"

// Must match the maxHeight in the overlay options below. The panel sizes its
// viewport so the frame fits inside maxHeight, and emits the same line count
// in every state at one width, so the overlay never shifts the chat below it.
const MAX_HEIGHT_PCT = 0.8

// Lines outside the scrollable body and the hint: top border, search line,
// header, divider, two scroll indicators, message line and the bottom border.
const FIXED_CHROME_LINES = 8

export type RemoteWorkspaceResult =
	| { action: "open-terminal"; node: RemoteWorkspaceNode }
	| { action: "delete-workspace"; node: RemoteWorkspaceNode }
	| { action: "rename-workspace"; node: RemoteWorkspaceNode }
	| { action: "new-session"; node: RemoteWorkspaceNode }
	| { action: "open-session"; node: RemoteSessionNode }
	| { action: "stop-session"; node: RemoteSessionNode }
	| { action: "resume-chat"; node: RemoteWorkspaceNode }
	| { action: "create-workspace" }

export interface PanelMessage {
	text: string
	severity: "info" | "warning"
}

/** What the panel shows when it opens. */
export interface PanelStart {
	/** The workspace to select; the first one when it is not in the list. */
	selectedId?: string
	/** The result of the last action, until the next key. */
	message?: PanelMessage
}

interface PickerTui {
	requestRender(force?: boolean): void
	terminal: { rows: number; cols?: number }
}

export const CREATE_ROW = "+ Create new workspace"
/** Pinned first on the sessions level: the remote kimchi's own /resume picker lists every saved chat. */
export const RESUME_ROW = "+ Resume a saved chat"
export const NO_SESSIONS_NOTE = "(no sessions in this workspace)"
export const PLAIN_NOTE = "Running sessions need tmux in the workspace."
export const HIBERNATED_NOTE = "Hibernated: no running sessions. Saved chats are kept."
export const STARTING_NOTE = "This workspace is still starting. Its sessions show when it is ready."

const ESCAPE = "\x1b"

/** Delete and stop confirms put Cancel first, so a quick Enter never deletes or stops. */
export const DELETE_CANCEL = "Cancel"
export const DELETE_WORKSPACE_NOTE = "Its sessions stop. You can restore it in the Kimchi console for 30 days."
export const UNREACHABLE_HINT = "Could not reach this workspace."

/** Shown in the modal when `→` cannot open a workspace's sessions. */
export const ARROW_MESSAGE = {
	failed: "This workspace failed. Delete it, or open the console for details.",
	deleting: "This workspace is being deleted.",
	unreachable: "Could not reach this workspace. Press Enter to wake it and open a shell.",
} as const

const WORKSPACE_HINT = [
	["enter: open shell", "→: sessions", "n: new session", "c: create"],
	["/: search", "i: details", "d: delete", "r: rename", "esc: close"],
]
const SESSION_HINT = [
	["←: workspaces", "enter: open", "n: new session", "/: search"],
	["i: details", "d: stop", "esc: back"],
]
// The pinned rows have nothing to describe, stop, rename or delete.
const CREATE_ROW_HINT = [["enter: create", "/: search", "esc: close"]]
const RESUME_ROW_HINT = [["←: workspaces", "enter: open", "n: new session", "/: search"], ["esc: back"]]
// Each level names only the arrow that works there.
const WORKSPACE_SEARCH_HINT = [["type to filter", "↑/↓: move", "enter: open", "→: open", "esc: clear search"]]
const SESSION_SEARCH_HINT = [["type to filter", "↑/↓: move", "enter: open", "←: back", "esc: clear search"]]
const DETAILS_HINT = [["i: back", "esc/q/x: close details"]]
// Every hint gets the same number of rows, so switching state never changes the height.
const ALL_HINTS = [
	WORKSPACE_HINT,
	SESSION_HINT,
	CREATE_ROW_HINT,
	RESUME_ROW_HINT,
	WORKSPACE_SEARCH_HINT,
	SESSION_SEARCH_HINT,
	DETAILS_HINT,
]

// Workspace words match the web console. Session rows have no console
// equivalent, so they keep kimchi's words, capitalized the same way.
const STATUS_LABEL: Record<CombinedStatus, string> = {
	active: "Active",
	starting: "Starting",
	disconnected: "Disconnected",
	idle: "Idle",
	hibernated: "Hibernated",
	// Listings filter deleted workspaces out; this label only covers a server that ignores the filter.
	archived: "Deleted",
	completed: "Completed",
	deleting: "Deleting",
	failed: "Failed",
	terminated: "Terminated",
}

function statusStyle(theme: Theme, status: CombinedStatus): (s: string) => string {
	if (status === "active") return (s) => theme.fg("accent", s)
	if (status === "disconnected") return (s) => theme.fg("warning", s)
	return (s) => theme.fg("dim", s)
}

function formatAbsoluteTime(d: Date): string {
	// Stable, locale-independent representation for the details view.
	return d
		.toISOString()
		.replace("T", " ")
		.replace(/\.\d{3}Z$/, " UTC")
}

function computeVisibleWindow(selected: number, total: number, maxVisible: number): { start: number; end: number } {
	if (total <= maxVisible) return { start: 0, end: total }
	const half = Math.floor(maxVisible / 2)
	let start = selected - half
	if (start < 0) start = 0
	if (start + maxVisible > total) start = total - maxVisible
	return { start, end: start + maxVisible }
}

/** The name the user typed; the SSH alias, then the ID prefix, only when it is empty. */
export function workspaceLabel(row: WorkspaceRow): string {
	return row.name.trim() || row.displayName || row.id.slice(0, 8)
}

function workspaceName(node: RemoteWorkspaceNode): string {
	return workspaceLabel(node.row)
}

/** Only then can kimchi list the chats without waking the workspace. */
function isRunning(node: RemoteWorkspaceNode): boolean {
	return (node.row.status === "active" || node.row.status === "idle") && !node.unreachable
}

/** `›` tells the user that `→` has sessions to show. */
function sessionsMarker(node: RemoteWorkspaceNode): string {
	return isRunning(node) ? " ›" : ""
}

/** Why nothing can run in this workspace: Enter and `n` would only fail, so they explain instead. */
function blockedMessage(node: RemoteWorkspaceNode): string | undefined {
	const { status } = node.row
	if (status === "failed" || status === "terminated") return ARROW_MESSAGE.failed
	if (status === "deleting") return ARROW_MESSAGE.deleting
	return undefined
}

/** Why `→` cannot open this workspace's sessions, or undefined when it can. */
function arrowMessage(node: RemoteWorkspaceNode): string | undefined {
	// Hibernated and starting workspaces open: their sessions level offers the saved chats.
	const blocked = blockedMessage(node)
	if (blocked) return blocked
	if (node.unreachable) return ARROW_MESSAGE.unreachable
	return undefined
}

function emptySessionsNote(node: RemoteWorkspaceNode): string {
	if (node.row.status === "hibernated") return HIBERNATED_NOTE
	if (node.row.status === "starting") return STARTING_NOTE
	if (node.keeper === "plain") return PLAIN_NOTE
	return NO_SESSIONS_NOTE
}

/** The name cell keeps the `›` marker visible when the name truncates. */
function nameCell(name: string, marker: string, width: number, style: (s: string) => string): string {
	if (!marker || width <= marker.length) return cell(name, width, style)
	const clipped = truncateToWidth(name, width - marker.length, "…")
	return cell(`${clipped}${marker}`, width, style)
}

type WorkspaceItem = { kind: "create" } | { kind: "workspace"; node: RemoteWorkspaceNode }

type SessionItem = { kind: "resume" } | { kind: "session"; node: RemoteSessionNode }

type Level = { kind: "workspaces" } | { kind: "sessions"; node: RemoteWorkspaceNode }

type DetailsTarget = { kind: "workspace"; node: RemoteWorkspaceNode } | { kind: "session"; node: RemoteSessionNode }

export class RemoteWorkspacePanel implements Component {
	private readonly now = new Date()
	private level: Level = { kind: "workspaces" }
	private workspaceSearch: SearchState = { query: "", focused: false }
	private sessionSearch: SearchState = { query: "", focused: false }
	private workspaceIndex: number
	private sessionIndex = 0
	/** Details view for the selected row, toggled with `i`. */
	private showDetails = false
	/** The last action's result, or why a key did nothing; the next key clears it. */
	private message: PanelMessage | undefined
	private quota: QuotaUsage | undefined
	private disposed = false
	private finished = false

	constructor(
		readonly nodes: RemoteWorkspaceNode[],
		private readonly tui: PickerTui,
		private readonly theme: Theme,
		private readonly done: (result: RemoteWorkspaceResult | undefined) => void,
		/** Org/user quota for the workspace details view: a settled value or an
		 *  in-flight (pre-caught) fetch that fills it when it settles.
		 *  Undefined omits it. */
		quota?: QuotaInput,
		start: PanelStart = {},
	) {
		settleQuota(quota, {
			isDisposed: () => this.disposed,
			set: (q) => {
				this.quota = q
			},
			requestRender: () => this.tui.requestRender(),
		})
		this.message = start.message
		// The create row comes first, but the selection starts on a workspace.
		const startIndex = Math.max(
			0,
			nodes.findIndex((n) => n.row.id === start.selectedId),
		)
		this.workspaceIndex = nodes.length > 0 ? startIndex + 1 : 0
	}

	private workspaceItems(): WorkspaceItem[] {
		const { query } = this.workspaceSearch
		const matches = this.nodes.filter((n) => matchesQuery(query, n.row.displayName, n.row.name))
		return [{ kind: "create" }, ...matches.map((node) => ({ kind: "workspace" as const, node }))]
	}

	/** The resume row stays first and visible while searching, like the create row. */
	private sessionItems(node: RemoteWorkspaceNode): SessionItem[] {
		const matches = node.sessions.filter((s) => matchesQuery(this.sessionSearch.query, s.sessionName))
		return [{ kind: "resume" }, ...matches.map((session) => ({ kind: "session" as const, node: session }))]
	}

	private selectedWorkspace(): RemoteWorkspaceNode | undefined {
		const item = this.workspaceItems()[this.workspaceIndex]
		return item?.kind === "workspace" ? item.node : undefined
	}

	private selectedSession(): RemoteSessionNode | undefined {
		if (this.level.kind !== "sessions") return undefined
		const item = this.sessionItems(this.level.node)[this.sessionIndex]
		return item?.kind === "session" ? item.node : undefined
	}

	private detailsTarget(): DetailsTarget | undefined {
		if (this.level.kind === "sessions") {
			const session = this.selectedSession()
			return session ? { kind: "session", node: session } : undefined
		}
		const node = this.selectedWorkspace()
		return node ? { kind: "workspace", node } : undefined
	}

	private search(): SearchState {
		return this.level.kind === "workspaces" ? this.workspaceSearch : this.sessionSearch
	}

	private finish(result: RemoteWorkspaceResult | undefined): void {
		this.finished = true
		this.done(result)
	}

	private warn(text: string): void {
		this.message = { text, severity: "warning" }
	}

	handleInput(data: string): void {
		this.message = undefined
		// Other kimchi dialogs cancel on Esc or Ctrl+C, so Ctrl+C does what Esc does in every state.
		this.handleKey(matchesKey(data, Key.ctrl("c")) ? ESCAPE : data)
		if (!this.finished) this.tui.requestRender()
	}

	private handleKey(data: string): void {
		if (this.showDetails) {
			// While the details view is open, only close keys act.
			if (matchesKey(data, "i") || this.isCloseKey(data)) this.showDetails = false
		} else if (this.search().focused) {
			this.handleSearchKey(data)
		} else if (matchesKey(data, "i")) {
			if (this.detailsTarget()) this.showDetails = true
		} else if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
			this.move(-1)
		} else if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
			this.move(1)
		} else if (matchesKey(data, "/")) {
			this.search().focused = true
		} else if (matchesKey(data, Key.enter)) {
			this.activate()
		} else if (matchesKey(data, Key.escape) && this.search().query) {
			// A query kept after leaving search still hides rows; clear it before Esc closes anything.
			this.clearQuery()
		} else if (this.level.kind === "workspaces") {
			this.handleWorkspaceKey(data)
		} else {
			this.handleSessionKey(data, this.level.node)
		}
	}

	private isCloseKey(data: string): boolean {
		return matchesKey(data, Key.escape) || matchesKey(data, "q") || matchesKey(data, "x")
	}

	private handleWorkspaceKey(data: string): void {
		if (matchesKey(data, Key.right)) {
			this.drill()
			return
		}
		if (matchesKey(data, "c")) {
			this.finish({ action: "create-workspace" })
			return
		}
		if (this.isCloseKey(data)) {
			this.finish(undefined)
			return
		}
		const node = this.selectedWorkspace()
		if (!node) return
		if (matchesKey(data, "n")) this.startSession(node)
		else if (matchesKey(data, "d")) this.finish({ action: "delete-workspace", node })
		else if (matchesKey(data, "r")) this.finish({ action: "rename-workspace", node })
	}

	private handleSessionKey(data: string, node: RemoteWorkspaceNode): void {
		if (matchesKey(data, Key.left) || this.isCloseKey(data)) {
			this.back()
			return
		}
		if (matchesKey(data, "n")) {
			this.finish({ action: "new-session", node })
			return
		}
		const session = this.selectedSession()
		if (matchesKey(data, "d") && session && session.sessionName !== "") {
			this.finish({ action: "stop-session", node: session })
		}
	}

	private handleSearchKey(data: string): void {
		const search = this.search()
		if (matchesKey(data, Key.escape)) {
			this.clearQuery()
			search.focused = false
		} else if (matchesKey(data, Key.ctrl("u"))) {
			this.clearQuery()
		} else if (matchesKey(data, Key.enter)) {
			search.focused = false
			this.activate()
		} else if (matchesKey(data, Key.up)) {
			this.move(-1)
		} else if (matchesKey(data, Key.down)) {
			this.move(1)
		} else if (matchesKey(data, Key.right) && this.level.kind === "workspaces") {
			search.focused = false
			this.drill()
		} else if (matchesKey(data, Key.left) && this.level.kind === "sessions") {
			search.focused = false
			this.back()
		} else if (matchesKey(data, Key.backspace)) {
			search.query = search.query.slice(0, -1)
			this.resetSelection()
		} else {
			const text = decodeSearchText(data)
			if (text === undefined) return
			search.query += text
			this.resetSelection()
		}
	}

	/**
	 * Empty the query of the current level. The selected row stays selected,
	 * unless nothing matched: then the first row is selected.
	 */
	private clearQuery(): void {
		if (this.level.kind === "sessions") {
			const { node } = this.level
			const kept = this.selectedSession()
			const onResume = this.sessionItems(node)[this.sessionIndex]?.kind === "resume"
			this.sessionSearch.query = ""
			const index = this.sessionItems(node).findIndex((item) =>
				kept ? item.kind === "session" && item.node === kept : onResume && item.kind === "resume",
			)
			if (index >= 0) this.sessionIndex = index
			else this.resetSelection()
			return
		}
		const before = this.workspaceItems()
		const kept = before.length > 1 ? before[this.workspaceIndex] : undefined
		this.workspaceSearch.query = ""
		const index = this.workspaceItems().findIndex((item) =>
			kept?.kind === "workspace" ? item.kind === "workspace" && item.node === kept.node : item.kind === kept?.kind,
		)
		if (index >= 0) this.workspaceIndex = index
		else this.resetSelection()
	}

	/** After the query changes, select the first match. */
	private resetSelection(): void {
		if (this.level.kind === "sessions") this.sessionIndex = this.sessionItems(this.level.node).length > 1 ? 1 : 0
		else this.workspaceIndex = this.workspaceItems().length > 1 ? 1 : 0
	}

	private move(delta: number): void {
		if (this.level.kind === "sessions") {
			const last = this.sessionItems(this.level.node).length - 1
			this.sessionIndex = Math.max(0, Math.min(last, this.sessionIndex + delta))
		} else {
			const last = this.workspaceItems().length - 1
			this.workspaceIndex = Math.max(0, Math.min(last, this.workspaceIndex + delta))
		}
	}

	private activate(): void {
		if (this.level.kind === "sessions") {
			const { node } = this.level
			const item = this.sessionItems(node)[this.sessionIndex]
			if (item?.kind === "resume") this.finish({ action: "resume-chat", node })
			else if (item && item.node.sessionName !== "") this.finish({ action: "open-session", node: item.node })
			return
		}
		const item = this.workspaceItems()[this.workspaceIndex]
		if (item?.kind === "create") this.finish({ action: "create-workspace" })
		else if (item) {
			const blocked = blockedMessage(item.node)
			if (blocked) this.warn(blocked)
			else this.finish({ action: "open-terminal", node: item.node })
		}
	}

	private startSession(node: RemoteWorkspaceNode): void {
		const blocked = blockedMessage(node)
		if (blocked) this.warn(blocked)
		else this.finish({ action: "new-session", node })
	}

	/** `→`: open the sessions of the selected workspace. Never wakes it and never fetches. */
	private drill(): void {
		const node = this.selectedWorkspace()
		if (!node) return
		const message = arrowMessage(node)
		if (message) {
			this.warn(message)
			return
		}
		this.level = { kind: "sessions", node }
		this.sessionSearch = { query: "", focused: false }
		// Like the workspace level: start on the first real row, below the pinned one.
		this.sessionIndex = node.sessions.length > 0 ? 1 : 0
	}

	/** `←`: back to the workspace list, with the same workspace selected. */
	private back(): void {
		if (this.level.kind !== "sessions") return
		const { node } = this.level
		this.level = { kind: "workspaces" }
		const index = this.workspaceItems().findIndex((item) => item.kind === "workspace" && item.node === node)
		if (index >= 0) this.workspaceIndex = index
	}

	private detailsFields(target: DetailsTarget): [string, string][] {
		const rel = (d?: Date) => (d ? formatRelativeTime(d, this.now) : "-")
		const abs = (d?: Date) => (d ? formatAbsoluteTime(d) : "-")
		if (target.kind === "workspace") {
			const { row } = target.node
			return [
				["Type", "workspace"],
				["Name", row.name || "-"],
				["ID", row.id],
				["Host", row.host || "-"],
				["SSH alias", row.sshAlias ?? "-"],
				["CPU", row.cpuMillicores !== undefined ? formatVcpu(row.cpuMillicores) : "-"],
				["RAM", row.ramBytes !== undefined ? formatK8sBytes(row.ramBytes) : "-"],
				["PVC", row.pvcSizeBytes !== undefined ? formatK8sBytes(row.pvcSizeBytes) : "-"],
				["Status", STATUS_LABEL[row.status]],
				["Running", target.node.unreachable ? `${row.sessionCount}  ${UNREACHABLE_HINT}` : String(row.sessionCount)],
				["Created", `${rel(row.createdAt)} (${abs(row.createdAt)})`],
			]
		}
		const session = target.node
		const parent = this.nodes.find((n) => n.sessions.includes(session))
		return [
			["Type", "session"],
			["Session", session.sessionName || "-"],
			["Workspace", session.workspaceName || "-"],
			["Workspace ID", session.workspaceId],
			["Workspace Host", parent?.row.host || "-"],
			["Folder", session.cwd || "-"],
			["Status", STATUS_LABEL[session.status]],
			["Client connected", session.clientConnected ? "yes" : "no"],
			["Last activity", `${rel(session.lastActivityAt)} (${abs(session.lastActivityAt)})`],
		]
	}

	private ageLabel(d: Date | undefined): string {
		return d ? formatRelativeTime(d, this.now) : "-"
	}

	private hint(): string[][] {
		if (this.showDetails) return DETAILS_HINT
		if (this.level.kind === "sessions") {
			if (this.sessionSearch.focused) return SESSION_SEARCH_HINT
			return this.selectedSession() ? SESSION_HINT : RESUME_ROW_HINT
		}
		if (this.workspaceSearch.focused) return WORKSPACE_SEARCH_HINT
		return this.selectedWorkspace() ? WORKSPACE_HINT : CREATE_ROW_HINT
	}

	render(width: number): string[] {
		const { theme } = this
		const frame = (s: string) => theme.fg("dim", s)
		const dim = (s: string) => theme.fg("dim", s)
		const innerW = Math.max(1, width - 2)
		const contentW = Math.max(1, innerW - 2)
		const row = (content: string) => `${frame("│")} ${truncateToWidth(content, contentW, "…", true)} ${frame("│")}`
		const blank = () => row("")

		const hintW = Math.max(1, contentW - 2)
		const hintRows = Math.max(...ALL_HINTS.map((hint) => packHint(hint, hintW).length))
		const overlayMaxRows = Math.floor(this.tui.terminal.rows * MAX_HEIGHT_PCT)
		const baseViewport = Math.max(1, overlayMaxRows - FIXED_CHROME_LINES - hintRows)
		// A long message borrows rows from the list, so the height stays the same.
		const messageLines = this.message ? wrapTextWithAnsi(this.message.text, hintW).slice(0, baseViewport) : []
		const viewportRows = baseViewport - Math.max(0, messageLines.length - 1)

		const lines: string[] = []
		const titleText =
			this.level.kind === "sessions" ? ` Remote workspace: ${workspaceName(this.level.node)} ` : " Remote workspaces "
		const title = truncateToWidth(titleText, innerW, "…")
		const borderLen = Math.max(0, innerW - visibleWidth(title))
		const leftB = Math.floor(borderLen / 2)
		lines.push(
			`${frame(`╭${"─".repeat(leftB)}`)}${theme.fg("text", theme.bold(title))}${frame(`${"─".repeat(borderLen - leftB)}╮`)}`,
		)

		const search = this.search()
		// `/` does nothing in details, but the row stays so the height does not change.
		if (this.showDetails) lines.push(blank())
		else if (search.focused) lines.push(row(`${theme.fg("accent", "/ ")}${search.query}█`))
		else if (search.query) lines.push(row(theme.fg("muted", `/ ${search.query}`)))
		else lines.push(row(dim("/ search")))

		const details = this.showDetails ? this.detailsTarget() : undefined
		const table = details
			? undefined
			: this.level.kind === "sessions"
				? this.sessionTable(this.level.node, contentW)
				: this.workspaceTable(contentW)

		if (details) {
			const name = details.kind === "workspace" ? workspaceName(details.node) : details.node.sessionName || "-"
			lines.push(row(dim(`  ${details.kind}: ${name}`)))
		} else if (table) {
			lines.push(row(dim(`  ${table.header}`)))
		}
		lines.push(frame(`├${"─".repeat(innerW)}┤`))

		if (details) {
			const fields = this.detailsFields(details)
			const labelW = Math.max(...fields.map(([k]) => k.length))
			const body = fields.map(([k, v]) => `  ${k.padEnd(labelW)}  ${v}`)
			// Quota belongs to the user and the org, so it shows with a workspace, never with a session.
			const quota = details.kind === "workspace" ? quotaLines(this.quota).filter((l) => l !== undefined) : []
			if (quota.length > 0) body.push("", ...quota.map((l) => `  ${l}`))
			lines.push(blank())
			const shown = body.slice(0, viewportRows)
			for (const line of shown) lines.push(line ? row(dim(line)) : blank())
			for (let i = shown.length; i < viewportRows; i++) lines.push(blank())
			lines.push(blank())
		} else if (table) {
			lines.push(...this.renderList(table.rows, table.selected, table.note, viewportRows).map(row))
		}

		if (this.message) {
			const color = this.message.severity === "info" ? "text" : "warning"
			for (const line of messageLines) lines.push(row(`  ${theme.fg(color, line)}`))
		} else {
			lines.push(blank())
		}

		const hintLines = packHint(this.hint(), hintW)
		for (let i = 0; i < hintRows; i++) {
			const line = hintLines[i]
			lines.push(line ? row(dim(`  ${line}`)) : blank())
		}
		lines.push(frame(`╰${"─".repeat(innerW)}╯`))

		return truncateLinesToWidth(lines, width)
	}

	/** Scroll indicators, the visible rows, an optional note, padded to the viewport. */
	private renderList(rows: string[], selected: number, note: string | undefined, viewportRows: number): string[] {
		const dim = (s: string) => this.theme.fg("dim", s)
		const listRows = note && viewportRows > 1 ? viewportRows - 1 : viewportRows
		const { start, end } = computeVisibleWindow(selected, rows.length, listRows)
		const out: string[] = [start > 0 ? dim(`  ↑ ${start} more`) : ""]
		out.push(...rows.slice(start, end))
		if (note && out.length - 1 < viewportRows) out.push(dim(`  ${note}`))
		while (out.length - 1 < viewportRows) out.push("")
		out.push(end < rows.length ? dim(`  ↓ ${rows.length - end} more`) : "")
		return out
	}

	private workspaceTable(contentW: number): { header: string; rows: string[]; selected: number; note?: string } {
		const { theme } = this
		const accent = (s: string) => theme.fg("accent", s)
		// Widths come from every workspace, not only the matches, so columns hold still while searching.
		const values: Record<string, (n: RemoteWorkspaceNode) => string> = {
			sessions: (n) => String(n.row.sessionCount),
			status: (n) => STATUS_LABEL[n.row.status],
			// Not the activity: the API reports none, and `lastActivityAt` only repeats this date.
			created: (n) => this.ageLabel(n.row.createdAt),
		}
		const column = (id: string, header: string): TableColumn => ({
			id,
			header,
			width: Math.max(visibleWidth(header), ...this.nodes.map((n) => visibleWidth(values[id]?.(n) ?? ""))),
		})
		const columns = [column("sessions", "RUNNING"), column("status", "STATUS"), column("created", "CREATED")]
		const nameNatural = Math.max(
			visibleWidth("WORKSPACE"),
			...this.nodes.map((n) => visibleWidth(workspaceName(n) + sessionsMarker(n))),
		)
		const fit = fitColumns(contentW - 2, nameNatural, columns, ["created", "status", "sessions"])
		const gap = " ".repeat(GAP)
		const header = [cell("WORKSPACE", fit.nameW), ...fit.columns.map((c) => cell(c.header, c.width))].join(gap)

		const items = this.workspaceItems()
		const rows = items.map((item, i) => {
			const selected = i === this.workspaceIndex
			const prefix = selected ? accent("> ") : "  "
			// The create row has no other cells, so it may use the whole width.
			if (item.kind === "create") return `${prefix}${accent(CREATE_ROW)}`
			const { node } = item
			const name = nameCell(workspaceName(node), sessionsMarker(node), fit.nameW, selected ? accent : (s) => s)
			const cells = fit.columns.map((c) => {
				const text = values[c.id]?.(node) ?? ""
				if (c.id === "sessions") return cell(text, c.width, node.unreachable ? (s) => theme.fg("error", s) : undefined)
				if (c.id === "status") return cell(text, c.width, statusStyle(theme, node.row.status))
				return cell(text, c.width)
			})
			return [`${prefix}${name}`, ...cells].join(gap)
		})
		const note = this.nodes.length === 0 ? "(no workspaces)" : items.length === 1 ? "No workspaces match." : undefined
		return { header, rows, selected: this.workspaceIndex, note }
	}

	private sessionTable(
		node: RemoteWorkspaceNode,
		contentW: number,
	): { header: string; rows: string[]; selected: number; note?: string } {
		const { theme } = this
		const accent = (s: string) => theme.fg("accent", s)
		const columns: TableColumn[] = [
			{
				id: "status",
				header: "STATUS",
				width: Math.max(visibleWidth("STATUS"), ...node.sessions.map((s) => visibleWidth(STATUS_LABEL[s.status]))),
			},
			{
				id: "last",
				header: "LAST ACTIVITY",
				width: Math.max(
					visibleWidth("LAST ACTIVITY"),
					...node.sessions.map((s) => visibleWidth(this.ageLabel(s.lastActivityAt))),
				),
			},
		]
		const nameNatural = Math.max(
			visibleWidth("SESSION"),
			...node.sessions.map((s) => visibleWidth(s.sessionName || "-")),
		)
		const fit = fitColumns(contentW - 2, nameNatural, columns, ["last", "status"])
		const gap = " ".repeat(GAP)
		const header = [cell("SESSION", fit.nameW), ...fit.columns.map((c) => cell(c.header, c.width))].join(gap)

		const items = this.sessionItems(node)
		const rows = items.map((item, i) => {
			const selected = i === this.sessionIndex
			const prefix = selected ? accent("> ") : "  "
			// The resume row has no other cells, so it may use the whole width.
			if (item.kind === "resume") return `${prefix}${accent(RESUME_ROW)}`
			const session = item.node
			const name = cell(session.sessionName || "-", fit.nameW, selected ? accent : undefined)
			const cells = fit.columns.map((c) =>
				c.id === "status"
					? cell(STATUS_LABEL[session.status], c.width, statusStyle(theme, session.status))
					: cell(this.ageLabel(session.lastActivityAt), c.width),
			)
			return [`${prefix}${name}`, ...cells].join(gap)
		})
		const note =
			node.sessions.length === 0 ? emptySessionsNote(node) : items.length === 1 ? "No sessions match." : undefined
		return { header, rows, selected: this.sessionIndex, note }
	}

	invalidate(): void {}
	dispose(): void {
		this.disposed = true
	}
}

export function createRemoteWorkspacePanel(
	nodes: RemoteWorkspaceNode[],
	tui: PickerTui,
	theme: Theme,
	done: (result: RemoteWorkspaceResult | undefined) => void,
	quota?: QuotaInput,
	start?: PanelStart,
): RemoteWorkspacePanel {
	return new RemoteWorkspacePanel(nodes, tui, theme, done, quota, start)
}

export function pickRemoteWorkspace(
	ctx: TeleportContext,
	nodes: RemoteWorkspaceNode[],
	quota?: QuotaInput,
	start?: PanelStart,
): Promise<RemoteWorkspaceResult | undefined> {
	// Without the claim, kimchi's global Ctrl+C listener takes the key first, and a
	// second press inside its exit window quits kimchi.
	return withRawInputCapture(() =>
		ctx.ui.custom<RemoteWorkspaceResult | undefined>(
			(tui, theme, _kb, done) => new RemoteWorkspacePanel(nodes, tui, theme, done, quota, start),
			{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%" } },
		),
	)
}
