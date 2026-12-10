import type { Component } from "@earendil-works/pi-tui"
import { matchesKey } from "@earendil-works/pi-tui"
import { fg } from "../../../ansi.js"
import { formatRelativeTime } from "../../../components/relative-time.js"
import type { QuotaUsage } from "../../../sandbox/cloud/types.js"
import { truncateLinesToWidth } from "../../../truncate-lines.js"
import type { TeleportContext } from "../../teleport/types.js"
import { formatK8sBytes, formatMillicores } from "../../teleport/ui/format-bytes.js"
import { type QuotaInput, quotaLines, settleQuota } from "../../teleport/ui/quota-footer.js"
import type { CombinedStatus } from "../../teleport/ui/sessions-table.js"
import type { RemoteSessionNode, RemoteWorkspaceNode } from "../service.js"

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

export type RemoteWorkspaceResult =
	| { action: "open-terminal"; node: RemoteWorkspaceNode }
	| { action: "delete-workspace"; node: RemoteWorkspaceNode }
	| { action: "rename-workspace"; node: RemoteWorkspaceNode }
	| { action: "new-session"; node: RemoteWorkspaceNode }
	| { action: "open-session"; node: RemoteSessionNode }
	| { action: "delete-session"; node: RemoteSessionNode }
	| { action: "create-workspace" }

interface PickerTui {
	requestRender(force?: boolean): void
	terminal: { rows: number; cols?: number }
}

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

// Workspace words match the web console. Session rows have no console
// equivalent, so they keep kimchi's words, capitalized the same way.
const STATUS_LABEL: Record<CombinedStatus, string> = {
	active: "Active",
	starting: "Starting",
	disconnected: "Disconnected",
	idle: "Idle",
	hibernated: "Hibernated",
	archived: "Archived",
	completed: "Completed",
}

export const UNREACHABLE_HINT = "Could not reach this workspace."

function statusLabel(s: CombinedStatus): string {
	const text = STATUS_LABEL[s]
	switch (s) {
		case "active":
			return fg("36", text)
		case "disconnected":
			return fg("33", text)
		case "starting":
		case "idle":
		case "hibernated":
		case "archived":
		case "completed":
			return dim(text)
	}
}

const HEADERS = {
	name: "NAME / SESSION",
	status: "STATUS",
	sessions: "SESSIONS",
	lastActivity: "LAST ACTIVITY",
	cpu: "CPU",
	ram: "RAM",
	pvc: "PVC",
}

const MIN_COL_WIDTH = 8

type Entry =
	| { kind: "workspace"; node: RemoteWorkspaceNode }
	| { kind: "session"; node: RemoteSessionNode; isLast: boolean }

function entryStatus(entry: Entry): CombinedStatus {
	if (entry.kind === "session") return entry.node.status
	// A failed probe is not a workspace status: the row keeps the console's
	// status and the SESSIONS cell shows the failure.
	return entry.node.row.status
}

/** Session count on workspace rows; blank on session rows. */
function sessionsText(entry: Entry): string {
	return entry.kind === "workspace" ? String(entry.node.row.sessionCount) : ""
}

function sessionsCell(entry: Entry): string {
	const text = sessionsText(entry)
	return entry.kind === "workspace" && entry.node.unreachable ? fg("31", text) : text
}

function entryLastActivity(entry: Entry): Date | undefined {
	return entry.kind === "session" ? entry.node.lastActivityAt : entry.node.row.lastActivityAt
}

function entryNameText(entry: Entry): string {
	if (entry.kind === "workspace") return entry.node.row.displayName || entry.node.row.name || "-"
	const connector = entry.isLast ? "└─ " : "├─ "
	return `${connector}${entry.node.sessionName || "-"}`
}

export class RemoteWorkspacePanel implements Component {
	private selectedIndex = 0
	private readonly now = new Date()
	private readonly entries: Entry[]
	/** Details overlay for the selected entry, toggled with `i`. */
	private showDetails = false
	private quota: QuotaUsage | undefined
	private disposed = false

	constructor(
		readonly nodes: RemoteWorkspaceNode[],
		private readonly tui: PickerTui,
		private readonly done: (result: RemoteWorkspaceResult | undefined) => void,
		/** Org/user quota for the footer summary — a settled value or an
		 *  in-flight (pre-caught) fetch that fills the footer when it settles.
		 *  Undefined omits it. */
		quota?: QuotaInput,
	) {
		settleQuota(quota, {
			isDisposed: () => this.disposed,
			set: (q) => {
				this.quota = q
			},
			requestRender: () => this.tui.requestRender(),
		})
		const entries: Entry[] = []
		for (const node of nodes) {
			entries.push({ kind: "workspace", node })
			node.sessions.forEach((session, i) => {
				entries.push({ kind: "session", node: session, isLast: i === node.sessions.length - 1 })
			})
		}
		this.entries = entries
	}

	handleInput(data: string): void {
		if (matchesKey(data, "i")) {
			if (this.entries.length === 0) return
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
			this.selectedIndex = Math.min(this.entries.length - 1, this.selectedIndex + 1)
			this.tui.requestRender()
			return
		}
		if (matchesKey(data, "return")) {
			const entry = this.entries[this.selectedIndex]
			if (!entry) return
			if (entry.kind === "workspace") {
				this.done({ action: "open-terminal", node: entry.node })
			} else {
				if (entry.node.sessionName === "") return
				this.done({ action: "open-session", node: entry.node })
			}
			return
		}
		if (matchesKey(data, "d")) {
			const entry = this.entries[this.selectedIndex]
			if (!entry) return
			if (entry.kind === "workspace") {
				this.done({ action: "delete-workspace", node: entry.node })
			} else {
				if (entry.node.sessionName === "") return
				this.done({ action: "delete-session", node: entry.node })
			}
			return
		}
		if (matchesKey(data, "n")) {
			const node = this.workspaceOf(this.entries[this.selectedIndex])
			if (!node) return
			this.done({ action: "new-session", node })
			return
		}
		if (matchesKey(data, "c")) {
			this.done({ action: "create-workspace" })
			return
		}
		if (matchesKey(data, "r")) {
			const entry = this.entries[this.selectedIndex]
			if (entry?.kind !== "workspace") return
			this.done({ action: "rename-workspace", node: entry.node })
			return
		}
		if (matchesKey(data, "escape") || matchesKey(data, "q") || matchesKey(data, "x")) {
			this.done(undefined)
		}
	}

	/** The workspace an entry belongs to: itself, or a session's parent. */
	private workspaceOf(entry: Entry | undefined): RemoteWorkspaceNode | undefined {
		if (!entry) return undefined
		if (entry.kind === "workspace") return entry.node
		return this.nodes.find((n) => n.sessions.includes(entry.node))
	}

	private detailsFields(entry: Entry): [string, string][] {
		const rel = (d?: Date) => (d ? formatRelativeTime(d, this.now) : "-")
		const abs = (d?: Date) => (d ? formatAbsoluteTime(d) : "-")
		if (entry.kind === "workspace") {
			const { row } = entry.node
			return [
				["Type", "workspace"],
				["Name", row.name || "-"],
				["ID", row.id],
				["Host", row.host || "-"],
				["CPU", row.cpuMillicores !== undefined ? formatMillicores(row.cpuMillicores) : "-"],
				["RAM", row.ramBytes !== undefined ? formatK8sBytes(row.ramBytes) : "-"],
				["PVC", row.pvcSizeBytes !== undefined ? formatK8sBytes(row.pvcSizeBytes) : "-"],
				["Status", STATUS_LABEL[row.status]],
				["Sessions", entry.node.unreachable ? `${row.sessionCount}  ${UNREACHABLE_HINT}` : String(row.sessionCount)],
				["Created", abs(row.createdAt)],
				["Last activity", `${rel(row.lastActivityAt)} (${abs(row.lastActivityAt)})`],
			]
		}
		const parent = this.nodes.find((n) => n.sessions.includes(entry.node))
		return [
			["Type", "session"],
			["Session", entry.node.sessionName || "-"],
			["Workspace", entry.node.workspaceName || "-"],
			["Workspace ID", entry.node.workspaceId],
			["Workspace Host", parent?.row.host || "-"],
			["Status", STATUS_LABEL[entry.node.status]],
			["Client connected", entry.node.clientConnected ? "yes" : "no"],
			["Last activity", `${rel(entry.node.lastActivityAt)} (${abs(entry.node.lastActivityAt)})`],
		]
	}

	render(width: number): string[] {
		const { entries } = this
		const b = (s: string) => fg("2", s)
		const innerW = Math.max(1, width - 2)
		const contentW = innerW - 2

		const lastLabel = (entry: Entry) => {
			const d = entryLastActivity(entry)
			return d ? formatRelativeTime(d, this.now) : "-"
		}
		// Resource columns: values on workspace rows, blanks on session rows,
		// "-" on workspace rows whose server omitted the field.
		const cpuLabel = (entry: Entry): string => {
			if (entry.kind !== "workspace") return ""
			const v = entry.node.row.cpuMillicores
			return v !== undefined ? formatMillicores(v) : "-"
		}
		const ramLabel = (entry: Entry): string => {
			if (entry.kind !== "workspace") return ""
			const v = entry.node.row.ramBytes
			return v !== undefined ? formatK8sBytes(v) : "-"
		}
		const pvcLabel = (entry: Entry): string => {
			if (entry.kind !== "workspace") return ""
			const v = entry.node.row.pvcSizeBytes
			return v !== undefined ? formatK8sBytes(v) : "-"
		}

		const statusWidth = Math.max(HEADERS.status.length, ...entries.map((e) => STATUS_LABEL[entryStatus(e)].length))
		const sessionsWidth = Math.max(HEADERS.sessions.length, ...entries.map((e) => sessionsText(e).length))
		const lastWidth = Math.max(HEADERS.lastActivity.length, ...entries.map((e) => lastLabel(e).length))
		const cpuWidth = Math.max(HEADERS.cpu.length, ...entries.map((e) => cpuLabel(e).length))
		const ramWidth = Math.max(HEADERS.ram.length, ...entries.map((e) => ramLabel(e).length))
		const pvcWidth = Math.max(HEADERS.pvc.length, ...entries.map((e) => pvcLabel(e).length))

		// Name is the only flex column; it absorbs the tree-connector indent.
		const fixedNoFlex =
			2 /* prefix */ + 1 + statusWidth + 1 + sessionsWidth + 1 + lastWidth + 1 + cpuWidth + 1 + ramWidth + 1 + pvcWidth
		const nameW = Math.max(MIN_COL_WIDTH, contentW - fixedNoFlex)

		const headerCells = [
			// Truncate like the rows do, so narrow panels keep the fixed headers.
			pad(truncate(HEADERS.name, nameW), nameW),
			pad(HEADERS.status, statusWidth),
			pad(HEADERS.sessions, sessionsWidth),
			pad(HEADERS.lastActivity, lastWidth),
			pad(HEADERS.cpu, cpuWidth),
			pad(HEADERS.ram, ramWidth),
			HEADERS.pvc,
		]
		const headerLine = headerCells.join(" ")

		const ansiRow = (content: string, rawLen: number) =>
			`${b("│")} ${content}${" ".repeat(Math.max(0, contentW - rawLen))} ${b("│")}`
		const emptyRow = () => `${b("│")}${" ".repeat(innerW)}${b("│")}`

		const formatPlain = (entry: Entry): string => {
			const name = pad(truncate(entryNameText(entry), nameW), nameW)
			const status = pad(STATUS_LABEL[entryStatus(entry)], statusWidth)
			const sessions = pad(sessionsText(entry), sessionsWidth)
			const last = pad(lastLabel(entry), lastWidth)
			const cpu = pad(cpuLabel(entry), cpuWidth)
			const ram = pad(ramLabel(entry), ramWidth)
			return [name, status, sessions, last, cpu, ram, pvcLabel(entry)].join(" ")
		}

		const formatStyled = (entry: Entry): { styled: string; plainLen: number } => {
			const name = pad(truncate(entryNameText(entry), nameW), nameW)
			const statusPlain = STATUS_LABEL[entryStatus(entry)]
			const statusPadding = " ".repeat(Math.max(0, statusWidth - statusPlain.length))
			const statusCell = `${statusLabel(entryStatus(entry))}${statusPadding}`
			const sessionsPlain = sessionsText(entry)
			const sessionsPadding = " ".repeat(Math.max(0, sessionsWidth - sessionsPlain.length))
			const sessions = `${sessionsCell(entry)}${sessionsPadding}`
			const last = pad(lastLabel(entry), lastWidth)
			const cpu = pad(cpuLabel(entry), cpuWidth)
			const ram = pad(ramLabel(entry), ramWidth)
			const pvc = pvcLabel(entry)
			const styled = [name, statusCell, sessions, last, cpu, ram, pvc].join(" ")
			const plainCombined = [
				name,
				pad(statusPlain, statusWidth),
				pad(sessionsPlain, sessionsWidth),
				last,
				cpu,
				ram,
				pvc,
			].join(" ")
			return { styled, plainLen: plainCombined.length }
		}

		const lines: string[] = []

		const titleText = " Remote workspaces "
		const borderLen = Math.max(0, innerW - titleText.length)
		const leftB = Math.floor(borderLen / 2)
		const rightB = borderLen - leftB
		lines.push(`${b(`╭${"─".repeat(leftB)}`)}${dim(titleText)}${b(`${"─".repeat(rightB)}╮`)}`)

		if (this.showDetails) {
			const entry = entries[this.selectedIndex]
			const detailTitle = entry ? `  ${entry.kind}: ${entryNameText(entry).replace(/^[├└]─ /, "")}` : ""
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
			const text = "  (no workspaces)"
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
				if (i === this.selectedIndex) {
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
			: "↑/↓: navigate  enter: open  n: new session  c: create  d: delete  r: rename  i: details  esc: close"
		lines.push(ansiRow(dim(`  ${hint}`), hint.length + 2))
		lines.push(b(`╰${"─".repeat(innerW)}╯`))

		return truncateLinesToWidth(lines, width)
	}

	invalidate(): void {}
	dispose(): void {
		this.disposed = true
	}
}

export function createRemoteWorkspacePanel(
	nodes: RemoteWorkspaceNode[],
	tui: PickerTui,
	done: (result: RemoteWorkspaceResult | undefined) => void,
	quota?: QuotaInput,
): RemoteWorkspacePanel & { dispose(): void } {
	return new RemoteWorkspacePanel(nodes, tui, done, quota)
}

export function pickRemoteWorkspace(
	ctx: TeleportContext,
	nodes: RemoteWorkspaceNode[],
	quota?: QuotaInput,
): Promise<RemoteWorkspaceResult | undefined> {
	return ctx.ui.custom<RemoteWorkspaceResult | undefined>(
		(tui, _theme, _kb, done) => new RemoteWorkspacePanel(nodes, tui, done, quota),
		{ overlay: true, overlayOptions: { anchor: "center", width: "80%", maxHeight: "80%" } },
	)
}
