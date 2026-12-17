import { posix } from "node:path"
import type { Theme } from "@earendil-works/pi-coding-agent"
import type { Component } from "@earendil-works/pi-tui"
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../../../components/relative-time.js"
import type { QuotaUsage, WorkspaceStatus } from "../../../sandbox/cloud/types.js"
import { truncateLinesToWidth } from "../../../truncate-lines.js"
import { withRawInputCapture } from "../../shared-input.js"
import { SANDBOX_HOME } from "../../teleport/provisioning/constants.js"
import { SSH_HOST_PREFIX } from "../../teleport/ssh-config/render.js"
import type { TeleportContext } from "../../teleport/types.js"
import { formatK8sBytes, formatVcpu } from "../../teleport/ui/format-bytes.js"
import { type QuotaInput, quotaLines, settleQuota } from "../../teleport/ui/quota-footer.js"
import type { WorkspaceRow } from "../../teleport/ui/workspaces-table.js"
import {
	isRunning,
	type RemoteSessionNode,
	type RemoteWorkspaceNode,
	type SavedChatNode,
	type WorkspaceChats,
} from "../service.js"
import { cleanRemoteText, remoteErrorReason } from "../sessions/remote-text.js"
import { fitDetailsBody } from "./details-body.js"
import { cell, fitColumns, GAP, packHint, type TableColumn } from "./layout.js"
import { decodeSearchText, matchesAlias, matchesQuery, type SearchState } from "./search.js"
import { canWake, HIBERNATED_NOTE, STARTING_NOTE, type WakeFn, Wakes, wakeNote, wakeRowTitle } from "./wake.js"

// Must match the maxHeight in the overlay options below. The panel sizes its
// viewport so the frame fits inside maxHeight, and emits the same line count
// in every state at one width, so the overlay never shifts the chat below it.
const MAX_HEIGHT_PCT = 0.8

// Lines outside the scrollable body and the hint: top border, search line,
// search divider, header, divider, two scroll indicators, message line and the
// bottom border.
const FIXED_CHROME_LINES = 9

export type RemoteWorkspaceResult =
	| { action: "open-terminal"; node: RemoteWorkspaceNode }
	| { action: "delete-workspace"; node: RemoteWorkspaceNode }
	| { action: "rename-workspace"; node: RemoteWorkspaceNode }
	| { action: "new-session"; node: RemoteWorkspaceNode }
	| { action: "open-session"; node: RemoteSessionNode }
	| { action: "open-chat"; node: SavedChatNode }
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
	/** Lists the chats of a running workspace. Going back or closing aborts it. */
	loadChats?: (node: RemoteWorkspaceNode, signal: AbortSignal) => Promise<WorkspaceChats>
	/** Updates to the list while the panel is open. */
	feed?: PanelFeed
	/** Chats kimchi already has; `→` shows them at once and refreshes them. */
	cachedChats?: (workspaceId: string) => WorkspaceChats | undefined
	/**
	 * Resumes a hibernated or starting workspace and resolves with it probed.
	 * With it, those workspaces offer a wake row instead of the resume row.
	 */
	wake?: WakeFn
	/** Open on the sessions of this workspace, such as after a stop there. Ignored when `→` could not open it. */
	openSessionsOf?: string
	/** The last chat titles kimchi saw, by tmux session name, for rows shown without a loaded chat list. */
	knownTitles?: (workspaceId: string) => ReadonlyMap<string, string> | undefined
}

export type PanelUpdate =
	/** A fresh list replaced the shown one. */
	| { kind: "nodes"; nodes: RemoteWorkspaceNode[] }
	/** One workspace settled. */
	| { kind: "node"; node: RemoteWorkspaceNode }
	| { kind: "message"; message: PanelMessage }

export interface PanelFeed {
	/** Returns the unsubscribe function. The panel unsubscribes when it closes. */
	subscribe(listener: (update: PanelUpdate) => void): () => void
}

interface PickerTui {
	requestRender(force?: boolean): void
	terminal: { rows: number; cols?: number }
}

export const CREATE_ROW = "+ Create new workspace"
export const NEW_SESSION_ROW = "+ Start new session"
/** Only where the panel cannot list the saved chats itself: the remote kimchi's own /resume picker lists them. */
export const RESUME_ROW = "+ Resume a saved chat"
export const NO_SESSIONS_NOTE = "(no sessions in this workspace)"
export const LOADING_SESSIONS_NOTE = "Loading sessions…"
const NO_MATCH_NOTE = "No sessions match."
export const SEARCH_WORKSPACES = "/ Search workspaces…"
export const SEARCH_SESSIONS = "/ Search sessions…"
const UNTITLED = "(untitled)"
const FOLDER_MAX_WIDTH = 18
const MIN_TITLE_WIDTH = 20

export function chatsFailedNote(reason: string): string {
	return `Could not list saved chats: ${reason.replace(/\.+$/, "")}. Press ← then → to try again.`
}

const ESCAPE = "\x1b"

/** Delete and stop confirms put Cancel first, so a quick Enter never deletes or stops. */
export const DELETE_CANCEL = "Cancel"
export const DELETE_WORKSPACE_NOTE = "Its sessions stop. You can restore it in the Kimchi console for 30 days."
export const UNREACHABLE_HINT = "Could not reach this workspace."
export const WORKSPACE_GONE = "This workspace no longer exists."
/** The session count cell while kimchi asks the workspace. */
export const PENDING_COUNT = "…"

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
// Failed, deleting and terminated workspaces run nothing, so Enter, → and n only explain why.
const BLOCKED_WORKSPACE_HINT = [
	["c: create", "/: search", "i: details"],
	["d: delete", "r: rename", "esc: close"],
]
// The pinned rows have nothing to describe, stop, rename or delete.
const CREATE_ROW_HINT = [["enter: create", "/: search", "esc: close"]]
const SAVED_CHAT_HINT = [
	["←: workspaces", "enter: open", "n: new session", "/: search"],
	["i: details", "esc: back"],
]
const NEW_SESSION_ROW_HINT = [["←: workspaces", "enter: start", "/: search"], ["esc: back"]]
const RESUME_ROW_HINT = [["←: workspaces", "enter: open", "n: new session", "/: search"], ["esc: back"]]
const WAKE_ROW_HINT = [["←: workspaces", "enter: resume", "n: new session", "/: search"], ["esc: back"]]
// Enter does nothing while the wake runs.
const WAKE_RUNNING_HINT = [["←: workspaces", "n: new session", "/: search"], ["esc: back"]]
// Each level names only the arrow that works there.
const WORKSPACE_SEARCH_HINT = [["type to filter", "↑/↓: move", "enter: open", "→: open", "esc: clear search"]]
const SESSION_SEARCH_HINT = [["type to filter", "↑/↓: move", "enter: open", "←: back", "esc: clear search"]]
const DETAILS_HINT = [["i: back", "esc/q/x: close details"]]
// Every hint gets the same number of rows, so switching state never changes the height.
const ALL_HINTS = [
	WORKSPACE_HINT,
	BLOCKED_WORKSPACE_HINT,
	SESSION_HINT,
	CREATE_ROW_HINT,
	RESUME_ROW_HINT,
	WAKE_ROW_HINT,
	WAKE_RUNNING_HINT,
	SAVED_CHAT_HINT,
	NEW_SESSION_ROW_HINT,
	WORKSPACE_SEARCH_HINT,
	SESSION_SEARCH_HINT,
	DETAILS_HINT,
]

// The words match the web console. Session rows use SESSION_STATUS.
const STATUS_LABEL: Record<WorkspaceStatus, string> = {
	active: "Active",
	starting: "Starting",
	idle: "Idle",
	hibernated: "Hibernated",
	// Listings filter deleted workspaces out; this label only covers a server that ignores the filter.
	archived: "Deleted",
	completed: "Completed",
	deleting: "Deleting",
	failed: "Failed",
	terminated: "Terminated",
}

/** Red for a failed probe, dim while kimchi still asks. */
function countStyle(theme: Theme, node: RemoteWorkspaceNode): ((s: string) => string) | undefined {
	if (node.unreachable) return (s) => theme.fg("error", s)
	if (node.pending) return (s) => theme.fg("dim", s)
	return undefined
}

function statusStyle(theme: Theme, status: WorkspaceStatus): (s: string) => string {
	if (status === "active") return (s) => theme.fg("accent", s)
	return (s) => theme.fg("dim", s)
}

// A tmux session runs whether or not a terminal is attached, so both read the same.
// The details view keeps the attach state as "Client connected".
const SESSION_STATUS = { running: "Running", saved: "Saved" } as const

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

/** The name the user typed. When it is empty: the SSH alias, or its short form without a host, then the ID prefix. */
export function workspaceLabel(row: WorkspaceRow): string {
	return row.name.trim() || row.sshAlias || row.displayName || row.id.slice(0, 8)
}

function workspaceName(node: RemoteWorkspaceNode): string {
	return workspaceLabel(node.row)
}

/** `?` from the service also means "not asked"; only a failed probe shows `?`. */
function sessionCountText(node: RemoteWorkspaceNode, notAsked: string): string {
	if (node.unreachable) return "?"
	if (node.pending) return PENDING_COUNT
	return node.row.sessionCount === "?" ? notAsked : String(node.row.sessionCount)
}

/** `›` tells the user that `→` opens this workspace: its sessions, or the row that resumes it. */
function sessionsMarker(node: RemoteWorkspaceNode): string {
	return arrowMessage(node) === undefined ? " ›" : ""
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
	// Hibernated and starting workspaces open: their sessions level offers the wake row.
	const blocked = blockedMessage(node)
	if (blocked) return blocked
	if (node.unreachable) return ARROW_MESSAGE.unreachable
	return undefined
}

function emptySessionsNote(node: RemoteWorkspaceNode): string {
	if (node.row.status === "hibernated") return HIBERNATED_NOTE
	if (node.row.status === "starting") return STARTING_NOTE
	return NO_SESSIONS_NOTE
}

/** The name cell keeps the `›` marker visible when the name truncates. */
function nameCell(name: string, marker: string, width: number, style: (s: string) => string): string {
	if (!marker || width <= marker.length) return cell(name, width, style)
	const clipped = truncateToWidth(name, width - marker.length, "…")
	return cell(`${clipped}${marker}`, width, style)
}

type WorkspaceItem = { kind: "create" } | { kind: "workspace"; node: RemoteWorkspaceNode }

type SessionItem =
	| { kind: "wake"; title: string }
	| { kind: "new" }
	| { kind: "resume" }
	| { kind: "session"; node: RemoteSessionNode }
	| { kind: "chat"; node: SavedChatNode }

type PinnedItem = Extract<SessionItem, { kind: "wake" | "new" | "resume" }>
type RowItem = Exclude<SessionItem, PinnedItem>

/** Action rows: they sit on top, survive every search and have no details. */
function isPinned(item: SessionItem): item is PinnedItem {
	return item.kind === "wake" || item.kind === "new" || item.kind === "resume"
}

/** `refreshing` and `failure` belong to a refresh of chats shown from memory; the rows stay. */
type ChatsState =
	| { kind: "loading" }
	| { kind: "loaded"; chats: WorkspaceChats; refreshing?: boolean; failure?: string }
	| { kind: "failed"; reason: string }

/** A loaded list that a load cannot improve. */
function isSettled(state: ChatsState | undefined): boolean {
	return state?.kind === "loaded" && !state.refreshing && state.failure === undefined
}

/** Says that two items are the same row, also after the list changed. */
function itemKey(item: SessionItem): string {
	if (isPinned(item)) return item.kind
	return item.kind === "session" ? `tmux:${item.node.sessionName}` : `chat:${item.node.chatId}`
}

function itemTitle(item: SessionItem): string {
	if (item.kind === "wake") return item.title
	if (item.kind === "new") return NEW_SESSION_ROW
	if (item.kind === "resume") return RESUME_ROW
	if (item.kind === "chat") return item.node.title || UNTITLED
	return item.node.title || item.node.sessionName || "-"
}

function folderLabel(cwd: string | undefined): string {
	if (!cwd) return "-"
	return cwd === SANDBOX_HOME ? "~" : cleanRemoteText(posix.basename(cwd) || cwd)
}

/** The first real row, below the pinned ones; the first pinned row when there is none. */
function firstRow(items: SessionItem[]): number {
	return Math.max(
		0,
		items.findIndex((item) => !isPinned(item)),
	)
}

interface Table {
	header: string
	rows: string[]
	selected: number
	note?: string
	wrapNote?: boolean
}

type Level = { kind: "workspaces" } | { kind: "sessions"; node: RemoteWorkspaceNode }

type DetailsTarget =
	| { kind: "workspace"; node: RemoteWorkspaceNode }
	| { kind: "session"; node: RemoteSessionNode }
	| { kind: "chat"; node: SavedChatNode }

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
	private readonly loadChats: PanelStart["loadChats"]
	private readonly cachedChats: PanelStart["cachedChats"]
	private readonly knownTitles: PanelStart["knownTitles"]
	private nodeList: RemoteWorkspaceNode[]
	private unsubscribe: (() => void) | undefined
	/** By workspace ID. A loaded list stays until the panel closes. */
	private readonly chats = new Map<string, ChatsState>()
	/** The load of the workspace on the sessions level. */
	private chatsLoad: { id: string; controller: AbortController } | undefined
	private readonly wakes: Wakes | undefined
	private finished = false

	constructor(
		nodes: RemoteWorkspaceNode[],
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
		this.loadChats = start.loadChats
		this.cachedChats = start.cachedChats
		this.knownTitles = start.knownTitles
		this.wakes = start.wake
			? new Wakes(
					start.wake,
					(node) => this.onWoken(node),
					() => this.tui.requestRender(),
				)
			: undefined
		this.nodeList = nodes
		// The create row comes first, but the selection starts on a workspace.
		const startIndex = Math.max(
			0,
			nodes.findIndex((n) => n.row.id === start.selectedId),
		)
		this.workspaceIndex = nodes.length > 0 ? startIndex + 1 : 0
		this.openStartSessions(start.openSessionsOf)
		// Last: the feed may hand over updates at once.
		this.unsubscribe = start.feed?.subscribe((update) => this.applyUpdate(update))
	}

	/** Before the feed subscribes, so its first update already sees the sessions level. */
	private openStartSessions(id: string | undefined): void {
		const index = this.workspaceItems().findIndex((item) => item.kind === "workspace" && item.node.row.id === id)
		const item = this.workspaceItems()[index]
		// A blocked workspace stays on the list without a warning, so the start message stays.
		if (item?.kind !== "workspace" || arrowMessage(item.node)) return
		this.workspaceIndex = index
		this.drill()
	}

	private applyUpdate(update: PanelUpdate): void {
		if (this.finished || this.disposed) return
		if (update.kind === "message") this.message = update.message
		else if (update.kind === "nodes") this.replaceNodes(update.nodes)
		else this.replaceNode(update.node)
		this.tui.requestRender()
	}

	/** A fresh list: the selection stays on the same workspace, found by ID. */
	private replaceNodes(nodes: RemoteWorkspaceNode[]): void {
		const selected = this.selectedWorkspace()
		const selectedId = selected?.row.id
		const onCreateRow = this.workspaceItems()[this.workspaceIndex]?.kind === "create"
		const ids = new Set(nodes.map((n) => n.row.id))
		for (const id of this.chats.keys()) if (!ids.has(id)) this.chats.delete(id)
		this.nodeList = nodes
		const index = this.workspaceItems().findIndex(
			(item) => item.kind === "workspace" && item.node.row.id === selectedId,
		)
		this.workspaceIndex = index >= 0 ? index : onCreateRow || this.workspaceItems().length === 1 ? 0 : 1
		if (this.level.kind !== "sessions") {
			// They would now describe another workspace.
			if (index < 0) this.showDetails = false
			if (selected && !ids.has(selected.row.id)) this.warnVanished(selected)
			return
		}
		const levelId = this.level.node.row.id
		const shown = nodes.find((n) => n.row.id === levelId)
		if (shown) {
			this.keepSessionSelection(() => this.setLevelNode(shown))
			return
		}
		this.back()
		this.showDetails = false
		this.warn(WORKSPACE_GONE)
	}

	/** The selection moved without a key press, so say why. */
	private warnVanished(old: RemoteWorkspaceNode): void {
		// The user deleted it, and a message already shown (such as `Deleted <name>`) says more.
		if (old.row.status === "deleting" || old.row.status === "terminated" || this.message) return
		this.warn(WORKSPACE_GONE)
	}

	private replaceNode(node: RemoteWorkspaceNode): void {
		const { id } = node.row
		if (!this.nodeList.some((n) => n.row.id === id)) return
		this.nodeList = this.nodeList.map((n) => (n.row.id === id ? node : n))
		if (this.level.kind !== "sessions" || this.level.node.row.id !== id) return
		this.keepSessionSelection(() => this.setLevelNode(node))
		// It is now known to be running. A running wake loads the chats itself when it settles.
		if (!this.chats.has(id) && !this.isWaking(id)) this.startChatsLoad(node)
	}

	/** The list fills in like a probe answer: the row reads Active and its chats load. */
	private onWoken(node: RemoteWorkspaceNode): void {
		if (this.finished || this.disposed) return
		// Chats kept from before it slept would be out of date.
		this.chats.delete(node.row.id)
		this.replaceNode(node)
	}

	private setLevelNode(node: RemoteWorkspaceNode): void {
		this.level = { kind: "sessions", node }
	}

	private workspaceItems(): WorkspaceItem[] {
		const { query } = this.workspaceSearch
		const matches = this.nodeList.filter(
			(n) =>
				matchesQuery(query, n.row.displayName, workspaceLabel(n.row)) ||
				matchesAlias(query, n.row.sshAlias, SSH_HOST_PREFIX),
		)
		return [{ kind: "create" }, ...matches.map((node) => ({ kind: "workspace" as const, node }))]
	}

	private canLoadChats(node: RemoteWorkspaceNode): boolean {
		return this.loadChats !== undefined && isRunning(node)
	}

	private isWaking(id: string): boolean {
		return this.wakes?.get(id)?.kind === "waking"
	}

	/** Only Enter on this row wakes a workspace from the sessions level. */
	private showsWakeRow(node: RemoteWorkspaceNode): boolean {
		// A fresh list may call it active before the wake settles; the wake's own result loads the chats.
		return this.wakes !== undefined && (canWake(node) || this.isWaking(node.row.id))
	}

	/** The rows without a search. The resume row only stands in for a list that kimchi cannot show. */
	private allSessionItems(node: RemoteWorkspaceNode): SessionItem[] {
		const state = this.chats.get(node.row.id)
		const { sessions, saved } =
			state?.kind === "loaded" ? state.chats : { sessions: this.withKnownTitles(node), saved: [] as SavedChatNode[] }
		if (this.showsWakeRow(node)) {
			const rows: SessionItem[] = [{ kind: "wake", title: wakeRowTitle(node) }, { kind: "new" }]
			for (const session of sessions) rows.push({ kind: "session", node: session })
			return rows
		}
		const items: SessionItem[] = [{ kind: "new" }]
		if (!this.canLoadChats(node) || state?.kind === "failed") items.push({ kind: "resume" })
		for (const session of sessions) items.push({ kind: "session", node: session })
		for (const chat of saved) items.push({ kind: "chat", node: chat })
		return items
	}

	/** Probed sessions carry no titles; a failed or loading chat list must not hide the ones kimchi saw. */
	private withKnownTitles(node: RemoteWorkspaceNode): RemoteSessionNode[] {
		const titles = this.knownTitles?.(node.row.id)
		if (!titles) return node.sessions
		return node.sessions.map((session) => {
			const title = session.title || titles.get(session.sessionName)
			return title === session.title ? session : { ...session, title }
		})
	}

	/** The pinned rows stay first and visible while searching, like the create row. */
	private sessionItems(node: RemoteWorkspaceNode): SessionItem[] {
		const { query } = this.sessionSearch
		return this.allSessionItems(node).filter((item) => {
			if (isPinned(item)) return true
			const tmuxName = item.kind === "session" ? item.node.sessionName : undefined
			return matchesQuery(query, item.node.title, item.node.cwd, tmuxName)
		})
	}

	private selectedItem(): SessionItem | undefined {
		return this.level.kind === "sessions" ? this.sessionItems(this.level.node)[this.sessionIndex] : undefined
	}

	private startChatsLoad(node: RemoteWorkspaceNode): void {
		const { id } = node.row
		if (!this.loadChats || !this.canLoadChats(node) || isSettled(this.chats.get(id))) return
		const before = this.chats.get(id) ?? this.cachedState(id)
		const shown = before?.kind === "loaded" ? before.chats : undefined
		const controller = new AbortController()
		this.chatsLoad = { id, controller }
		this.chats.set(id, shown ? { kind: "loaded", chats: shown, refreshing: true } : { kind: "loading" })
		const settle = (state: ChatsState) => {
			// An aborted load belongs to a list that the user left.
			if (controller.signal.aborted) return
			this.chatsLoad = undefined
			this.keepSessionSelection(() => this.chats.set(id, state))
			this.tui.requestRender()
		}
		this.loadChats(node, controller.signal).then(
			(chats) => settle({ kind: "loaded", chats }),
			(err) =>
				settle(
					shown
						? { kind: "loaded", chats: shown, failure: remoteErrorReason(err) }
						: { kind: "failed", reason: remoteErrorReason(err) },
				),
		)
	}

	private cachedState(id: string): ChatsState | undefined {
		const chats = this.cachedChats?.(id)
		return chats ? { kind: "loaded", chats } : undefined
	}

	private cancelChatsLoad(): void {
		if (!this.chatsLoad) return
		const { id, controller } = this.chatsLoad
		this.chatsLoad = undefined
		// Rows shown from memory stay; the next `→` refreshes them again.
		if (this.chats.get(id)?.kind !== "loaded") this.chats.delete(id)
		controller.abort()
	}

	/** New rows must not move the selection to another row. */
	private keepSessionSelection(change: () => void): void {
		if (this.level.kind !== "sessions") {
			change()
			return
		}
		const selected = this.realSelection(this.level.node)
		change()
		if (this.level.kind !== "sessions") return
		const items = this.sessionItems(this.level.node)
		const index = selected ? items.findIndex((item) => itemKey(item) === itemKey(selected)) : -1
		if (index >= 0) {
			this.sessionIndex = index
			return
		}
		this.sessionIndex = firstRow(items)
		// They would now describe another row.
		this.showDetails = false
	}

	/** With no real row shown, the selection sits on a pinned row only by default. */
	private realSelection(node: RemoteWorkspaceNode): SessionItem | undefined {
		return this.sessionItems(node).some((item) => !isPinned(item)) ? this.selectedItem() : undefined
	}

	private selectedWorkspace(): RemoteWorkspaceNode | undefined {
		const item = this.workspaceItems()[this.workspaceIndex]
		return item?.kind === "workspace" ? item.node : undefined
	}

	private selectedSession(): RemoteSessionNode | undefined {
		const item = this.selectedItem()
		return item?.kind === "session" ? item.node : undefined
	}

	private detailsTarget(): DetailsTarget | undefined {
		if (this.level.kind === "sessions") {
			const item = this.selectedItem()
			return item && !isPinned(item) ? item : undefined
		}
		const node = this.selectedWorkspace()
		return node ? { kind: "workspace", node } : undefined
	}

	private search(): SearchState {
		return this.level.kind === "workspaces" ? this.workspaceSearch : this.sessionSearch
	}

	private finish(result: RemoteWorkspaceResult | undefined): void {
		this.finished = true
		this.teardown()
		this.done(result)
	}

	private teardown(): void {
		this.cancelChatsLoad()
		this.wakes?.leaveAll()
		this.unsubscribe?.()
		this.unsubscribe = undefined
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
			const kept = this.realSelection(node)
			this.sessionSearch.query = ""
			const index = this.sessionItems(node).findIndex((item) => kept && itemKey(item) === itemKey(kept))
			if (index >= 0) this.sessionIndex = index
			else this.resetSelection()
			return
		}
		const before = this.workspaceItems()
		const kept = before.length > 1 ? before[this.workspaceIndex] : undefined
		this.workspaceSearch.query = ""
		const index = this.workspaceItems().findIndex((item) =>
			kept?.kind === "workspace"
				? item.kind === "workspace" && item.node.row.id === kept.node.row.id
				: item.kind === kept?.kind,
		)
		if (index >= 0) this.workspaceIndex = index
		else this.resetSelection()
	}

	/** After the query changes, select the first match. */
	private resetSelection(): void {
		if (this.level.kind === "sessions") this.sessionIndex = firstRow(this.sessionItems(this.level.node))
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
			const item = this.selectedItem()
			if (item?.kind === "wake") this.wakes?.start(node)
			else if (item?.kind === "chat") this.finish({ action: "open-chat", node: item.node })
			else if (item?.kind === "new") this.finish({ action: "new-session", node })
			else if (item?.kind === "resume") this.finish({ action: "resume-chat", node })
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

	/** `→`: open the sessions of the selected workspace. Never wakes it. */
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
		this.startChatsLoad(node)
		this.sessionIndex = firstRow(this.sessionItems(node))
	}

	/** `←`: back to the workspace list, with the same workspace selected. */
	private back(): void {
		if (this.level.kind !== "sessions") return
		const { node } = this.level
		this.cancelChatsLoad()
		this.wakes?.leave(node.row.id)
		this.level = { kind: "workspaces" }
		const index = this.workspaceItems().findIndex(
			(item) => item.kind === "workspace" && item.node.row.id === node.row.id,
		)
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
				["Running sessions", this.detailsSessionCount(target.node)],
				["Created", `${rel(row.createdAt)} (${abs(row.createdAt)})`],
			]
		}
		const { workspaceId } = target.node
		const workspaceHost = this.nodeList.find((n) => n.row.id === workspaceId)?.row.host || "-"
		if (target.kind === "chat") {
			const chat = target.node
			return [
				["Type", "saved chat"],
				["Title", chat.title || UNTITLED],
				["Status", SESSION_STATUS.saved],
				["Chat ID", chat.chatId],
				["Workspace", chat.workspaceName || "-"],
				["Workspace ID", workspaceId],
				["Workspace Host", workspaceHost],
				["Folder", cleanRemoteText(chat.cwd)],
				["Last activity", `${rel(chat.lastActivityAt)} (${abs(chat.lastActivityAt)})`],
			]
		}
		const session = target.node
		return [
			["Type", "session"],
			["Session", session.sessionName || "-"],
			...(session.title ? [["Title", session.title] as [string, string]] : []),
			["Workspace", session.workspaceName || "-"],
			["Workspace ID", workspaceId],
			["Workspace Host", workspaceHost],
			["Folder", session.cwd || "-"],
			["Status", SESSION_STATUS.running],
			["Client connected", session.clientConnected ? "yes" : "no"],
			["Last activity", `${rel(session.lastActivityAt)} (${abs(session.lastActivityAt)})`],
		]
	}

	private detailsSessionCount(node: RemoteWorkspaceNode): string {
		const count = sessionCountText(node, "-")
		return node.unreachable ? `${count}  ${UNREACHABLE_HINT}` : count
	}

	private ageLabel(d: Date | undefined): string {
		return d ? formatRelativeTime(d, this.now) : "-"
	}

	private hint(): string[][] {
		if (this.showDetails) return DETAILS_HINT
		if (this.level.kind === "sessions") {
			if (this.sessionSearch.focused) return SESSION_SEARCH_HINT
			// The new row is always there, so there is always a selected item.
			const item = this.selectedItem()
			if (!item || item.kind === "new") return NEW_SESSION_ROW_HINT
			if (item.kind === "wake") {
				return this.isWaking(this.level.node.row.id) ? WAKE_RUNNING_HINT : WAKE_ROW_HINT
			}
			if (item.kind === "chat") return SAVED_CHAT_HINT
			return item.kind === "session" ? SESSION_HINT : RESUME_ROW_HINT
		}
		if (this.workspaceSearch.focused) return WORKSPACE_SEARCH_HINT
		const node = this.selectedWorkspace()
		if (!node) return CREATE_ROW_HINT
		return blockedMessage(node) ? BLOCKED_WORKSPACE_HINT : WORKSPACE_HINT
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
		else if (search.query) lines.push(row(theme.fg("text", `/ ${search.query}`)))
		else lines.push(row(theme.fg("text", this.level.kind === "workspaces" ? SEARCH_WORKSPACES : SEARCH_SESSIONS)))
		// Sets the search line apart from the table, so it reads as an input box.
		lines.push(frame(`├${"─".repeat(innerW)}┤`))

		const details = this.showDetails ? this.detailsTarget() : undefined
		const table = details
			? undefined
			: this.level.kind === "sessions"
				? this.sessionTable(this.level.node, contentW)
				: this.workspaceTable(contentW)

		if (details) {
			const name =
				details.kind === "workspace"
					? workspaceName(details.node)
					: details.kind === "chat"
						? details.node.title || UNTITLED
						: details.node.sessionName || "-"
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
			// The two blank lines around the body count too, so the details keep the list's height.
			for (const line of fitDetailsBody(body, viewportRows + 2).lines) lines.push(line ? row(dim(line)) : blank())
		} else if (table) {
			// The reason of a failure must stay readable; the fixed notes are short.
			const note = table.wrapNote ? wrapTextWithAnsi(table.note ?? "", hintW) : table.note ? [table.note] : []
			lines.push(...this.renderList(table.rows, table.selected, note, viewportRows).map(row))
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

	/** Scroll indicators, the visible rows, the lines of an optional note, padded to the viewport. */
	private renderList(rows: string[], selected: number, note: string[], viewportRows: number): string[] {
		const dim = (s: string) => this.theme.fg("dim", s)
		// At least one row of the list stays visible next to a long note.
		const listRows = Math.max(1, viewportRows - note.length)
		const { start, end } = computeVisibleWindow(selected, rows.length, listRows)
		const out: string[] = [start > 0 ? dim(`  ↑ ${start} more`) : ""]
		out.push(...rows.slice(start, end))
		for (const line of note) if (out.length - 1 < viewportRows) out.push(dim(`  ${line}`))
		while (out.length - 1 < viewportRows) out.push("")
		out.push(end < rows.length ? dim(`  ↓ ${rows.length - end} more`) : "")
		return out
	}

	private workspaceTable(contentW: number): Table {
		const { theme } = this
		const accent = (s: string) => theme.fg("accent", s)
		// Widths come from every workspace, not only the matches, so columns hold still while searching.
		const values: Record<string, (n: RemoteWorkspaceNode) => string> = {
			sessions: (n) => sessionCountText(n, ""),
			status: (n) => STATUS_LABEL[n.row.status],
			// Not the activity: the API reports none, and `lastActivityAt` only repeats this date.
			created: (n) => this.ageLabel(n.row.createdAt),
		}
		const column = (id: string, header: string): TableColumn => ({
			id,
			header,
			width: Math.max(visibleWidth(header), ...this.nodeList.map((n) => visibleWidth(values[id]?.(n) ?? ""))),
		})
		const columns = [column("sessions", "RUNNING SESSIONS"), column("status", "STATUS"), column("created", "CREATED")]
		const nameNatural = Math.max(
			visibleWidth("WORKSPACE"),
			...this.nodeList.map((n) => visibleWidth(workspaceName(n) + sessionsMarker(n))),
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
				if (c.id === "sessions") return cell(text, c.width, countStyle(theme, node))
				if (c.id === "status") return cell(text, c.width, statusStyle(theme, node.row.status))
				return cell(text, c.width)
			})
			return [`${prefix}${name}`, ...cells].join(gap)
		})
		const note =
			this.nodeList.length === 0 ? "(no workspaces)" : items.length === 1 ? "No workspaces match." : undefined
		return { header, rows, selected: this.workspaceIndex, note }
	}

	private sessionsNote(node: RemoteWorkspaceNode, all: SessionItem[], shown: SessionItem[]): string | undefined {
		const state = this.chats.get(node.row.id)
		const isRow = (item: SessionItem) => !isPinned(item)
		if (state?.kind === "loading") return LOADING_SESSIONS_NOTE
		// Rows that are already shown refresh silently, the same way the workspace list does.
		if (state?.kind === "loaded" && state.refreshing && !all.some(isRow)) return LOADING_SESSIONS_NOTE
		if (all.some(isRow) && !shown.some(isRow)) return NO_MATCH_NOTE
		if (state?.kind === "failed") return chatsFailedNote(state.reason)
		if (state?.kind === "loaded" && state.failure !== undefined) return chatsFailedNote(state.failure)
		if (all.some(isRow)) return undefined
		return this.showsWakeRow(node) ? wakeNote(node, this.wakes?.get(node.row.id)) : emptySessionsNote(node)
	}

	private sessionTable(node: RemoteWorkspaceNode, contentW: number): Table {
		const { theme } = this
		const accent = (s: string) => theme.fg("accent", s)
		// Widths come from every row, not only the matches, so columns hold still while searching.
		const all = this.allSessionItems(node)
		const values: Record<string, (item: RowItem) => string> = {
			folder: (item) => folderLabel(item.node.cwd),
			status: (item) => (item.kind === "session" ? SESSION_STATUS.running : SESSION_STATUS.saved),
			last: (item) => this.ageLabel(item.node.lastActivityAt),
		}
		const widest = (header: string, value: (item: RowItem) => string) =>
			all.reduce(
				(width, item) => (isPinned(item) ? width : Math.max(width, visibleWidth(value(item)))),
				visibleWidth(header),
			)
		const column = (id: string, header: string, max = Number.POSITIVE_INFINITY): TableColumn => ({
			id,
			header,
			width: Math.min(
				max,
				widest(header, (item) => values[id]?.(item) ?? ""),
			),
		})
		const columns = [
			column("folder", "FOLDER", FOLDER_MAX_WIDTH),
			column("status", "STATUS"),
			column("last", "LAST ACTIVE"),
		]
		const fit = fitColumns(
			contentW - 2,
			widest("SESSION", itemTitle),
			columns,
			["last", "folder", "status"],
			MIN_TITLE_WIDTH,
		)
		const gap = " ".repeat(GAP)
		const header = [cell("SESSION", fit.nameW), ...fit.columns.map((c) => cell(c.header, c.width))].join(gap)

		const items = this.sessionItems(node)
		const rows = items.map((item, i) => {
			const selected = i === this.sessionIndex
			const prefix = selected ? accent("> ") : "  "
			// Pinned rows have no other cells, so they may use the whole width.
			if (isPinned(item)) return `${prefix}${accent(itemTitle(item))}`
			const name = cell(itemTitle(item), fit.nameW, selected ? accent : undefined)
			const cells = fit.columns.map((c) => {
				const text = values[c.id]?.(item) ?? ""
				if (c.id !== "status") return cell(text, c.width)
				return cell(text, c.width, (s) => theme.fg(item.kind === "chat" ? "dim" : "text", s))
			})
			return [`${prefix}${name}`, ...cells].join(gap)
		})
		const note = this.sessionsNote(node, all, items)
		const state = this.chats.get(node.row.id)
		// The hibernated and wake notes are long, and a failed wake has a reason to read.
		const wrapNote =
			state?.kind === "failed" || (state?.kind === "loaded" && state.failure !== undefined) || canWake(node)
		return { header, rows, selected: this.sessionIndex, note, wrapNote }
	}

	invalidate(): void {}
	dispose(): void {
		this.disposed = true
		this.teardown()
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
