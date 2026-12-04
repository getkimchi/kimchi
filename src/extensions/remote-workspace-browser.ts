import { emitKeypressEvents } from "node:readline"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	isKeyRelease,
	Key,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { runNewWorkspace } from "../commands/new-workspace.js"
import { runStartRemoteWorkspace } from "../commands/start-remote-workspace.js"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"
import { pinWorkspace } from "./remote-workspace-prototype-preferences.js"
import { MOCK_REMOTE_SESSIONS, type MockRemoteSession } from "./remote-workspace-prototype-sessions.js"

export interface WorkspaceBrowserTheme {
	fg(color: string, text: string): string
	bold(text: string): string
}

type WorkspaceSession = MockRemoteSession
type SessionTableColumn = "session" | "status" | "branch" | "changes"

/** Compact, fixed columns. Optional columns vanish before they become unreadably narrow. */
function sessionTableCell(text: string, width: number): string {
	const value = truncateToWidth(text, Math.max(1, width))
	return value + " ".repeat(Math.max(0, width - visibleWidth(value)))
}

function sessionTableColumns(width: number): { status: boolean; details: boolean; session: number; branch: number } {
	const status = width >= 40
	const details = width >= 64
	const remaining = Math.max(1, width - 2 - (status ? 14 : 0) - (details ? 14 : 0))
	const session = Math.max(1, Math.floor(remaining * (details ? 0.55 : 0.66)))
	return { status, details, session, branch: remaining - session }
}

function sessionTableRow(width: number, values: Record<SessionTableColumn, string>): string {
	const columns = sessionTableColumns(width)
	return [
		sessionTableCell(values.session, columns.session),
		...(columns.status ? [sessionTableCell(values.status, 12)] : []),
		...(columns.details ? [sessionTableCell(values.branch, columns.branch), sessionTableCell(values.changes, 10)] : []),
	].join("  ")
}

const SESSIONS = MOCK_REMOTE_SESSIONS

export const CREATE_NEW_WORKSPACE = "new-workspace"
export const NEW_REMOTE_SESSION = "new-remote-session"
export type RemoteWorkspaceBrowserResult =
	| RemoteWorkspacePresentation
	| typeof CREATE_NEW_WORKSPACE
	| typeof NEW_REMOTE_SESSION

export class RemoteWorkspaceBrowser implements Component {
	private tab = 0
	private selectedSession = 0
	private refreshed = false

	constructor(
		private readonly theme: WorkspaceBrowserTheme,
		private readonly tui: { requestRender(): void },
		private readonly done: (result: RemoteWorkspaceBrowserResult | undefined) => void,
		private readonly preferencesFilePath?: string,
	) {}

	private get workspaces(): Array<{ workspaceName: string; templateName: string; count: number }> {
		return [...new Set(SESSIONS.map((session) => session.workspaceName))].map((workspaceName) => ({
			workspaceName,
			templateName: SESSIONS.find((session) => session.workspaceName === workspaceName)?.templateName ?? "",
			count: SESSIONS.filter((session) => session.workspaceName === workspaceName).length,
		}))
	}
	private get tabs(): string[] {
		return ["All", ...this.workspaces.map((workspace) => workspace.workspaceName), "+ New workspace"]
	}
	private get creatingWorkspace(): boolean {
		return this.tab === this.tabs.length - 1
	}
	private get activeWorkspace(): { workspaceName: string; templateName: string } | undefined {
		return this.tab === 0 ? undefined : this.workspaces[this.tab - 1]
	}
	private get visibleSessions(): WorkspaceSession[] {
		const workspace = this.activeWorkspace
		return workspace ? SESSIONS.filter((session) => session.workspaceName === workspace.workspaceName) : SESSIONS
	}
	private get activeSession(): WorkspaceSession | undefined {
		return this.visibleSessions[this.selectedSession]
	}
	private dim(text: string): string {
		return this.theme.fg("dim", text)
	}
	/** Semantic/status/control text: brighter than decorative chrome. */
	private secondary(text: string): string {
		return this.theme.fg("muted", text)
	}
	private refresh(): void {
		this.refreshed = true
		this.tui.requestRender()
	}
	private changesText(session: WorkspaceSession): string {
		if (session.changes === "clean") return this.theme.fg("success", "clean")
		if (session.changes === "unknown" || session.changes === undefined) return this.secondary("—")
		return `${this.theme.fg("success", `+${session.changes.added}`)} ${this.theme.fg("error", `−${session.changes.removed}`)}`
	}
	private branchText(session: WorkspaceSession): string {
		return session.branch ? this.theme.fg("text", session.branch) : this.secondary("—")
	}
	private renderTabs(): string[] {
		return [
			this.tabs
				.map((label, index) => {
					const text = index === this.tab ? `[ ${label} ]` : `  ${label}  `
					return index === this.tab ? this.theme.fg("accent", text) : this.secondary(text)
				})
				.join("  "),
		]
	}
	private statusText(session: WorkspaceSession): string {
		switch (session.status) {
			case "running":
				return this.theme.fg("success", "Running")
			case "waiting":
				return this.theme.fg("warning", "Waiting")
			case "disconnected":
				return this.secondary("Disconnected")
			case "completed":
				return this.secondary("Completed")
		}
	}
	private frame(content: string[], width: number): string[] {
		const safeWidth = Math.max(1, width)
		const bodyWidth = Math.max(1, safeWidth - 4)
		const title = " Remote sessions "
		const left = Math.max(0, Math.floor((bodyWidth - visibleWidth(title)) / 2))
		const right = Math.max(0, bodyWidth - visibleWidth(title) - left)
		const lines = [this.dim(`╭─${"─".repeat(left)}${title}${"─".repeat(right)}╮`)]
		for (const rawLine of content) {
			for (const line of wrapTextWithAnsi(rawLine, bodyWidth)) {
				const padded = line + " ".repeat(Math.max(0, bodyWidth - visibleWidth(line)))
				lines.push(this.dim(`│ ${padded} │`))
			}
		}
		lines.push(this.dim(`╰${"─".repeat(Math.max(1, bodyWidth + 2))}╯`))
		return lines
	}
	private renderSessions(width: number): string[] {
		const all = this.activeWorkspace === undefined
		const groups = all
			? this.workspaces.map((workspace) => ({
					workspace,
					sessions: this.visibleSessions.filter((session) => session.workspaceName === workspace.workspaceName),
				}))
			: [{ workspace: this.activeWorkspace, sessions: this.visibleSessions }]
		const lines: string[] = []
		for (const [groupIndex, group] of groups.entries()) {
			if (all && group.workspace) lines.push(this.theme.bold(group.workspace.workspaceName))
			for (const session of group.sessions) {
				const selected = this.visibleSessions.indexOf(session) === this.selectedSession
				const row = `${selected ? ">" : " "} ${sessionTableRow(width, {
					session: session.name,
					status: this.statusText(session),
					branch: this.branchText(session),
					changes: this.changesText(session),
				})}`
				lines.push(
					selected ? `\x1b[7m${this.theme.bold(sessionTableCell(stripTerminalSequences(row), width))}\x1b[27m` : row,
				)
			}
			if (groupIndex < groups.length - 1) lines.push("")
		}
		lines.push(
			"",
			this.selectedSession === this.visibleSessions.length
				? this.theme.fg("accent", "> Start a new Remote session (n)")
				: this.secondary("  + Start a new Remote session (n)"),
		)
		return lines
	}
	render(width: number): string[] {
		const workspace = this.activeWorkspace
		const content = this.creatingWorkspace
			? [
					...this.renderTabs(),
					this.theme.bold("New workspace"),
					this.secondary(
						"Create or configure workspaces and templates in the Kimchi console. Nothing opens without your confirmation.",
					),
					"",
					this.secondary("Enter continue · ←→ workspaces · Esc close"),
				]
			: [
					this.secondary(`${SESSIONS.length} sessions · ${this.workspaces.length} workspaces`),
					"",
					...this.renderTabs(),
					...(workspace ? [this.theme.bold(`${workspace.workspaceName} · ${workspace.templateName}`)] : []),
					this.secondary(
						`  ${sessionTableRow(width - 4, { session: "SESSION", status: "STATUS", branch: "BRANCH", changes: "CHANGES" })}`,
					),
					...this.renderSessions(width - 4),
					"",
					this.secondary("↑↓ select · ←→ workspaces · Enter open · n new session"),
					this.secondary(
						this.refreshed
							? "Refreshed now · r refresh · p make default · Esc close"
							: "r refresh · p make default · Esc close",
					),
				]
		return this.frame(content, width)
	}
	invalidate(): void {}

	private moveTab(delta: number): void {
		this.tab = Math.max(0, Math.min(this.tabs.length - 1, this.tab + delta))
		this.selectedSession = 0
		this.tui.requestRender()
	}
	handleInput(data: string): void {
		if (isKeyRelease(data)) return
		if (data === "q" || matchesKey(data, Key.ctrl("c"))) {
			this.done(undefined)
			return
		}
		if (matchesKey(data, Key.escape)) {
			this.done(undefined)
			return
		}
		if (matchesKey(data, Key.left) || data === "h") {
			this.moveTab(-1)
			return
		}
		if (matchesKey(data, Key.right) || data === "l") {
			this.moveTab(1)
			return
		}
		if (matchesKey(data, Key.up) || data === "k") {
			this.selectedSession = Math.max(0, this.selectedSession - 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.selectedSession = Math.min(this.visibleSessions.length, this.selectedSession + 1)
			this.tui.requestRender()
			return
		}
		if (data === "r") {
			this.refresh()
			return
		}
		if (data === "n" && !this.creatingWorkspace) {
			this.done(NEW_REMOTE_SESSION)
			return
		}
		if (matchesKey(data, Key.enter)) {
			if (this.creatingWorkspace) {
				this.done(CREATE_NEW_WORKSPACE)
				return
			}
			if (this.selectedSession === this.visibleSessions.length) {
				this.done(NEW_REMOTE_SESSION)
				return
			}
			const session = this.activeSession
			if (session) this.done({ workspaceName: session.workspaceName, templateName: session.templateName })
			return
		}
		if (data === "p") {
			if (this.creatingWorkspace) return
			const session = this.activeSession
			if (session) {
				pinWorkspace(
					{ workspaceName: session.workspaceName, templateName: session.templateName },
					this.preferencesFilePath,
				)
				this.done({ workspaceName: session.workspaceName, templateName: session.templateName })
			}
		}
	}
}

/** `/remote` uses the very same browser as the pre-session `--remote` flow. */
export function browseRemoteSessions(ctx: ExtensionContext): Promise<RemoteWorkspaceBrowserResult | undefined> {
	return ctx.ui.custom<RemoteWorkspaceBrowserResult | undefined>(
		(tui, theme, _kb, done) => new RemoteWorkspaceBrowser(theme, tui, done),
	)
}

interface KeyEvent {
	name?: string
	sequence?: string
	ctrl?: boolean
}

function toTuiInput(key: KeyEvent): string {
	if (key.ctrl && key.name === "c") return "\x03"
	if (key.name === "return") return "\r"
	if (key.name === "left") return "\x1b[D"
	if (key.name === "right") return "\x1b[C"
	if (key.name === "up") return "\x1b[A"
	if (key.name === "down") return "\x1b[B"
	return key.sequence ?? key.name ?? ""
}

const PRE_SESSION_THEME: WorkspaceBrowserTheme = {
	fg: (_color, text) => text,
	bold: (text) => text,
}

/** Run both workspace and session selection before AgentSession/main() exists. */
export async function runRemoteWorkspaceBrowserBeforeSession(): Promise<void> {
	const input = process.stdin
	const output = process.stdout
	const wasRaw = input.isRaw
	let selected: RemoteWorkspaceBrowserResult | undefined
	let finished = false
	let complete = () => {}
	const completion = new Promise<void>((resolve) => {
		complete = resolve
	})

	const browser = new RemoteWorkspaceBrowser(PRE_SESSION_THEME, { requestRender: draw }, (value) => {
		if (finished) return
		finished = true
		selected = value
		complete()
	})

	function draw(): void {
		output.write("\x1b[2J\x1b[H")
		for (const line of browser.render(output.columns || 100)) output.write(`${line}\n`)
	}
	function onKeypress(_text: string, key: KeyEvent): void {
		const data = toTuiInput(key)
		if (data) browser.handleInput(data)
	}

	emitKeypressEvents(input)
	try {
		if (input.setRawMode) input.setRawMode(true)
		input.resume()
		input.on("keypress", onKeypress)
		draw()
		await completion
	} finally {
		input.removeListener("keypress", onKeypress)
		if (input.setRawMode) input.setRawMode(wasRaw ?? false)
		if (!wasRaw) input.pause()
		output.write("\x1b[2J\x1b[H")
	}

	if (selected === CREATE_NEW_WORKSPACE) {
		await runNewWorkspace(process.cwd())
	} else if (selected === NEW_REMOTE_SESSION) {
		await runStartRemoteWorkspace(process.cwd())
	} else if (selected) {
		setRemoteWorkspacePresentation(selected)
	}
}
