/**
 * Create-flow Connections step: Enter on GitHub/GitLab opens OAuth in the browser.
 * When the user returns (prototype wait), the row shows connected.
 */
import type { Theme } from "@earendil-works/pi-coding-agent"
import { type Component, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui"
import {
	connectionsFor,
	GIT_AUTH_URL,
	markGitHubConnected,
	markGitLabConnected,
	PROTOTYPE_OAUTH_APPS,
	type WorkspaceConnectionId,
} from "./remote-workspace-prototype-connections.js"

export type WorkspaceConnectionsStepResult =
	| { action: "continue"; connectionIds: string[] }
	| { action: "cancelled" }

export interface WorkspaceConnectionsStepDeps {
	openBrowser(url: string): Promise<unknown>
	wait(ms: number): Promise<void>
	notify?(message: string, level?: "info" | "warning" | "error"): void
}

const CONNECT_WAIT_MS = 1_500
const CONTINUE_ID = "continue" as const

type Row =
	| { kind: "connection"; id: WorkspaceConnectionId; label: string; connected: boolean; account?: string }
	| { kind: "continue" }

export class WorkspaceConnectionsStep implements Component {
	private selected = 0
	private busy = false
	private status = ""

	constructor(
		private readonly theme: Theme,
		private readonly tui: Pick<TUI, "requestRender">,
		private readonly workspaceName: string,
		private readonly deps: WorkspaceConnectionsStepDeps,
		private readonly done: (result: WorkspaceConnectionsStepResult) => void,
	) {}

	invalidate(): void {}

	handleInput(data: string): void {
		if (this.busy) return
		if (matchesKey(data, "escape")) {
			this.done({ action: "cancelled" })
			return
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selected = Math.max(0, this.selected - 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selected = Math.min(this.rows().length - 1, this.selected + 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "return")) {
			void this.activate()
		}
	}

	render(width: number): string[] {
		const w = Math.max(1, width)
		const paint = this.paint()
		const rows = this.rows()
		if (this.selected >= rows.length) this.selected = Math.max(0, rows.length - 1)

		const lines: string[] = [
			paint.bold(paint.text("Create your first workspace")),
			paint.dim("Connections — Enter opens OAuth in your browser. You can’t add these later."),
			"",
		]

		for (const [index, row] of rows.entries()) {
			lines.push(truncateToWidth(this.renderRow(row, index === this.selected, paint), w, "…"))
		}

		if (this.status) {
			lines.push("")
			lines.push(paint.dim(`  ${this.status}`))
		}

		lines.push("")
		const enterHint = rows[this.selected]?.kind === "continue" ? "Continue" : "Connect"
		lines.push(
			paint.dim("Keyboard: ") +
				paint.accent("↑/↓") +
				paint.dim(" Navigate  ") +
				paint.accent("enter") +
				paint.dim(` ${enterHint}  `) +
				paint.accent("esc") +
				paint.dim(" Cancel"),
		)
		return lines
	}

	private paint() {
		return {
			accent: (text: string) => this.theme.fg("accent", text),
			dim: (text: string) => this.theme.fg("dim", text),
			text: (value: string) => this.theme.fg("text", value),
			bold: (value: string) => this.theme.bold(value),
			success: (value: string) => this.theme.fg("success", value),
			warning: (value: string) => this.theme.fg("warning", value),
		}
	}

	private rows(): Row[] {
		const connections = connectionsFor(this.workspaceName)
		return [
			...connections.map((connection) => ({
				kind: "connection" as const,
				id: connection.id,
				label: connection.label,
				connected: connection.connected,
				...(connection.account ? { account: connection.account } : {}),
			})),
			{ kind: "continue" },
		]
	}

	private renderRow(row: Row, selected: boolean, paint: ReturnType<WorkspaceConnectionsStep["paint"]>): string {
		const { accent, dim, text, success, warning } = paint
		const cursor = selected ? accent("> ") : "  "
		if (row.kind === "continue") {
			const label = "Continue"
			return `${cursor}${selected ? accent(label) : text(label)}${dim("  · next: Credentials")}`
		}
		const dot = row.connected ? success("●") : dim("○")
		const name = selected ? accent(row.label) : text(row.label)
		const status = row.connected
			? success(`connected${row.account ? ` · ${row.account}` : ""}`)
			: warning("not connected — Enter to connect")
		return `${cursor}${dot} ${name}  ${status}`
	}

	private async activate(): Promise<void> {
		const row = this.rows()[this.selected]
		if (!row) return
		if (row.kind === "continue") {
			this.done({
				action: "continue",
				connectionIds: connectionsFor(this.workspaceName)
					.filter((connection) => connection.connected)
					.map((connection) => connection.id),
			})
			return
		}
		if (row.connected) {
			this.status = `${row.label} is already connected.`
			this.tui.requestRender()
			return
		}
		const app = PROTOTYPE_OAUTH_APPS.find((entry) => entry.id === row.id)
		if (!app) return

		this.busy = true
		this.status = `Opening ${row.label}…`
		this.tui.requestRender()
		await this.deps.openBrowser(app.authUrl)
		this.status = `Waiting for ${row.label} in the browser… Come back here when you’re done.`
		this.deps.notify?.(this.status, "info")
		this.tui.requestRender()
		await this.deps.wait(CONNECT_WAIT_MS)

		if (row.id === "github") markGitHubConnected(this.workspaceName)
		else if (row.id === "gitlab") markGitLabConnected(this.workspaceName)

		this.status = `${row.label} connected.`
		this.deps.notify?.(this.status, "info")
		this.busy = false
		this.tui.requestRender()
	}
}

/** In-session Connections step. */
export async function promptWorkspaceConnections(
	ctx: {
		ui: {
			custom: <T>(
				factory: (
					tui: TUI,
					theme: Theme,
					kb: unknown,
					done: (result: T) => void,
				) => Component,
			) => Promise<T>
			notify: (message: string, level?: "info" | "warning" | "error") => void
		}
	},
	workspaceName: string,
	deps: WorkspaceConnectionsStepDeps,
): Promise<WorkspaceConnectionsStepResult> {
	return ctx.ui.custom<WorkspaceConnectionsStepResult>((tui, theme, _kb, done) =>
		new WorkspaceConnectionsStep(
			theme,
			tui,
			workspaceName,
			{
				...deps,
				notify: deps.notify ?? ((message, level) => ctx.ui.notify(message, level)),
			},
			done,
		),
	)
}

export { CONNECT_WAIT_MS, GIT_AUTH_URL }
