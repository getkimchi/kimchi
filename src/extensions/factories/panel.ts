import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { safePanelText } from "../../components/input-panel.js"
import { createModalChrome } from "../../components/modal-chrome.js"
import type { Action, Detail, FactoryClient, Run } from "./client.js"

type Screen = { requestRender(): void; terminal: { rows: number } }

const actions = { approve: ["a", "Approve"], decline: ["d", "Decline"], restart: ["r", "Restart"] } as const
const waitingStatus = "FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL"
const attention = [waitingStatus, "FACTORY_RUN_STATUS_NEEDS_HUMAN", "FACTORY_RUN_STATUS_FAILED"]
// Wait for repeated arrow keys before reading the selected run.
const selectionDelayMs = 150
// Leave the harness visible around the centered overlay.
export const overlayPercent = 92

function priority(run: Run) {
	const index = attention.indexOf(run.status_enum)
	return index < 0 ? attention.length : index
}

function statusColor(name: string) {
	if (attention.includes(name)) return "error"
	if (name === "FACTORY_RUN_STATUS_RUNNING") return "warning"
	if (name === "FACTORY_RUN_STATUS_SUCCEEDED") return "success"
	return "dim"
}

function words(error: unknown) {
	return error instanceof Error ? safePanelText(error.message) : "The factory server could not be reached."
}

export class FactoriesPanel {
	private runs: Run[] = []
	private selected = 0
	private detail?: Detail
	private confirm?: Action
	private confirmationVisible = false
	private submitting = false
	private loading = "Reading factory runs…"
	private notice = ""
	private problem = ""
	private listProblem = ""
	private selectionVersion = 0
	private listVersion = 0
	private timer?: ReturnType<typeof setTimeout>
	private details = new Map<string, Promise<Detail>>()

	constructor(
		private tui: Screen,
		private theme: Theme,
		private client: FactoryClient,
		private done: () => void,
	) {}

	async refresh() {
		clearTimeout(this.timer)
		this.details.clear()
		const version = ++this.listVersion
		this.selectionVersion++
		const selectedID = this.runs[this.selected]?.id
		this.runs = []
		this.selected = -1
		this.confirm = this.detail = undefined
		this.problem = this.listProblem = ""
		this.loading = "Reading factory runs…"
		this.tui.requestRender()
		try {
			const seen = new Set<string>()
			let cursor = ""
			let reading: Promise<void> | undefined
			do {
				if (seen.has(cursor)) throw new Error("The API repeated a page cursor. Refresh the list.")
				seen.add(cursor)
				const page = await this.client.list(cursor)
				if (version !== this.listVersion) return
				const activeID = this.runs[this.selected]?.id
				const rows = new Map(this.runs.map((row) => [row.id, row]))
				for (const row of page.runs) if (!rows.has(row.id)) rows.set(row.id, row)
				this.runs = [...rows.values()].sort((a, b) => priority(a) - priority(b))
				cursor = page.next_cursor ?? ""
				this.selected = this.runs.findIndex((r) => r.id === (activeID ?? selectedID))
				if (!activeID && (this.selected >= 0 || !selectedID || !cursor)) {
					reading = this.select(Math.max(0, this.selected))
				}
				this.tui.requestRender()
			} while (cursor)
			await reading
		} catch (error) {
			if (version !== this.listVersion) return
			this.listProblem = words(error)
			if (!this.detail) this.loading = ""
			this.tui.requestRender()
		}
	}

	private select(index: number, wait = false, action?: Action) {
		clearTimeout(this.timer)
		const version = ++this.selectionVersion
		this.selected = index
		this.detail = undefined
		this.confirm = action
		this.confirmationVisible = false
		this.problem = ""
		const row = this.runs[index]
		this.loading = action ? "Checking the current run…" : row ? "Reading selected run…" : ""
		this.tui.requestRender()
		if (!row) return
		if (action) this.details.delete(row.id)
		if (wait && !this.details.has(row.id)) {
			this.timer = setTimeout(() => void this.read(row, version), selectionDelayMs)
			return
		}
		return this.read(row, version)
	}

	private async read(row: Run, version: number) {
		let request = this.details.get(row.id)
		try {
			if (!request) {
				request = this.client.get(row.id).then((d) => {
					if (d.id !== row.id) throw new Error("The selected run changed. Refresh the list.")
					return d
				})
				this.details.set(row.id, request)
			}
			const d = await request
			if (version !== this.selectionVersion) return
			this.detail = d
			if (this.confirm && (!d.actions.includes(this.confirm) || (this.confirm !== "restart" && !d.approval))) {
				this.confirm = undefined
				this.notice = "This action is no longer available for the current run."
			}
			this.runs[this.selected] = d
			if (priority(row) !== priority(d)) {
				this.runs.sort((a, b) => priority(a) - priority(b))
				this.selected = this.runs.indexOf(d)
			}
		} catch (error) {
			if (this.details.get(row.id) === request) this.details.delete(row.id)
			if (version !== this.selectionVersion) return
			this.confirm = undefined
			this.problem = words(error)
		}
		this.loading = ""
		this.tui.requestRender()
	}

	private async send(action: Action, d: Detail) {
		const version = this.selectionVersion
		this.confirm = undefined
		this.submitting = true
		this.notice = ""
		this.loading = action === "restart" ? "Requesting restart…" : "Sending answer…"
		this.tui.requestRender()
		let notice: string
		try {
			notice = (await this.client.answer(action, d)).message
		} catch (error) {
			notice = words(error)
		}
		if (version !== this.selectionVersion) return
		this.notice = notice
		this.submitting = false
		this.details.delete(d.id)
		await this.select(this.selected)
	}

	handleInput(key: string) {
		if (isKeyRelease(key)) return
		if (this.confirm) {
			if (this.detail && this.confirmationVisible && matchesKey(key, "y") && !isKeyRepeat(key))
				void this.send(this.confirm, this.detail)
			else if (matchesKey(key, "escape") || matchesKey(key, "n")) {
				this.confirm = undefined
				this.tui.requestRender()
			}
			return
		}
		if (matchesKey(key, "escape") || matchesKey(key, "q")) {
			this.dispose()
			this.done()
			return
		}
		if (this.submitting) return
		if (matchesKey(key, "ctrl+r")) {
			this.notice = ""
			void this.refresh()
		} else if (this.runs.length) {
			const direction =
				matchesKey(key, "up") || matchesKey(key, "k") ? -1 : matchesKey(key, "down") || matchesKey(key, "j") ? 1 : 0
			if (direction) {
				const next = Math.max(0, Math.min(this.runs.length - 1, this.selected + direction))
				if (next === this.selected) return
				this.notice = ""
				void this.select(next, true)
			} else if (this.detail && !isKeyRepeat(key)) {
				const action = this.detail.actions.find((a) => matchesKey(key, actions[a][0]))
				if (action) {
					this.notice = ""
					void this.select(this.selected, false, action)
				}
			}
		}
	}

	render(width: number): string[] {
		const fg = (c: Parameters<Theme["fg"]>[0], s: string) => this.theme.fg(c, s)
		const cols = Math.max(1, width)
		const chrome = createModalChrome(this.theme, cols)
		const inner = chrome.contentWidth
		const cell = (s: string, w: number) => truncateToWidth(s, w, "…", true)
		const border = (s: string) => fg("borderMuted", s)
		const statusCell = (r: Run) => `${fg(statusColor(r.status_enum), "●")} ${r.status}`
		const frame = (title: string, lines: string[]) =>
			[
				chrome.topBorder(title),
				...lines.map((line) => chrome.measuredRow(truncateToWidth(line, inner))),
				chrome.bottomBorder,
			].map((line) => truncateToWidth(line, cols))
		const footer = [border("─".repeat(inner))]
		if (!this.runs.length && this.listProblem) return frame("Factories", wrapTextWithAnsi(this.listProblem, inner))
		const d = this.detail
		if (d && this.confirm) {
			const lines = [
				this.theme.bold(`${actions[this.confirm][1]} ${d.task}?`),
				`Run  ${safePanelText(d.id).replaceAll("\n", " ")}`,
				`Stage  ${d.stage || "—"}     Status  ${statusCell(d)}`,
				...(this.confirm === "restart"
					? ["Start a new run from the beginning. This run stays in history."]
					: [
							d.need,
							d.approval && `Attempt ${d.approval.attempt}`,
							d.approval?.pull_request,
							d.approval?.head && `Commit ${d.approval.head}`,
						].filter((s): s is string => !!s)),
				"",
				"y  Send once     n / Esc  Cancel",
			].flatMap((line) => wrapTextWithAnsi(line, inner))
			// A buffered y cannot confirm before the person can see the target and the keys.
			this.confirmationVisible =
				cols >= 12 && lines.length + 2 <= Math.floor((this.tui.terminal.rows * overlayPercent) / 100)
			return frame("Factories", this.confirmationVisible ? lines : ["Resize to confirm.", "Esc  Cancel"])
		}
		if (d) {
			footer.push(this.theme.bold(d.task) + (d.title ? `  ${d.title}` : ""))
			const attempt = d.approval ? `  ·  attempt ${d.approval.attempt}` : ""
			const flow = [d.factory, d.flow].filter(Boolean).join(" / ")
			if (flow) footer.push(fg("muted", flow))
			footer.push(...wrapTextWithAnsi(`Stage  ${d.stage || "—"}     Status  ${statusCell(d)}${attempt}`, inner))
			if (d.approval?.pull_request) footer.push(d.approval.pull_request)
			if (d.stop) footer.push(...wrapTextWithAnsi(d.stop, inner))
			footer.push(...wrapTextWithAnsi(d.need, inner))
			if (d.actions.length && !this.submitting) {
				footer.push("", d.actions.map((a) => `${fg("accent", `[${actions[a][0]}]`)} ${actions[a][1]}`).join("     "))
			}
		}
		if (this.loading) footer.push(fg("muted", this.loading))
		if (this.notice) footer.push(...wrapTextWithAnsi(this.notice, inner))
		if (this.problem) footer.push(...wrapTextWithAnsi(fg("error", this.problem), inner))
		if (this.listProblem) footer.push(...wrapTextWithAnsi(fg("error", this.listProblem), inner))
		footer.push(
			"",
			fg(
				"dim",
				this.confirm
					? "Esc  Cancel"
					: this.submitting
						? "Esc  Close"
						: "↑ ↓  Select     Ctrl+R  Refresh     Esc  Close",
			),
		)
		const waiting = this.runs.filter((r) => r.status_enum === waitingStatus)
		const approvals = waiting.length ? `  ·  ${waiting.length} ${waiting[0].status}` : ""
		const counts =
			!this.problem && (this.runs.length || !this.loading)
				? fg("muted", `${this.runs.length} ${this.runs.length === 1 ? "run" : "runs"}${approvals}`)
				: ""
		const content = [counts, ""]
		// The two borders and the column heading sit outside the window of runs.
		const room = Math.floor((this.tui.terminal.rows * overlayPercent) / 100) - content.length - footer.length - 3
		const visible = Math.max(1, this.runs.length > room ? room - 1 : room)
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), this.runs.length - visible))
		const rows = this.runs.slice(start, start + visible)
		const gap = "   "
		const marker = "› "
		const statusWidth = Math.min(
			Math.max("Status".length, ...rows.map((r) => visibleWidth(statusCell(r)))),
			Math.floor(inner / 2),
		)
		const available = inner - marker.length - statusWidth
		const columns = [
			{ title: "Issue", value: (r: Run, selected: boolean) => (selected ? this.theme.bold(r.task) : r.task) },
			...(available >= "Issue   Flow   Stage   ".length ? [{ title: "Flow", value: (r: Run) => r.flow || "—" }] : []),
			{ title: "Stage", value: (r: Run) => r.stage || "—" },
		]
		let remaining = available - gap.length * columns.length
		const widths = columns.map(({ title, value }, i) => {
			const widest = Math.max(title.length, ...rows.map((r) => visibleWidth(value(r, false))))
			const width = Math.max(1, Math.min(widest, Math.floor(remaining / (columns.length - i))))
			remaining -= width
			return width
		})
		const cells = (row?: Run, selected = false) =>
			[
				...columns.map(({ title, value }, i) => cell(row ? value(row, selected) : title, widths[i])),
				row ? statusCell(row) : "Status",
			].join(gap)
		content.push(fg("dim", `  ${cells()}`))
		for (const [i, row] of rows.entries()) {
			const selected = i + start === this.selected
			content.push((selected ? fg("accent", marker) : "  ") + cells(row, selected))
		}
		if (!this.runs.length && !this.loading && !this.problem) content.push("  No factory runs.")
		if (this.runs.length > visible)
			content.push(fg("dim", `  ${start + 1}–${start + rows.length} of ${this.runs.length}`))
		content.push(...footer)
		return frame("Factories", content)
	}

	invalidate() {}
	dispose() {
		clearTimeout(this.timer)
		this.selectionVersion++
		this.listVersion++
		this.details.clear()
	}
}
