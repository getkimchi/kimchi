import { emitKeypressEvents } from "node:readline"
import {
	type Component,
	isKeyRelease,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import {
	type RemoteWorkspacePresentation,
	setRemoteWorkspacePresentation,
} from "./remote-workspace-prototype-context.js"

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

function truncate(text: string, width: number): string {
	return truncateToWidth(text, Math.max(1, width), "…")
}
function padded(text: string, width: number): string {
	return truncate(text, width) + " ".repeat(Math.max(0, width - visibleWidth(truncate(text, width))))
}

export class RemoteWorkspaceBrowser implements Component {
	private tab = 0
	private selectedSession = 0
	private refreshed = false

	constructor(
		private readonly theme: WorkspaceBrowserTheme,
		private readonly tui: { requestRender(): void },
		private readonly done: (result: RemoteWorkspacePresentation | undefined) => void,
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
	private renderSessions(): string[] {
		const all = this.activeWorkspace === undefined
		const sessionWidth = 36
		const lines = [this.dim("SESSION"), this.dim("─".repeat(22))]
		this.visibleSessions.forEach((session, index) => {
			const selected = index === this.selectedSession
			const title = `${selected ? ">" : " "} ${padded(session.name, sessionWidth)} ${session.status}`
			lines.push(selected ? this.theme.fg("accent", title) : title)
			const metadata = [all ? session.workspaceName : "", this.branchText(session), this.changesText(session)]
				.filter(Boolean)
				.join(" · ")
			lines.push(this.dim(`   ${metadata}`))
			if (index < this.visibleSessions.length - 1) lines.push("")
		})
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
		return [
			this.theme.bold("Remote Workspaces"),
			this.dim("Choose a session to resume. The first tab keeps every workspace in view."),
			"",
			...this.renderTabs(),
			"",
			this.theme.bold(workspace ? `${workspace.workspaceName} · ${workspace.templateName}` : "All workspaces"),
			"",
			...this.renderSessions(),
			"",
			this.dim("Uncertainties are shown as —. Uncommitted changes are worktree-specific, not a branch-wide diff."),
			this.dim(
				this.refreshed ? "Diff status refreshed just now (prototype data)." : "r refresh diff · enter resume session",
			),
			this.dim("←/→ tabs · ↑/↓ session · enter resume · esc stay local"),
		].flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 4)))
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
