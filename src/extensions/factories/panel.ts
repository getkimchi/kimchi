import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	Input,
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
import { answerAttribution, visitLines } from "./results.js"

type Screen = { requestRender(): void; terminal: { rows: number } }

const actions = { approve: ["a", "Approve"], decline: ["d", "Decline"], restart: ["r", "Restart"] } as const
const waitingStatus = "FACTORY_RUN_STATUS_WAITING_FOR_PERSON"
const attention = [waitingStatus, "FACTORY_RUN_STATUS_ENDED_NEEDING_A_PERSON", "FACTORY_RUN_STATUS_FAILED"]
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

function offered(d: Detail) {
	return d.allowed_actions.filter(({ action }) => action === "restart" || d.pending_approval)
}

function evidence(d: Detail) {
	const lines: string[] = []
	const p = d.pending_approval
	if (p) {
		lines.push(`Approval stage  ${p.stage}`)
		if (p.merge_request_uri) lines.push(`Request  ${p.merge_request_uri}`)
		if (p.head_sha) lines.push(`Commit ${p.head_sha}`)
		if (p.checks) {
			lines.push(`Checks  ${p.checks.complete ? "complete" : "incomplete"} · ${p.checks.items.length} recorded`)
			for (const c of p.checks.items) lines.push(`  ${c.name} · ${c.state}${c.uri ? `  ${c.uri}` : ""}`)
		} else lines.push("No checks were recorded for this approval.")
	}
	if (d.stop) {
		const s = d.stop
		lines.push(`Stopped at ${s.stage || "an unrecorded stage"}${s.attempt ? ` · attempt ${s.attempt}` : ""}`)
		lines.push(`Cause  ${s.reason}`)
		lines.push(s.explanation ? `Author’s words  “${s.explanation}”` : "No explanation was recorded.")
	}
	if (d.restart_of_run_id) lines.push(`Restart of  ${d.restart_of_run_id}`)
	if (d.successor_run_id) lines.push(`Successor run  ${d.successor_run_id}`)
	return lines
}

export class FactoriesPanel {
	private runs: Run[] = []
	private selected = 0
	private detail?: Detail
	private visit?: { index: number; lines: string[] }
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
		clearTimeout(this.timer)
		this.details.clear()
		const version = ++this.listVersion
		this.selectionVersion++
		const selectedID = this.runs[this.selected]?.id
		this.runs = []
		this.selected = -1
		this.visit = this.confirm = this.detail = undefined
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
		this.visit = undefined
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
			// The list supplies the full flow, including stages the run has never visited.
			this.detail =
				!d.stage_progress?.length && row.stage_progress?.length ? { ...d, stage_progress: row.stage_progress } : d
			if (this.confirm && !offered(d).some(({ action }) => action === this.confirm)) {
				this.confirm = undefined
				this.notice = "This action is no longer available for the current run."
			}
			this.runs[this.selected] = this.detail
			if (priority(row) !== priority(d)) {
				this.runs.sort((a, b) => priority(a) - priority(b))
				this.selected = this.runs.indexOf(this.detail)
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

	private async openVisit(d: Detail, index: number) {
		const attempt = d.attempts?.[index]
		if (!attempt) return
		const view = { index, lines: ["Reading visit results…"] }
		this.visit = view
		this.offset = 0
		this.tui.requestRender()
		try {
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
		if (this.visit && this.detail) {
			if (matchesKey(key, "escape") || matchesKey(key, "q")) {
				this.visit = undefined
				this.offset = 0
				this.tui.requestRender()
			} else if (matchesKey(key, "left") || matchesKey(key, "right")) {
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
				if (matchesKey(key, "v") && this.detail.attempts?.length) {
					const { stop, attempts } = this.detail
					const origin = attempts.findIndex((a) => a.stage === stop?.stage && a.attempt === stop.attempt)
					void this.openVisit(this.detail, origin >= 0 ? origin : attempts.length - 1)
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
			return lines
		}
		this.pageSize = Math.max(1, room - 1)
		this.lastOffset = Math.max(0, lines.length - this.pageSize)
		this.offset = Math.min(this.offset, this.lastOffset)
		return [
			...lines.slice(this.offset, this.offset + this.pageSize),
			this.theme.fg("dim", `PgUp/PgDn  ${this.offset + 1}–${this.offset + this.pageSize} of ${lines.length}`),
		]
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
		const height = Math.floor((this.tui.terminal.rows * overlayPercent) / 100)
		const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
		if (!this.runs.length && this.listProblem) return frame("Factories", wrap([this.listProblem]))
		const d = this.detail
		if (d && this.visit) {
			const { index, lines } = this.visit
			return frame("Visit results", [
				`${this.theme.bold(d.task)}  ·  ${index + 1} of ${d.attempts?.length}`,
				...this.page(wrap(lines), Math.max(2, height - 5)),
				"← →  Select visit     Esc  Back",
			])
		}
		if (d && this.confirm) {
			const action = this.confirm
			const title = wrap([
				this.theme.bold(`${actions[action][1]} ${d.task}?`),
				`Run  ${safePanelText(d.id).replaceAll("\n", " ")}`,
			])
			const position = `Stage  ${d.stage || "—"}     Status  ${statusCell(d)}`
			const next = d.allowed_actions.find((offer) => offer.action === action)?.next_stage
			const body = [position, ...evidence(d)]
			if (action === "restart") body.push("Start a new run from the beginning. This run stays in history.")
			if (next && !this.note && !this.noteEditor) body.push(`Next stage  ${next}`)
			if (this.note && !this.noteEditor) body.push(`Note  ${this.note}`)
			const shortcuts = (send: boolean) =>
				wrap([
					...(action === "approve" ? [] : ["e  Edit optional note"]),
					`${send ? "y  Send once" : "PgDn  Review"}     n / Esc  Cancel`,
				])
			const keys = this.noteEditor
				? [...this.noteEditor.render(inner), ...wrap(["Enter  Keep note     Esc  Discard edit"])]
				: shortcuts(true)
			const room = height - title.length - keys.length - 2
			this.confirmationVisible = false
			if (cols < 12 || room < 2) return frame("Factories", ["Resize to confirm.", "Esc  Cancel"])
			const visible = this.page(wrap(body), room)
			// A buffered y cannot confirm evidence or an edited note that has not been shown.
			this.confirmationVisible = !this.noteEditor && this.offset === this.lastOffset
			return frame("Factories", [
				...title,
				...visible,
				...(this.noteEditor || this.confirmationVisible ? keys : shortcuts(false)),
			])
		}
		const footer = [border("─".repeat(inner))]
		const info: string[] = []
		if (this.notice) info.push(this.notice)
		if (this.problem) info.push(fg("error", this.problem))
		if (this.listProblem) info.push(fg("error", this.listProblem))
		if (d) {
			info.push(this.theme.bold(d.task) + (d.title ? `  ${d.title}` : ""))
			const flow = [d.factory, d.flow].filter(Boolean).join(" / ")
			if (flow) info.push(fg("muted", flow))
			info.push(`Stage  ${d.stage || "—"}     Status  ${statusCell(d)}`, d.need, ...evidence(d))
			if (d.has_files) info.push("Original definition files available.")
			if (d.stage_progress?.length) {
				info.push("Flow progress", ...d.stage_progress.map((p) => `  ${p.stage}  ·  ${p.state}`))
			}
			if (d.history?.length) {
				info.push("History · newest first")
				for (const event of d.history) {
					info.push(
						[event.occur_time, event.stage, event.attempt && `attempt ${event.attempt}`, event.sentence]
							.filter(Boolean)
							.join("  ·  "),
					)
					if (event.answer) info.push(...answerAttribution(event.answer))
					if (event.stop?.explanation) info.push(`Author’s words  “${event.stop.explanation}”`)
				}
			}
		}
		if (this.loading) info.push(fg("muted", this.loading))
		footer.push(...this.page(wrap(info), Math.max(2, height - 11)))
		if (d && !this.submitting) {
			const hints = offered(d).map(({ action }) => `${fg("accent", `[${actions[action][0]}]`)} ${actions[action][1]}`)
			if (d.attempts?.length) hints.push(`${fg("accent", "[v]")} Visit results`)
			if (hints.length) footer.push(hints.join("     "))
		}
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
		this.visit = undefined
		clearTimeout(this.timer)
		this.selectionVersion++
		this.listVersion++
		this.details.clear()
	}
}
