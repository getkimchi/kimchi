import { homedir } from "node:os"
import { basename } from "node:path"
import {
	getMarkdownTheme,
	getSelectListTheme,
	keyHint,
	type SessionInfo,
	SessionSelectorComponent,
} from "@earendil-works/pi-coding-agent"
import {
	type Component,
	getKeybindings,
	type Input,
	matchesKey,
	Spacer,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { type EnvironmentTab, EnvironmentTabs, TAB_LABELS } from "./extensions/resume-environment-tabs.js"
import { resumeRemoteHostFor, startRemoteSessionOnWorkspace } from "./extensions/resume-remote-start.js"
import { getSessionRoles, type SessionRoleInfo } from "./session-visibility.js"
import { truncateLineToWidth } from "./truncate-lines.js"

// Pi 0.85.1 exposes the selector but not its presentation state. Keep this private
// boundary here; the contract tests instantiate the real upstream component.
type SortMode = Parameters<ReturnType<SessionSelectorComponent["getSessionList"]>["setSortMode"]>[0]
interface SessionListState extends Component {
	allSessions: SessionInfo[]
	filteredSessions: { session: SessionInfo }[]
	selectedIndex: number
	searchInput: Input
	sortMode: SortMode
	nameFilter: "all" | "named"
	showCwd: boolean
	showPath: boolean
	onTogglePath(showPath: boolean): void
	confirmingDeletePath: string | null
	maxVisible: number
	filterSessions(query: string): void
	setSortMode(mode: SortMode): void
	buildTreePrefix(node: { session: SessionInfo }): string
	isCurrentSessionPath(path: string): boolean
	handleInput(data: string): void
}
interface SelectorState extends Pick<SessionSelectorComponent, "children" | "render"> {
	requestRender(): void
	currentSessionsLoader: ConstructorParameters<typeof SessionSelectorComponent>[0]
	allSessionsLoader: ConstructorParameters<typeof SessionSelectorComponent>[1]
	sessionList: SessionListState
	sortMode: SortMode
	header: Component & {
		scope: "current" | "all"
		loading: boolean
		statusMessage: unknown
		showRenameHint: boolean
		loadProgress: { loaded: number; total: number } | null
		setSortMode(mode: SortMode): void
	}
	buildBaseLayout(content: Component, options?: { showHeader?: boolean }): void
}

const colors = getSelectListTheme()
const { bold, code, link, underline } = getMarkdownTheme()

function clean(text: string): string {
	return stripTerminalSequences(text)
		.replace(/\p{Cc}/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
}

function shortPath(path: string, width: number): string {
	const home = homedir()
	const text = clean(path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)
	const length = visibleWidth(text)
	return length <= width ? text : `…${sliceByColumn(text, length - width + 1, Math.max(0, width - 1), true)}`
}

function age(date: Date): string {
	const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60_000))
	if (!Number.isFinite(minutes)) return "Unknown"
	if (minutes < 1) return "now"
	if (minutes < 60) return `${minutes}m ago`
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
	return `${Math.floor(minutes / 1440)}d ago`
}

function dateTime(date: Date): string {
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : "Unknown"
}

function sessionDate(date: Date): string {
	if (!Number.isFinite(date.getTime())) return "Unknown"
	const today = new Date()
	const yesterday = new Date(today)
	yesterday.setDate(today.getDate() - 1)
	if (date.toDateString() === today.toDateString())
		return `Today ${date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false })}`
	if (date.toDateString() === yesterday.toDateString()) return "Yesterday"
	return date.toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
		year: date.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
	})
}

function cell(text: string, width: number): string {
	return truncateLineToWidth(text, width, "…", true)
}

function highlight(text: string, pattern?: RegExp): string {
	const match = pattern?.exec(text)
	if (!match?.[0]) return text
	return text.slice(0, match.index) + code(bold(underline(match[0]))) + text.slice(match.index + match[0].length)
}

// Search itself stays in Pi. This expression only locates visible match context.
function searchPattern(query: string): { pattern?: RegExp; error?: string } {
	const value = query.trim()
	if (!value) return {}
	if (value.startsWith("re:")) {
		if (!value.slice(3).trim()) return { error: "Enter a pattern after re:" }
		try {
			return { pattern: new RegExp(value.slice(3).trim(), "i") }
		} catch {
			return { error: "Invalid regular expression. Fix the pattern or clear the search." }
		}
	}
	const words = (value.match(/"[^"]+"|[^\s"]+/g) ?? [])
		.map((word) => word.replace(/^"|"$/g, "").replace(/\s+/g, " "))
		.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
	return { pattern: new RegExp(words.join("|"), "i") }
}

function preview(session: SessionInfo, query: string, width: number): string {
	const text = clean(query.trim() ? session.allMessagesText : session.firstMessage)
	const match = searchPattern(query).pattern?.exec(text)
	let start = Math.max(0, (match?.index ?? 0) - Math.floor(width / 4))
	// RegExp indices count UTF-16 units; don't start on the low half of an emoji.
	if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--
	const excerpt = (start ? "…" : "") + sliceByColumn(text.slice(start), 0, width * 3, true)
	return excerpt || "(no conversation text)"
}

/** The two tabs, the active one highlighted. Lives on the title row, so it costs no extra line. */
function renderTabBar(tabs: EnvironmentTabs, canSwitch: boolean): string {
	const label = (tab: EnvironmentTab) =>
		tabs.tab === tab
			? colors.selectedText(bold(`[ ${TAB_LABELS[tab]} ]`))
			: colors.description(`  ${TAB_LABELS[tab]}  `)
	return `${label("local")}${label("remote")}${colors.description(canSwitch ? " ← →" : "")}`
}

const STATUS_LABEL: Record<string, string> = {
	running: "Running",
	waiting: "Waiting",
	disconnected: "Disconnected",
	completed: "Completed",
}

/**
 * The Remote tab body. `maxLines` is the room the panel has for it (the Local list is bounded the same way),
 * so a long list scrolls with the selection instead of pushing the footer off a small terminal.
 */
function renderRemoteTab(tabs: EnvironmentTabs, width: number, canStart: boolean, maxLines: number): string[] {
	const sessions = tabs.remoteSessions
	if (sessions.length === 0) {
		return wrapTextWithAnsi(
			colors.noMatch(
				"No remote sessions yet. You don't have a Remote Workspace, so create one in the console, then come back here.",
			),
			width,
		).map((line) => truncateLineToWidth(line, width))
	}
	// A fixed table, not stacked badge/branch paragraphs. At narrow widths optional columns disappear first.
	const showStatus = width >= 40
	const showDetails = width >= 64
	const fixed = 2 + (showStatus ? 14 : 0) + (showDetails ? 14 : 0)
	const remaining = Math.max(6, width - fixed)
	const sessionWidth = Math.max(6, Math.floor(remaining * (showDetails ? 0.55 : 0.66)))
	const branchWidth = Math.max(6, remaining - sessionWidth)
	const columns = (name: string, status: string, branch: string, changes: string) =>
		[
			cell(name, sessionWidth),
			...(showStatus ? [cell(status, 12)] : []),
			...(showDetails ? [cell(branch, branchWidth), cell(changes, 10)] : []),
		].join("  ")
	const items: { lines: string[]; session?: number }[] = []
	let group = ""
	for (const [index, session] of sessions.entries()) {
		if (session.workspaceName !== group) {
			group = session.workspaceName
			items.push({ lines: [bold(truncateLineToWidth(`${group} · ${session.templateName}`, width))] })
		}
		const changes =
			session.changes === "clean"
				? "clean"
				: session.changes === "unknown" || !session.changes
					? "—"
					: `+${session.changes.added} −${session.changes.removed}`
		let row = `  ${columns(session.name, STATUS_LABEL[session.status] ?? "—", session.branch ?? "—", changes)}`
		row = truncateLineToWidth(row, width)
		if (index === tabs.selected) {
			row = truncateLineToWidth(`›${row.slice(1)}`, width)
			row = `\x1b[7m${colors.selectedText(bold(cell(stripTerminalSequences(row), width)))}\x1b[27m`
		}
		items.push({ lines: [row], session: index })
	}

	const footerLines = 3 // blank, counter, key hints
	const room = Math.max(2, maxLines - footerLines - 1) // the persistent table header takes one row
	const selectedAt = Math.max(
		0,
		items.findIndex((item) => item.session === tabs.selected),
	)
	// Grow a window of whole items around the selected one, up to `room` lines.
	let start = selectedAt
	let end = selectedAt + 1
	let used = items[selectedAt]?.lines.length ?? 0
	for (;;) {
		const before = items[start - 1]
		const after = items[end]
		if (before && used + before.lines.length <= room) {
			start -= 1
			used += before.lines.length
		} else if (after && used + after.lines.length <= room) {
			used += after.lines.length
			end += 1
		} else break
	}
	// Keep the column headings even when the rows scroll.
	const lines = [
		colors.description(`  ${columns("SESSION", "STATUS", "BRANCH", "CHANGES")}`),
		...items.slice(start, end).flatMap((item) => item.lines),
	]
	lines.push(
		"",
		colors.description(`${tabs.selected + 1}/${sessions.length} remote sessions`),
		canStart
			? `${keyHint("tui.select.confirm", "start a Remote session here")} · ${keyHint("tui.select.cancel", "cancel")}`
			: `${colors.description("Open /resume inside Kimchi to start a Remote session")} · ${keyHint("tui.select.cancel", "cancel")}`,
	)
	return lines.map((line) => truncateLineToWidth(line, width))
}

function renderSessions(
	list: SessionListState,
	width: number,
	loading: boolean,
	hiddenCount: number,
	sessionRoles: WeakMap<SessionInfo, SessionRoleInfo>,
): string[] {
	const query = list.searchInput.getValue()
	const { pattern, error } = searchPattern(query)
	const lines = [
		...list.searchInput.render(width),
		colors.description('Search names, messages, folders or IDs · "phrase" exact · re:regex'),
	]
	if (loading) {
		lines.push(colors.description("Loading sessions…"))
		return lines.map((line) => truncateLineToWidth(line, width))
	}
	if (error || list.filteredSessions.length === 0) {
		const empty = query.trim()
			? "No matching sessions. Clear the search or press Tab to change folder scope."
			: hiddenCount === list.allSessions.length && hiddenCount > 0
				? "No visible sessions. Press Ctrl+E to show background checks."
				: list.nameFilter === "named"
					? "No named sessions. Toggle the named filter to show all sessions."
					: list.showCwd
						? "No saved sessions yet. Start a conversation to create one."
						: "No sessions in this folder. Press Tab to search all folders."
		lines.push(...wrapTextWithAnsi(colors.noMatch(error ?? empty), width))
		return lines.map((line) => truncateLineToWidth(line, width))
	}

	const dateWidth = width >= 60 ? 13 : 10
	const projectWidth = list.showCwd && width >= 60 ? 18 : 0
	lines.push(
		colors.selectedText(
			bold(`  ${cell("Last active", dateWidth)}${projectWidth ? cell("Project", projectWidth) : ""}Session`),
		),
	)
	const start = Math.max(
		0,
		Math.min(list.selectedIndex - Math.floor(list.maxVisible / 2), list.filteredSessions.length - list.maxVisible),
	)
	const end = Math.min(start + list.maxVisible, list.filteredSessions.length)
	for (let index = start; index < end; index++) {
		const node = list.filteredSessions[index]
		const session = node.session
		const selected = index === list.selectedIndex
		const current = list.isCurrentSessionPath(session.path)
		const title = clean(session.name?.trim() || session.firstMessage || "(untitled session)")
		const dates = code(cell(sessionDate(session.modified), dateWidth))
		const project = projectWidth ? link(cell(`${clean(basename(session.cwd)) || "Unknown"} `, projectWidth)) : ""
		const info = sessionRoles.get(session)
		const badge = info
			? colors.description(
					`[${info.kind === "subagent" ? clean(info.name) : info.kind === "ferment-evaluator" ? "background check" : "internal"}] `,
				)
			: ""
		const label = `${list.buildTreePrefix(node)}${badge}${current ? "[current] " : ""}${highlight(title, pattern)}`
		let row = `${selected ? "› " : "  "}${dates}${project}${selected ? bold(label) : label}`
		row = truncateLineToWidth(row, width)
		if (session.path === list.confirmingDeletePath) row = colors.selectedText(row)
		if (selected) row = `\x1b[7m${colors.selectedText(bold(cell(stripTerminalSequences(row), width)))}\x1b[27m`
		lines.push(row)
	}
	lines.push(
		colors.description(
			`${list.selectedIndex + 1}/${list.filteredSessions.length} sessions${query.trim() ? ` · ${list.allSessions.length - hiddenCount} in scope` : ""}${hiddenCount ? ` · ${hiddenCount} background check${hiddenCount === 1 ? "" : "s"} hidden` : ""}`,
		),
	)
	const selected = list.filteredSessions[list.selectedIndex]?.session
	if (selected) {
		lines.push("")
		const role = sessionRoles.get(selected)
		const internal = role?.kind === "subagent" ? undefined : role
		const parent = list.allSessions.find((session) => session.path === selected.parentSessionPath)
		const labelWidth = 15
		const detail = (label: string, value: string) => colors.description(cell(`${label}:`, labelWidth)) + value
		lines.push(
			detail("Last active", code(`${dateTime(selected.modified)} · ${age(selected.modified)}`)),
			detail("Created", `${dateTime(selected.created)} · ${selected.messageCount} messages`),
			internal
				? detail(
						"Parent",
						clean(parent?.name || parent?.firstMessage || basename(selected.parentSessionPath ?? "")) || "Unavailable",
					)
				: detail("Folder", link(shortPath(selected.cwd, width - labelWidth) || "Unknown")),
			detail("Session", colors.description(clean(selected.id))),
		)
		// Reserve the file row so toggling it cannot move the table or preview.
		lines.push(list.showPath ? detail("File", link(shortPath(selected.path, width - labelWidth))) : "")
		if (internal) {
			lines.push(
				detail(
					"Role",
					internal.kind === "ferment-evaluator" ? "Checks whether the parent task is complete" : "Internal session",
				),
				detail("Initial model", internal.model ? clean(internal.model) : "Not recorded"),
			)
		} else {
			const previewWidth = Math.max(1, width - labelWidth)
			// Reserve both preview rows so selecting a longer message cannot move the menu.
			const context = wrapTextWithAnsi(highlight(preview(selected, query, previewWidth), pattern), previewWidth).concat(
				"",
			)
			lines.push(
				...context
					.slice(0, 2)
					.map(
						(line, index) =>
							(index === 0
								? colors.selectedText(cell(query.trim() ? "Conversation:" : "First message:", labelWidth))
								: " ".repeat(labelWidth)) + line,
					),
			)
		}
	}
	lines.push(
		`${keyHint("tui.select.confirm", list.confirmingDeletePath ? "confirm deletion" : "resume")} · ${keyHint("tui.select.cancel", "cancel")}`,
	)
	return lines.map((line) => truncateLineToWidth(line, width))
}

const installed = new WeakSet<SessionListState>()
const prototype = SessionSelectorComponent.prototype as unknown as SelectorState
const buildBaseLayout = prototype.buildBaseLayout
const render = prototype.render

prototype.render = function (width) {
	return render.call(this, Math.min(width, 120))
}

// Decorate the shared upstream selector, including CLI --resume. Loading, input,
// focus, scope, rename, deletion confirmation and switching remain upstream-owned.
prototype.buildBaseLayout = function (content, options) {
	const list = this.sessionList
	if (!installed.has(list)) {
		installed.add(list)
		const sessionRoles = new WeakMap<SessionInfo, SessionRoleInfo>()
		const isInternal = (session: SessionInfo) => {
			const role = sessionRoles.get(session)
			return role !== undefined && role.kind !== "subagent"
		}
		let showInternal = true
		const tabs = new EnvironmentTabs()
		for (const key of ["currentSessionsLoader", "allSessionsLoader"] as const) {
			const loader = this[key].bind(this)
			this[key] = async (onProgress) => {
				const sessions = await loader(onProgress)
				for (const [session, role] of await getSessionRoles(sessions)) sessionRoles.set(session, role)
				return sessions
			}
		}
		this.sortMode = "threaded"
		this.header.setSortMode("threaded")
		list.setSortMode("threaded")
		const filter = list.filterSessions.bind(list)
		let previousQuery = ""
		list.filterSessions = (query) => {
			if (!query.trim()) {
				this.sortMode = "threaded"
				this.header.setSortMode("threaded")
				list.sortMode = "threaded"
			}
			filter(query)
			if (!showInternal) list.filteredSessions = list.filteredSessions.filter(({ session }) => !isInternal(session))
			const literal = query
				.trim()
				.replace(/^"([^"]+)"$/, "$1")
				.toLowerCase()
			if (literal && !query.trim().startsWith("re:") && list.sortMode !== "recent") {
				// Keep Pi's fuzzy fallback and tie order, but put recognizable literal
				// matches ahead of characters scattered across long conversations.
				list.filteredSessions = list.filteredSessions
					.map((node) => {
						const session = node.session
						const title = (session.name || session.firstMessage).toLowerCase()
						const priority =
							title.includes(literal) || session.id.toLowerCase().includes(literal)
								? 0
								: session.cwd.toLowerCase().includes(literal)
									? 1
									: session.allMessagesText.toLowerCase().includes(literal)
										? 2
										: 3
						return { node, priority }
					})
					.sort((a, b) => a.priority - b.priority)
					.map(({ node }) => node)
			}
			list.selectedIndex =
				query !== previousQuery ? 0 : Math.max(0, Math.min(list.selectedIndex, list.filteredSessions.length - 1))
			previousQuery = query
		}
		const handleInput = list.handleInput.bind(list)
		list.handleInput = (data) => {
			if (!list.confirmingDeletePath) {
				// Left/right switch Local and Remote. In the Local tab they stay with the search box while it has
				// text, so editing a query is unaffected.
				if (tabs.handleSwitchKey(data, tabs.tab === "remote" || !list.searchInput.getValue())) {
					this.requestRender()
					return
				}
				if (tabs.tab === "remote") {
					const remoteKeys = getKeybindings()
					if (tabs.handleRemoteNavigation(data)) {
						this.requestRender()
						return
					}
					if (remoteKeys.matches(data, "tui.select.confirm")) {
						const session = tabs.selectedRemoteSession()
						const host = resumeRemoteHostFor(this)
						if (session && host) void startRemoteSessionOnWorkspace(session, host)
						return
					}
					// Cancel and quit keep working; everything else is ignored, so typing never edits the hidden search.
					if (remoteKeys.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+c")) handleInput(data)
					return
				}
			}
			if (matchesKey(data, "ctrl+e") && !list.confirmingDeletePath) {
				const selected = list.filteredSessions[list.selectedIndex]?.session
				showInternal = !showInternal
				list.filterSessions(list.searchInput.getValue())
				const selectedPath =
					!showInternal && selected && isInternal(selected) ? selected.parentSessionPath : selected?.path
				const index = list.filteredSessions.findIndex(({ session }) => session.path === selectedPath)
				if (index >= 0) list.selectedIndex = index
				return
			}
			const keys = getKeybindings()
			if (!list.confirmingDeletePath && matchesKey(data, "ctrl+f")) {
				list.showPath = !list.showPath
				list.onTogglePath(list.showPath)
				return
			}
			if (!list.confirmingDeletePath && keys.matches(data, "app.session.toggleSort")) {
				if (!list.searchInput.getValue().trim()) return
				this.sortMode = list.sortMode === "recent" ? "relevance" : "recent"
				this.header.setSortMode(this.sortMode)
				list.setSortMode(this.sortMode)
				return
			}
			if (
				this.header.loading &&
				(keys.matches(data, "tui.select.confirm") ||
					keys.matches(data, "app.session.rename") ||
					keys.matches(data, "app.session.delete") ||
					(keys.matches(data, "app.session.deleteNoninvasive") && !list.searchInput.getValue()))
			)
				return
			handleInput(data)
		}
		const renderHeader = this.header.render.bind(this.header)
		this.header.render = (width) => {
			const sort =
				list.sortMode !== "recent" && list.searchInput.getValue().trim()
					? "Best match"
					: list.sortMode === "threaded"
						? "Threads"
						: "Last active"
			const scope =
				tabs.tab === "remote" ? "Remote workspaces" : this.header.scope === "current" ? "Current folder" : "All folders"
			const progress = this.header.loadProgress
			const loading = this.header.loading ? ` · Loading${progress ? ` ${progress.loaded}/${progress.total}` : "…"}` : ""
			const named = list.nameFilter === "named" ? " · Named only" : ""
			const hints = renderHeader(width).slice(1)
			if (tabs.tab === "remote") {
				hints[0] = truncateLineToWidth(colors.description("← → switch between Local and Remote"), width)
				hints[1] = ""
			} else if (!list.confirmingDeletePath && !this.header.statusMessage) {
				const sortHint = list.searchInput.getValue().trim()
					? ` · ${keyHint("app.session.toggleSort", `sort: ${list.sortMode === "recent" ? "best match" : "last active"}`)}`
					: ""
				hints[0] = truncateLineToWidth(
					`${keyHint("tui.input.tab", "scope")}${sortHint} · ${colors.selectedText("ctrl+e")} ${showInternal ? "hide" : "show"} background checks`,
					width,
				)
				hints[1] = truncateLineToWidth(
					`${keyHint("app.session.toggleNamedFilter", "named")} · ${keyHint("app.session.delete", "delete")} · ${colors.selectedText("ctrl+f")} file (${list.showPath ? "on" : "off"})${this.header.showRenameHint ? ` · ${keyHint("app.session.rename", "rename")}` : ""}`,
					width,
				)
			}
			const tabBar = renderTabBar(tabs, tabs.tab === "remote" || !list.searchInput.getValue())
			// Tabs sit at the left of the current-folder scope, not in a row of their own below the search field.
			const title = colors.selectedText(
				bold(`Resume session · ${tabBar} · ${scope}${tabs.tab === "remote" ? "" : ` · ${sort}${named}${loading}`}`),
			)
			return [truncateLineToWidth(title, width), ...hints]
		}
		list.render = (width) => {
			// Leave room for the 18 panel rows and up to three harness footer rows.
			list.maxVisible = Math.max(1, Math.min(10, (process.stdout.rows || 40) - 21))
			// Rows left for the Remote body: harness footer, border, title, two hint rows, closing border.
			const remoteRoom = Math.max(5, (process.stdout.rows || 40) - 3 - 5)
			if (tabs.tab === "remote") {
				return renderRemoteTab(tabs, width, resumeRemoteHostFor(this) !== undefined, remoteRoom)
			}
			const hiddenCount = showInternal ? 0 : list.allSessions.filter((session) => isInternal(session)).length
			return renderSessions(list, width, this.header.loading, hiddenCount, sessionRoles)
		}
	}
	buildBaseLayout.call(this, content, options)
	if (content === list) this.children = this.children.filter((child) => !(child instanceof Spacer))
}
