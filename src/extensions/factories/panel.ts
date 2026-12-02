import type { Theme } from "@earendil-works/pi-coding-agent"
import { Input, isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { safePanelText } from "../../components/input-panel.js"
import { createModalChrome } from "../../components/modal-chrome.js"
import type { Action, Detail, FactoryClient, Run } from "./client.js"
import { overview, priority, runTable, statusCell } from "./overview.js"
import { answerAttribution, shortId, shortTime, visitLines } from "./results.js"

type Screen = { requestRender(): void; terminal: { rows: number } }

const actions = { approve: ["a", "Approve"], decline: ["d", "Decline"], restart: ["r", "Restart"] } as const
const waitingStatus = "FACTORY_RUN_STATUS_WAITING_FOR_PERSON"
// Wait for repeated arrow keys before reading the selected run.
const selectionDelayMs = 150
// Leave the harness visible around the centered overlay.
export const overlayPercent = 92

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
		if (p.head_sha) lines.push(`Commit ${shortId(p.head_sha)}`)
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
	if (d.restart_of_run_id) lines.push(`Restart of  ${shortId(d.restart_of_run_id)}`)
	if (d.successor_run_id) lines.push(`Successor run  ${shortId(d.successor_run_id)}`)
	return lines
}

export class FactoriesPanel {
	private runs: Run[] = []
	private selected = 0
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
		clearTimeout(this.timer)
		this.details.clear()
		const version = ++this.listVersion
		this.selectionVersion++
		const selectedID = this.runs[this.selected]?.id
		this.runs = []
		this.selected = -1
		this.section = this.visit = this.confirm = this.detail = undefined
		this.problem = this.listProblem = ""
		this.loading = "Reading factory runs…"
		this.tui.requestRender()
		try {
			const seen = new Set<string>()
			let cursor = ""
			let reading: Promise<void> | undefined
			let initialSelection = this.selectionVersion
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
				const followFirst = !selectedID && initialSelection === this.selectionVersion
				const target = followFirst ? this.runs[0]?.id : (activeID ?? selectedID)
				this.selected = this.runs.findIndex((r) => r.id === target)
				if ((followFirst && target !== activeID) || (!activeID && (this.selected >= 0 || !cursor))) {
					reading = this.select(Math.max(0, this.selected))
					initialSelection = this.selectionVersion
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
		const border = (s: string) => fg("borderMuted", s)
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
		if (d && this.section) {
			const history = this.section === "history"
			const lines = history
				? (d.history ?? [])
						.slice(0, 5)
						.flatMap((e) => [
							[
								e.occur_time && shortTime(e.occur_time),
								e.stage,
								e.head_sha ? e.sentence.replaceAll(e.head_sha, shortId(e.head_sha)) : e.sentence,
							]
								.filter(Boolean)
								.join("  ·  "),
							...(e.answer ? answerAttribution(e.answer) : []),
							...(e.stop?.explanation ? [`Author  “${e.stop.explanation}”`] : []),
						])
				: (d.pending_approval?.checks?.items ?? []).flatMap((c) => [
						`${c.name} · ${c.state}`,
						...(c.uri ? [fg("muted", c.uri)] : []),
					])
			return frame(history ? "Recent history" : "Checks", [
				this.theme.bold(d.task),
				...this.page(wrap(lines), Math.max(2, height - 5)),
				"Esc  Back",
			])
		}
		if (d && this.confirm) {
			const action = this.confirm
			const title = wrap([
				this.theme.bold(`${actions[action][1]} ${d.task}?`),
				`Run  ${shortId(safePanelText(d.id).replaceAll("\n", " "))}`,
			])
			const position = `Stage  ${d.stage || "—"}     Status  ${statusCell(this.theme, d)}`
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
		const info = d ? overview(this.theme, d, inner) : []
		if (this.notice) info.push(...wrap([this.notice]))
		if (this.problem) info.push(...wrap([fg("error", this.problem)]))
		if (this.listProblem) info.push(...wrap([fg("error", this.listProblem)]))
		if (this.loading) info.push(fg("muted", this.loading))

		const hints: string[] = []
		const hint = (key: string, label: string) => `${fg("accent", `[${key}]`)} ${label}`
		if (d && !this.submitting) {
			for (const { action } of offered(d)) {
				const [key, label] = actions[action]
				hints.push(hint(key, label))
			}
			if (d.attempts?.length) hints.push(hint("v", "Visits"))
			if (d.history?.length) hints.push(hint("h", "History"))
			if (d.pending_approval?.checks?.items.length) hints.push(hint("c", "Checks"))
		}
		const keys = hints.length ? wrap([hints.join("   ")]) : []
		const waiting = this.runs.filter((r) => r.status_enum === waitingStatus)
		const counts =
			`${this.runs.length} ${this.runs.length === 1 ? "run" : "runs"}` +
			(waiting.length ? `   ·   ${waiting.length} ${waiting[0].status}` : "")
		const content = [fg("muted", counts), ""]
		// Reserve the run list first. Exceptionally long notices can page within the remaining space.
		const room = Math.max(1, height - 9 - keys.length)
		const detailRoom = Math.max(2, room - Math.min(6, this.runs.length) - 1)
		const details = this.page(info, detailRoom)
		const rowsRoom = Math.max(1, room - details.length)
		const visible = Math.max(1, rowsRoom - (this.runs.length > rowsRoom ? 1 : 0))
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), this.runs.length - visible))
		const rows = this.runs.slice(start, start + visible)
		content.push(...runTable(this.theme, rows, this.selected - start, inner))
		if (!this.runs.length && !this.loading && !this.problem) content.push("  No factory runs.")
		if (this.runs.length > visible)
			content.push(fg("dim", `  ${start + 1}–${start + rows.length} of ${this.runs.length}`))
		content.push(
			"",
			border("─".repeat(inner)),
			...details,
			...keys,
			"",
			fg("dim", this.submitting ? "Esc  Close" : "↑ ↓  Select     Ctrl+R  Refresh     Esc  Close"),
		)
		return frame("Factories", content)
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
