/**
 * Clean bottom “Remote Workspaces” picker (prototype).
 *
 * Flat workspace list only — no sessions, no CPU/RAM clutter. Enter connects
 * to the workspace (caller offers SSH vs Remote Kimchi). Sessions live in `/resume`.
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	fuzzyFilter,
	Input,
	matchesKey,
	truncateToWidth,
	type TUI,
	visibleWidth,
} from "@earendil-works/pi-tui"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { readRemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"

export type RemoteWorkspacesPickerResult =
	| { action: "new-workspace" }
	| { action: "connect"; workspace: RemoteWorkspacePresentation }

type ListRow =
	| { kind: "new-workspace" }
	| { kind: "workspace"; workspaceName: string; templateName: string; status: string; isCurrent: boolean }

export interface RemoteWorkspacesPickerOptions {
	currentWorkspaceName?: string
}

export class RemoteWorkspacesPicker implements Component {
	private readonly search: Input
	private selected = 0
	private cachedRows: ListRow[] = []

	constructor(
		private readonly theme: Theme,
		private readonly tui: Pick<TUI, "requestRender">,
		private readonly done: (result: RemoteWorkspacesPickerResult | undefined) => void,
		private readonly options: RemoteWorkspacesPickerOptions = {},
	) {
		this.search = new Input({
			placeholder: "Search workspaces…",
			placeholderStyle: (text) => theme.fg("dim", text),
		})
		this.search.focused = true
		this.search.onSubmit = () => this.activate()
		this.search.onEscape = () => this.done(undefined)
	}

	invalidate(): void {
		this.search.invalidate()
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.done(undefined)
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
			this.activate()
			return
		}

		const before = this.search.getValue()
		this.search.handleInput(data)
		if (this.search.getValue() !== before) {
			this.selected = 0
			this.tui.requestRender()
		}
	}

	render(width: number): string[] {
		const w = Math.max(1, width)
		const paint = this.paint()
		const workspaces = existingWorkspaces()
		const emptyAccount = workspaces.length === 0
		const query = this.search.getValue().trim()
		const rows = this.rows()
		this.cachedRows = rows
		if (this.selected >= rows.length) this.selected = Math.max(0, rows.length - 1)

		const lines: string[] = [
			paint.bold(paint.text("Remote Workspaces")),
			paint.dim(
				emptyAccount
					? "You don’t have any Remote workspaces yet."
					: "Enter connects you to a workspace.",
			),
			...this.search.render(w).map((line) => truncateToWidth(line, w, "…")),
			"",
		]

		if (emptyAccount && !query) {
			lines.push(paint.dim("  Create your first workspace to get started."))
			lines.push("")
		} else if (rows.every((row) => row.kind === "new-workspace") && query) {
			lines.push(paint.dim("  No workspaces match."))
			lines.push("")
		}

		for (const [index, row] of rows.entries()) {
			lines.push(truncateToWidth(this.renderRow(row, index === this.selected, paint), w, "…"))
		}

		lines.push("")
		const enterHint = rows[this.selected]?.kind === "new-workspace" ? "New workspace" : "Connect"
		lines.push(
			paint.dim("Keyboard: ") +
				paint.accent("↑/↓") +
				paint.dim(" Navigate  ") +
				paint.accent("enter") +
				paint.dim(` ${enterHint}  `) +
				paint.accent("esc") +
				paint.dim(" Close"),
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
		}
	}

	private renderRow(row: ListRow, selected: boolean, paint: ReturnType<RemoteWorkspacesPicker["paint"]>): string {
		const { accent, dim, text, success } = paint
		const cursor = selected ? accent("> ") : "  "
		if (row.kind === "new-workspace") {
			const label = "+ New workspace…"
			return `${cursor}${selected ? accent(label) : text(label)}`
		}
		const dot = row.isCurrent ? success("●") : dim("●")
		const name = selected ? accent(row.workspaceName) : text(row.workspaceName)
		const tag = row.isCurrent ? `  ${success("current")}` : ""
		return `${cursor}${dot} ${name}${dim(` · ${row.templateName}`)}${tag}`
	}

	private rows(): ListRow[] {
		const workspaces = existingWorkspaces()
		const current =
			this.options.currentWorkspaceName ?? readRemoteWorkspacePresentation()?.workspaceName
		const query = this.search.getValue().trim()
		const matching = query
			? fuzzyFilter([...workspaces], query, (workspace) => `${workspace.workspaceName} ${workspace.templateName}`)
			: [...workspaces]

		const rows: ListRow[] = [{ kind: "new-workspace" }]
		for (const workspace of matching) {
			rows.push({
				kind: "workspace",
				workspaceName: workspace.workspaceName,
				templateName: workspace.templateName,
				status: workspace.status,
				isCurrent: workspace.workspaceName === current,
			})
		}
		return rows
	}

	private activate(): void {
		const row = this.cachedRows[this.selected] ?? this.rows()[this.selected]
		if (!row) return
		if (row.kind === "new-workspace") {
			this.done({ action: "new-workspace" })
			return
		}
		this.done({
			action: "connect",
			workspace: { workspaceName: row.workspaceName, templateName: row.templateName },
		})
	}
}

/** Open the Remote Workspaces picker at the bottom of the TUI. */
export function pickRemoteWorkspaces(
	ctx: ExtensionContext,
	options: RemoteWorkspacesPickerOptions = {},
): Promise<RemoteWorkspacesPickerResult | undefined> {
	return ctx.ui.custom<RemoteWorkspacesPickerResult | undefined>(
		(tui, theme, _kb, done) => new RemoteWorkspacesPicker(theme, tui, done, options),
	)
}

/** Visible width helper for tests. */
export function remoteWorkspacesPickerLineWidths(lines: string[]): number[] {
	return lines.map((line) => visibleWidth(line))
}
