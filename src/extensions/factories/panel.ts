import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	Input,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	type Terminal,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui"
import { safePanelText } from "../../components/input-panel.js"
import { createModalChrome } from "../../components/modal-chrome.js"
import type { Action, Detail, FactoryClient, Run } from "./client.js"
import { runList } from "./list.js"
import { overview, priority } from "./overview.js"
import { visitLines } from "./results.js"
import { actions, checkLines, confirmation, historyLines, offered } from "./views.js"

type Screen = Pick<TUI, "requestRender"> & { terminal: Pick<Terminal, "rows"> }

// Wait for repeated arrow keys before reading the selected run.
const selectionDelayMs = 150
// Leave the harness visible around the centered overlay.
export const overlayPercent = 92

function words(error: unknown) {
	return error instanceof Error ? safePanelText(error.message) : "The factory server could not be reached."
}

export class FactoriesPanel {
	private runs: Run[] = []
	private selected = 0
	private more = false
	private detail?: Detail
	private visit?: { index: number; lines: string[] }
	private section?: "history" | "checks"
	private confirm?: Action
	private confirmationVisible = false
	private note = ""
	private noteEditor?: Input
	private offset = 0
	private pageSize = 1
	private lastOffset = 0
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
		const version = ++this.listVersion
		this.listProblem = ""
		if (!this.runs.length) this.loading = "Reading factory runs…"
		this.tui.requestRender()
		try {
			const page = await this.client.list()
			if (version !== this.listVersion) return
			const id = this.runs[this.selected]?.id
			this.details.clear()
			this.more = Boolean(page.next_cursor)
			this.runs = page.runs.sort((a, b) => priority(a) - priority(b))
			await this.select(
				Math.max(
					0,
					this.runs.findIndex((r) => r.id === id),
				),
			)
		} catch (error) {
			if (version !== this.listVersion) return
			this.listProblem = words(error)
			if (!this.runs.length) this.loading = ""
			this.tui.requestRender()
		}
	}

	private select(index: number, wait = false, action?: Action) {
		clearTimeout(this.timer)
		const version = ++this.selectionVersion
		this.selected = index
		if (action || this.detail?.id !== this.runs[index]?.id) this.detail = undefined
		this.section = this.visit = undefined
		this.confirm = action
		this.confirmationVisible = false
		this.note = ""
		this.noteEditor = undefined
		this.offset = this.lastOffset = 0
		this.problem = ""
		const row = this.runs[index]
		this.loading = action ? "Checking the current run…" : row ? "Reading selected run…" : ""
		this.tui.requestRender()
		if (!row) return
		if (action) {
			this.listVersion++
			this.details.delete(row.id)
		}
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
			if (this.confirm && !offered(d).some(({ action }) => action === this.confirm)) {
				this.confirm = undefined
				this.notice = "This action is no longer available for the current run."
			}
			this.runs[this.selected] = this.detail
			// A successor can first appear in detail. Keep the row under the cursor when its status is unchanged.
			if (row.status_enum !== d.status_enum && priority(row) !== priority(d)) {
				this.runs.sort((a, b) => priority(a) - priority(b))
				this.selected = this.runs.indexOf(this.detail)
			}
		} catch (error) {
			if (this.details.get(row.id) === request) this.details.delete(row.id)
			if (version !== this.selectionVersion) return
			this.confirm = undefined
			this.detail = undefined
			this.problem = words(error)
		}
		this.loading = ""
		this.tui.requestRender()
	}

	private async openVisit(d: Detail, index: number) {
		const total = d.visit_count ?? d.attempts?.length ?? 0
		if (index < 0 || index >= total) return
		const view = { index, lines: ["Reading visit results…"] }
		this.visit = view
		this.offset = 0
		this.tui.requestRender()
		try {
			let attempt = d.attempts?.find((v, i) => (v.visit_index ?? i + 1) === index + 1)
			if (!attempt) {
				const page = await this.client.get(d.id, index)
				if (this.visit !== view) return
				if (page.id === d.id) attempt = page.attempts?.find((v) => v.visit_index === index + 1)
				if (!attempt) throw new Error("The visit list changed. Refresh the run.")
			}
			const result = await this.client.step(d.id, attempt)
			if (result.stage !== attempt.stage || result.attempt !== attempt.attempt)
				throw new Error("The factory returned a different visit.")
			view.lines = visitLines(result)
		} catch (error) {
			view.lines = [words(error)]
		}
		if (this.visit === view) this.tui.requestRender()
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
			notice = await this.client.answer(action, d, this.note)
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
		if (this.noteEditor) {
			this.noteEditor.handleInput(key)
			this.tui.requestRender()
			return
		}
		if (matchesKey(key, "pageDown") || matchesKey(key, "pageUp")) {
			const direction = matchesKey(key, "pageDown") ? 1 : -1
			this.offset = Math.max(0, Math.min(this.lastOffset, this.offset + direction * this.pageSize))
			this.confirmationVisible = false
			this.tui.requestRender()
			return
		}
		if ((this.visit || this.section) && this.detail) {
			if (matchesKey(key, "escape") || matchesKey(key, "q")) {
				this.section = this.visit = undefined
				this.offset = 0
				this.tui.requestRender()
			} else if (this.visit && (matchesKey(key, "left") || matchesKey(key, "right"))) {
				void this.openVisit(this.detail, this.visit.index + (matchesKey(key, "left") ? -1 : 1))
			}
			return
		}
		if (this.confirm) {
			if (this.detail && this.confirmationVisible && matchesKey(key, "y") && !isKeyRepeat(key))
				void this.send(this.confirm, this.detail)
			else if (this.detail && this.confirm !== "approve" && matchesKey(key, "e") && !isKeyRepeat(key)) {
				const input = new Input({ prompt: "Note  " })
				input.setValue(this.note)
				input.focused = true
				input.onSubmit = (value) => {
					this.note = safePanelText(value).replaceAll("\n", " ")
					this.noteEditor = undefined
					this.offset = 0
				}
				input.onEscape = () => {
					this.noteEditor = undefined
				}
				this.noteEditor = input
				this.confirmationVisible = false
				this.tui.requestRender()
			} else if (matchesKey(key, "escape") || matchesKey(key, "n")) {
				this.confirm = undefined
				this.offset = 0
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
				if (matchesKey(key, "h") && this.detail.history?.length) this.section = "history"
				if (matchesKey(key, "c") && this.detail.pending_approval?.checks?.items.length) this.section = "checks"
				if (this.section) {
					this.offset = this.lastOffset = 0
					this.tui.requestRender()
					return
				}
				if (matchesKey(key, "v") && this.detail.attempts?.length) {
					const { stop, attempts } = this.detail
					const origin = attempts.findIndex((a) => a.stage === stop?.stage && a.attempt === stop.attempt)
					const i = origin >= 0 ? origin : attempts.length - 1
					void this.openVisit(this.detail, (attempts[i].visit_index ?? i + 1) - 1)
					return
				}
				const offer = offered(this.detail).find(({ action }) => matchesKey(key, actions[action][0]))
				if (offer) {
					this.notice = ""
					void this.select(this.selected, false, offer.action)
				}
			}
		}
	}

	private page(lines: string[], room: number) {
		if (lines.length <= room) {
			this.offset = this.lastOffset = 0
			return { lines, atEnd: true }
		}
		this.pageSize = Math.max(1, room - 1)
		this.lastOffset = Math.max(0, lines.length - this.pageSize)
		this.offset = Math.min(this.offset, this.lastOffset)
		return {
			atEnd: this.offset === this.lastOffset,
			lines: [
				...lines.slice(this.offset, this.offset + this.pageSize),
				this.theme.fg("dim", `PgUp/PgDn  ${this.offset + 1}–${this.offset + this.pageSize} of ${lines.length}`),
			],
		}
	}

	render(width: number): string[] {
		const fg = (c: Parameters<Theme["fg"]>[0], s: string) => this.theme.fg(c, s)
		const cols = Math.max(1, width)
		const chrome = createModalChrome(this.theme, cols)
		const inner = chrome.contentWidth
		const frame = (title: string, lines: string[]) =>
			[
				chrome.topBorder(title),
				...lines.map((line) => chrome.measuredRow(truncateToWidth(line, inner))),
				chrome.bottomBorder,
			].map((line) => truncateToWidth(line, cols))
		const height = Math.floor((this.tui.terminal.rows * overlayPercent) / 100)
		const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
		if (!this.runs.length && this.listProblem) return frame("Factories", wrap([this.listProblem]))
		const d = this.detail
		if (d && this.visit) {
			const { index, lines } = this.visit
			return frame("Visit results", [
				`${this.theme.bold(d.task)}  ·  ${index + 1} of ${d.visit_count ?? d.attempts?.length}`,
				...this.page(wrap(lines), Math.max(2, height - 5)).lines,
				"← →  Select visit     Esc  Back",
			])
		}
		if (d && this.section) {
			const history = this.section === "history"
			const lines = history ? historyLines(d) : checkLines(this.theme, d, inner)
			return frame(history ? "Recent history" : "Checks", [
				this.theme.bold(d.task),
				...this.page(wrap(lines), Math.max(2, height - 5)).lines,
				"Esc  Back",
			])
		}
		if (d && this.confirm) {
			const view = confirmation(this.theme, d, this.confirm, this.note, this.noteEditor, inner, height, (lines, room) =>
				this.page(lines, room),
			)
			this.confirmationVisible = view.visible
			return frame("Factories", view.lines)
		}

		const info = d ? overview(this.theme, d, inner, this.runs) : []
		if (this.notice) info.push(...wrap([this.notice]))
		if (this.problem) info.push(...wrap([fg("error", this.problem)]))
		if (this.listProblem) info.push(...wrap([fg("error", this.listProblem)]))
		if (this.loading) info.push(fg("muted", this.loading))

		const list = runList(
			this.theme,
			inner,
			height,
			{
				runs: this.runs,
				selected: this.selected,
				detail: d,
				more: this.more,
				submitting: this.submitting,
			},
			info,
			(lines, room) => this.page(lines, room).lines,
		)
		return frame("Factories", list)
	}

	invalidate() {}
	dispose() {
		this.section = this.visit = undefined
		clearTimeout(this.timer)
		this.selectionVersion++
		this.listVersion++
		this.details.clear()
	}
}
