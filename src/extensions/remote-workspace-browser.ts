import { emitKeypressEvents } from "node:readline"
import { type Component, isKeyRelease, Key, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"
import { pinWorkspace } from "./remote-workspace-prototype-preferences.js"

export interface WorkspaceBrowserTheme {
	fg(color: string, text: string): string
	bold(text: string): string
}

/** Experimental metadata. Production must collect branch/diff per worktree on refresh. */
interface WorkspaceSession extends RemoteWorkspacePresentation {
	name: string
	status: "running" | "waiting" | "disconnected" | "completed"
	branch?: string
	changes?: { added: number; removed: number } | "clean" | "unknown"
}

const SESSIONS: WorkspaceSession[] = [
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Fix flaky checkout tests",
		status: "running",
		branch: "fix/checkout-tests",
		changes: { added: 187, removed: 32 },
	},
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Investigate bundle size",
		status: "waiting",
		branch: "main",
		changes: "clean",
	},
	{
		workspaceName: "storefront-redesign",
		templateName: "team-frontend",
		name: "Read dependency audit",
		status: "completed",
		changes: "unknown",
	},
	{
		workspaceName: "billing-webhooks",
		templateName: "team-backend",
		name: "Retry webhook delivery",
		status: "disconnected",
		branch: "fix/webhook-retry",
		changes: { added: 42, removed: 18 },
	},
	{
		workspaceName: "billing-webhooks",
		templateName: "team-backend",
		name: "Explore billing schema",
		status: "running",
		branch: "main",
		changes: "clean",
	},
]

export class RemoteWorkspaceBrowser implements Component {
	private tab = 0
	private selectedSession = 0
	private refreshed = false

	constructor(
		private readonly theme: WorkspaceBrowserTheme,
		private readonly tui: { requestRender(): void },
		private readonly done: (result: RemoteWorkspacePresentation | undefined) => void,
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
		return [
			`All (${SESSIONS.length})`,
			...this.workspaces.map((workspace) => `${workspace.workspaceName} (${workspace.count})`),
		]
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
	private refresh(): void {
		this.refreshed = true
		this.tui.requestRender()
	}
	private changesText(session: WorkspaceSession): string {
		if (session.changes === "clean") return this.theme.fg("success", "clean")
		if (session.changes === "unknown" || session.changes === undefined) return this.dim("—")
		return `${this.theme.fg("success", `+${session.changes.added}`)} ${this.theme.fg("error", `−${session.changes.removed}`)}`
	}
	private branchText(session: WorkspaceSession): string {
		return session.branch ?? this.dim("—")
	}
	private renderTabs(): string[] {
		return [
			this.tabs
				.map((label, index) => {
					const text = index === this.tab ? `[ ${label} ]` : `  ${label}  `
					return index === this.tab ? this.theme.fg("accent", text) : this.dim(text)
				})
				.join("  "),
		]
	}
	private statusBadge(session: WorkspaceSession): string {
		const label = `[${session.status.toUpperCase()}]`
		switch (session.status) {
			case "running":
				return this.theme.fg("success", label)
			case "waiting":
				return this.theme.fg("warning", label)
			case "disconnected":
			case "completed":
				return this.dim(label)
		}
	}
	private frame(content: string[], width: number): string[] {
		const safeWidth = Math.max(1, width)
		const bodyWidth = Math.max(1, safeWidth - 4)
		const title = " Remote Workspaces "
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
	private renderSessions(): string[] {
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
				const title = `${selected ? ">" : " "} ${this.statusBadge(session)} ${session.name}`
				lines.push(selected ? this.theme.fg("accent", title) : title)
				if (session.branch === undefined || session.changes === "unknown") {
					lines.push(this.dim(`     ${this.branchText(session)} · ${this.changesText(session)}`))
				} else if (!(session.branch === "main" && session.changes === "clean")) {
					lines.push(this.dim(`     ${this.branchText(session)} · ${this.changesText(session)}`))
				}
			}
			if (groupIndex < groups.length - 1) lines.push("")
		}
		const session = this.activeSession
		if (session?.branch === undefined) {
			lines.push(
				"",
				this.dim("Selected session has no checkout metadata. We show — rather than guessing a branch or clean state."),
			)
		}
		return lines
	}
	render(width: number): string[] {
		const workspace = this.activeWorkspace
		const content = [
			this.dim(`${SESSIONS.length} sessions · ${this.workspaces.length} workspaces`),
			"",
			...this.renderTabs(),
			...(workspace ? [this.theme.bold(`${workspace.workspaceName} · ${workspace.templateName}`)] : []),
			...this.renderSessions(),
			"",
			this.dim("←/→ workspace · ↑/↓ session · enter resume · p default"),
			this.dim(this.refreshed ? "refreshed just now · esc close" : "r refresh · esc close"),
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
			this.selectedSession = Math.min(this.visibleSessions.length - 1, this.selectedSession + 1)
			this.tui.requestRender()
			return
		}
		if (data === "r") {
			this.refresh()
			return
		}
		if (matchesKey(data, Key.enter)) {
			const session = this.activeSession
			if (session) this.done({ workspaceName: session.workspaceName, templateName: session.templateName })
			return
		}
		if (data === "p") {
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
	let selected: RemoteWorkspacePresentation | undefined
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

	if (selected) setRemoteWorkspacePresentation(selected)
}
