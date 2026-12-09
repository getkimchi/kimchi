/**
 * Agy-style bottom Workspaces picker for `/workspaces`.
 *
 * List: searchable workspaces with Switch / Edit (sessions live in `/resume`).
 * Edit: workspace details + Connections (GitHub OAuth) — connect uses the same
 * provisioning link as first-workspace setup.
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
import {
	connectionsFor,
	type WorkspaceConnection,
} from "./remote-workspace-prototype-connections.js"
import type { RemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"
import { readRemoteWorkspacePresentation } from "./remote-workspace-prototype-context.js"

export type WorkspacesPickerResult =
	| { action: "new-workspace" }
	| { action: "switch"; workspace: RemoteWorkspacePresentation }
	| { action: "connect-github"; workspace: RemoteWorkspacePresentation }

type ListRow =
	| { kind: "new-workspace" }
	| { kind: "workspace"; workspaceName: string; templateName: string; status: string; isCurrent: boolean }
	| { kind: "switch"; workspaceName: string; templateName: string; isCurrent: boolean }
	| { kind: "edit"; workspaceName: string; templateName: string }

type EditRow =
	| { kind: "connection"; connection: WorkspaceConnection }
	| { kind: "connect-github" }

export interface WorkspacesPickerOptions {
	/** Workspace currently attached to this session (shown with a `current` tag). */
	currentWorkspaceName?: string
	/** When true, switching to another workspace asks y/n (starts a new conversation). */
	confirmSwitch?: boolean
	/** Open directly on the Edit screen for this workspace (e.g. after connecting GitHub). */
	initialEdit?: { workspaceName: string; templateName: string }
}

export class WorkspacesPicker implements Component {
	private readonly search: Input
	private selected = 0
	private confirmingWorkspace: string | undefined
	private cachedListRows: ListRow[] = []
	private cachedEditRows: EditRow[] = []
	private view: "list" | "edit" = "list"
	private editing: { workspaceName: string; templateName: string } | undefined

	constructor(
		private readonly theme: Theme,
		private readonly tui: Pick<TUI, "requestRender">,
		private readonly done: (result: WorkspacesPickerResult | undefined) => void,
		private readonly options: WorkspacesPickerOptions = {},
	) {
		this.search = new Input({
			placeholder: "Type to search workspaces...",
			placeholderStyle: (text) => theme.fg("dim", text),
		})
		this.search.focused = true
		this.search.onSubmit = () => this.activate()
		this.search.onEscape = () => this.done(undefined)
		if (options.initialEdit) {
			this.view = "edit"
			this.editing = options.initialEdit
			this.search.focused = false
		}
	}

	invalidate(): void {
		this.search.invalidate()
	}

	handleInput(data: string): void {
		if (this.view === "edit") {
			this.handleEditInput(data)
			return
		}

		if (this.confirmingWorkspace) {
			if (data === "y" || data === "Y") {
				const row = this.listRows().find(
					(entry) =>
						(entry.kind === "switch" || entry.kind === "workspace") &&
						entry.workspaceName === this.confirmingWorkspace,
				)
				if (row && (row.kind === "switch" || row.kind === "workspace")) {
					this.done({
						action: "switch",
						workspace: { workspaceName: row.workspaceName, templateName: row.templateName },
					})
				}
				return
			}
			if (data === "n" || data === "N" || matchesKey(data, "escape")) {
				this.confirmingWorkspace = undefined
				this.tui.requestRender()
				return
			}
			return
		}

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
			this.selected = Math.min(this.listRows().length - 1, this.selected + 1)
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
		return this.view === "edit" ? this.renderEdit(width) : this.renderList(width)
	}

	private handleEditInput(data: string): void {
		if (matchesKey(data, "escape")) {
			this.view = "list"
			this.editing = undefined
			this.selected = 0
			this.search.focused = true
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selected = Math.max(0, this.selected - 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selected = Math.min(this.editRows().length - 1, this.selected + 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "return")) {
			const row = this.editRows()[this.selected]
			if (row?.kind === "connect-github" && this.editing) {
				this.done({
					action: "connect-github",
					workspace: {
						workspaceName: this.editing.workspaceName,
						templateName: this.editing.templateName,
					},
				})
			}
		}
	}

	private renderList(width: number): string[] {
		const w = Math.max(1, width)
		const paint = this.paint()
		const rows = this.listRows()
		this.cachedListRows = rows
		if (this.selected >= rows.length) this.selected = Math.max(0, rows.length - 1)

		const lines: string[] = [
			paint.bold(paint.text("Workspaces")),
			...this.search.render(w).map((line) => truncateToWidth(line, w, "…")),
			"",
		]

		if (rows.length === 0) {
			lines.push(paint.dim("  No workspaces match."))
		} else {
			for (const [index, row] of rows.entries()) {
				const selected = index === this.selected
				lines.push(truncateToWidth(this.renderListRow(row, selected, paint), w, "…"))
				if (
					selected &&
					(row.kind === "switch" || row.kind === "workspace") &&
					this.confirmingWorkspace === row.workspaceName
				) {
					lines.push(
						truncateToWidth(
							`  ${this.theme.fg("warning", "[Switch? Starts a new conversation (y/n)]")}`,
							w,
							"…",
						),
					)
				}
			}
		}

		lines.push("")
		if (this.confirmingWorkspace) {
			lines.push(
				paint.dim("Keyboard: ") + paint.accent("y") + paint.dim(" Switch  ") + paint.accent("n") + paint.dim(" Cancel"),
			)
		} else {
			const enterHint = this.listEnterHint(rows[this.selected])
			lines.push(
				paint.dim("Keyboard: ") +
					paint.accent("↑/↓") +
					paint.dim(" Navigate  ") +
					paint.accent("enter") +
					paint.dim(` ${enterHint}  `) +
					paint.accent("esc") +
					paint.dim(" Close"),
			)
		}
		return lines
	}

	private renderEdit(width: number): string[] {
		const w = Math.max(1, width)
		const paint = this.paint()
		const editing = this.editing
		const rows = this.editRows()
		this.cachedEditRows = rows
		if (this.selected >= rows.length) this.selected = Math.max(0, rows.length - 1)

		const lines: string[] = [
			paint.bold(paint.text("Edit workspace")),
			editing
				? paint.dim(`${editing.workspaceName} · ${editing.templateName}`)
				: paint.dim("Unknown workspace"),
			"",
			paint.bold(paint.text("Connections")),
		]

		for (const [index, row] of rows.entries()) {
			lines.push(truncateToWidth(this.renderEditRow(row, index === this.selected, paint), w, "…"))
		}

		lines.push("")
		const enterHint = rows[this.selected]?.kind === "connect-github" ? "Connect" : "Select"
		lines.push(
			paint.dim("Keyboard: ") +
				paint.accent("↑/↓") +
				paint.dim(" Navigate  ") +
				(rows[this.selected]?.kind === "connect-github"
					? paint.accent("enter") + paint.dim(` ${enterHint}  `)
					: "") +
				paint.accent("esc") +
				paint.dim(" Back"),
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

	private listEnterHint(row: ListRow | undefined): string {
		if (!row) return "Select"
		switch (row.kind) {
			case "new-workspace":
				return "New workspace"
			case "edit":
				return "Edit"
			case "switch":
			case "workspace":
				return "Switch"
			default:
				return "Select"
		}
	}

	private renderListRow(
		row: ListRow,
		selected: boolean,
		paint: ReturnType<WorkspacesPicker["paint"]>,
	): string {
		const { accent, dim, text, success } = paint
		const cursor = selected ? accent("> ") : "  "

		if (row.kind === "new-workspace") {
			const label = "+ New workspace..."
			return `${cursor}${selected ? accent(label) : text(label)}`
		}
		if (row.kind === "workspace") {
			const dot = row.isCurrent ? success("●") : dim("●")
			const name = selected ? accent(row.workspaceName) : text(row.workspaceName)
			const tag = row.isCurrent ? `  ${success("current")}` : ""
			return `${cursor}${dot} ${name}${dim(` · ${row.templateName}`)}${tag}`
		}
		if (row.kind === "switch") {
			const label = row.isCurrent ? "Current workspace" : "Switch to workspace"
			return `  ${cursor}${selected ? accent(label) : dim(label)}`
		}
		const label = "Edit"
		return `  ${cursor}${selected ? accent(label) : dim(label)}`
	}

	private renderEditRow(
		row: EditRow,
		selected: boolean,
		paint: ReturnType<WorkspacesPicker["paint"]>,
	): string {
		const { accent, dim, text, success, warning } = paint
		const cursor = selected ? accent("> ") : "  "
		if (row.kind === "connect-github") {
			const label = "Connect GitHub..."
			return `${cursor}${selected ? accent(label) : text(label)}`
		}
		const connection = row.connection
		const dot = connection.connected ? success("●") : dim("○")
		const label = selected ? accent(connection.label) : text(connection.label)
		const status = connection.connected
			? success(`connected${connection.account ? ` · ${connection.account}` : ""}`)
			: warning("not connected")
		return `${cursor}${dot} ${label}  ${status}`
	}

	private listRows(): ListRow[] {
		const workspaces = existingWorkspaces()
		const current =
			this.options.currentWorkspaceName ?? readRemoteWorkspacePresentation()?.workspaceName
		const query = this.search.getValue().trim()

		const matchingWorkspaces = query
			? fuzzyFilter([...workspaces], query, (workspace) => `${workspace.workspaceName} ${workspace.templateName}`)
			: [...workspaces]

		const rows: ListRow[] = [{ kind: "new-workspace" }]
		for (const workspace of matchingWorkspaces) {
			const isCurrent = workspace.workspaceName === current
			rows.push({
				kind: "workspace",
				workspaceName: workspace.workspaceName,
				templateName: workspace.templateName,
				status: workspace.status,
				isCurrent,
			})
			rows.push({
				kind: "switch",
				workspaceName: workspace.workspaceName,
				templateName: workspace.templateName,
				isCurrent,
			})
			rows.push({
				kind: "edit",
				workspaceName: workspace.workspaceName,
				templateName: workspace.templateName,
			})
		}
		return rows
	}

	private editRows(): EditRow[] {
		if (!this.editing) return []
		const connections = connectionsFor(this.editing.workspaceName)
		const rows: EditRow[] = connections.map((connection) => ({ kind: "connection", connection }))
		const github = connections.find((connection) => connection.id === "github")
		if (github && !github.connected) rows.push({ kind: "connect-github" })
		return rows
	}

	private activate(): void {
		const row = this.cachedListRows[this.selected] ?? this.listRows()[this.selected]
		if (!row) return

		if (row.kind === "edit") {
			this.view = "edit"
			this.editing = { workspaceName: row.workspaceName, templateName: row.templateName }
			this.selected = 0
			this.search.focused = false
			this.tui.requestRender()
			return
		}

		if ((row.kind === "switch" || row.kind === "workspace") && this.options.confirmSwitch && !row.isCurrent) {
			this.confirmingWorkspace = row.workspaceName
			this.tui.requestRender()
			return
		}

		if (row.kind === "new-workspace") {
			this.done({ action: "new-workspace" })
			return
		}
		this.done({
			action: "switch",
			workspace: { workspaceName: row.workspaceName, templateName: row.templateName },
		})
	}
}

/** Open the Workspaces picker in place of the editor (bottom of the TUI). */
export function pickWorkspaces(
	ctx: ExtensionContext,
	options: WorkspacesPickerOptions = {},
): Promise<WorkspacesPickerResult | undefined> {
	return ctx.ui.custom<WorkspacesPickerResult | undefined>(
		(tui, theme, _kb, done) => new WorkspacesPicker(theme, tui, done, options),
	)
}

/** Visible width helper for tests. */
export function pickerLineWidths(lines: string[]): number[] {
	return lines.map((line) => visibleWidth(line))
}
