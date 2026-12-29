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
import type { Detail, FactoryCatalog, FactoryClient, Run, RuntimeConfig, Scope } from "./client.js"
import { NotAPersonError, otherScope } from "./client.js"
import { fullFlow } from "./flow.js"
import { runList } from "./list.js"
import { overview } from "./overview.js"
import { cleanLine, visitLines } from "./results.js"
import { filterRuns, searchPlaceholder, searchPrompt } from "./search.js"
import {
	type ActionOffer,
	catalogView,
	checkLines,
	checksKey,
	confirmation,
	coordinationLines,
	historyLines,
	offered,
	offerKey,
	offerLabel,
} from "./views.js"

type Screen = Pick<TUI, "requestRender"> & { terminal: Pick<Terminal, "rows"> }
type Tab = "runs" | "flow" | "catalog"

export type FactoriesPanelClient = Pick<FactoryClient, "list" | "count" | "get" | "step" | "answer"> &
	Partial<Pick<FactoryClient, "answerCoordination" | "listFactories" | "getRuntimeConfig">>

// Wait for repeated arrow keys before reading the selected run.
const selectionDelayMs = 150

function words(error: unknown) {
	return error instanceof Error ? safePanelText(error.message) : "The factory server could not be reached."
}

function sameOffer(a: ActionOffer, b: ActionOffer): boolean {
	if (a.kind !== b.kind || a.action !== b.action) return false
	if (a.kind === "coordination" && b.kind === "coordination") return a.request.id === b.request.id
	return true
}

export class FactoriesPanel {
	private runs: Run[] = []
	private visible: Run[] = []
	private selected = 0
	private tab: Tab = "runs"
	private focusStage = false
	private nextCursor = ""
	private pendingList?: { version: number; older: boolean }
	private detail?: Detail
	private visit?: { index: number; lines: string[] }
	private section?: "history" | "checks" | "board"
	private confirm?: ActionOffer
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
	private catalogVersion = 0
	private catalog?: FactoryCatalog
	private runtimeConfig?: RuntimeConfig
	private catalogSelected = 0
	private catalogLoading = false
	private catalogProblem = ""
	private disposed = false
	private timer?: ReturnType<typeof setTimeout>
	private details = new Map<string, Promise<Detail>>()
	private query = ""
	private search?: Input
	private scope: Scope = "mine"
	// A caller that is not a person has no own runs, so the scope stays on everyone.
	private personal = true
	private scopeCounts: Partial<Record<Scope, number>> = {}

	constructor(
		private tui: Screen,
		private theme: Theme,
		private client: FactoriesPanelClient,
		private done: () => void,
	) {}

	async refresh(older = false) {
		if (this.tab === "catalog" && !older) {
			void this.loadCatalog(true)
		}
		if (older && (!this.nextCursor || this.pendingList?.version === this.listVersion)) return
		const version = ++this.listVersion
		this.pendingList = { version, older }
		this.listProblem = ""
		if (!this.runs.length) this.loading = "Reading factory runs…"
		this.tui.requestRender()
		try {
			const page = await this.client.list(
				older ? { runs: this.runs, nextCursor: this.nextCursor } : undefined,
				this.scope,
			)
			if (version !== this.listVersion) return
			const id = this.visible[this.selected]?.id
			this.details.clear()
			this.nextCursor = page.nextCursor
			this.runs = page.runs
			this.visible = filterRuns(this.runs, this.query)
			if (page.total !== undefined) this.scopeCounts[this.scope] = page.total
			await this.select(
				Math.max(
					0,
					this.visible.findIndex((r) => r.id === id),
				),
			)
			// The other scope's count tells the person how much waits beyond their own work.
			// Each refresh reads it again; loading older runs reads it only while it is unknown.
			if (this.personal && (!older || this.scopeCounts[otherScope(this.scope)] === undefined)) {
				void this.readOtherCount(version)
			}
		} catch (error) {
			if (version !== this.listVersion) return
			// Only a refused first Mine list falls back, so a refused Everyone list cannot loop.
			// The client never reports an older page as not a person, so no Mine run is left behind.
			if (error instanceof NotAPersonError && this.scope === "mine") {
				this.leavePersonalScope()
				await this.refresh()
				return
			}
			this.listProblem = words(error)
			if (!this.runs.length) this.loading = ""
			this.tui.requestRender()
		} finally {
			if (version === this.listVersion) {
				this.pendingList = undefined
				this.tui.requestRender()
			}
		}
	}

	private async loadCatalog(force = false) {
		if (!force && (this.catalogLoading || this.catalog)) return
		const version = ++this.catalogVersion
		this.catalogLoading = true
		this.catalogProblem = ""
		this.tui.requestRender()
		try {
			const [catalogRes, configRes] = await Promise.allSettled([
				this.client.listFactories ? this.client.listFactories() : Promise.resolve({ available: false, factories: [] }),
				this.client.getRuntimeConfig ? this.client.getRuntimeConfig() : Promise.resolve(undefined),
			])
			if (version !== this.catalogVersion) return
			const errors: string[] = []
			if (catalogRes.status === "fulfilled") {
				this.catalog = catalogRes.value
				this.catalogSelected = Math.max(
					0,
					Math.min(this.catalogSelected, Math.max(0, catalogRes.value.factories.length - 1)),
				)
			} else {
				errors.push(words(catalogRes.reason))
			}
			if (configRes.status === "fulfilled") {
				this.runtimeConfig = configRes.value
			} else {
				this.runtimeConfig = undefined
				errors.push(words(configRes.reason))
			}
			this.catalogProblem = errors.join(" · ")
		} finally {
			if (version === this.catalogVersion) {
				this.catalogLoading = false
				this.tui.requestRender()
			}
		}
	}

	private select(index: number, wait = false, offer?: ActionOffer) {
		clearTimeout(this.timer)
		const version = ++this.selectionVersion
		this.selected = index
		this.focusStage = this.tab === "flow"
		if (offer || this.detail?.id !== this.visible[index]?.id) this.detail = undefined
		this.section = this.visit = undefined
		this.confirm = offer
		this.confirmationVisible = false
		this.note = ""
		this.noteEditor = undefined
		this.offset = this.lastOffset = 0
		this.problem = ""
		const row = this.visible[index]
		this.loading = offer ? "Checking the current run…" : row ? "Reading selected run…" : ""
		this.tui.requestRender()
		if (!row) return
		if (offer) {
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
			if (this.confirm) {
				const asked = this.confirm
				const freshOffer = offered(d).find((candidate) => sameOffer(candidate, asked))
				// A stage picked while the run was being checked stays picked if it is still offered.
				const picked = asked.kind === "run" ? asked.next_stage : undefined
				if (freshOffer?.kind === "run" && picked && freshOffer.stages?.includes(picked))
					this.confirm = { ...freshOffer, next_stage: picked }
				else if (freshOffer) this.confirm = freshOffer
				else {
					this.confirm = undefined
					this.notice = "This action is no longer available for the current run."
				}
			}
			// The list row shows the run that was read, in the list and in the filtered view.
			// The slot is replaced, not mutated, so the run the server sent stays intact.
			const listed = this.runs.findIndex((run) => run.id === row.id)
			if (listed >= 0) this.runs[listed] = this.detail
			const shown = this.visible.findIndex((run) => run.id === row.id)
			if (shown >= 0) this.visible[shown] = this.detail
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

	private async send(offer: ActionOffer, d: Detail) {
		const version = this.selectionVersion
		this.confirm = undefined
		this.submitting = true
		this.notice = ""
		this.loading =
			offer.kind === "run" && (offer.action === "restart" || offer.action === "continue")
				? "Requesting restart…"
				: "Sending answer…"
		this.tui.requestRender()
		let notice = ""
		try {
			if (offer.kind === "coordination") {
				if (!this.client.answerCoordination) {
					throw new Error("Repository coordination answers are not supported by this client.")
				}
				notice = await this.client.answerCoordination(
					offer.request.requesting_run_id || d.id,
					offer.request.id ?? "",
					offer.action,
					this.note,
				)
			} else {
				notice =
					offer.action === "continue"
						? await this.client.answer(offer.action, d, this.note, offer.next_stage)
						: await this.client.answer(offer.action, d, this.note)
			}
		} catch (error) {
			notice = words(error)
		} finally {
			this.submitting = false
		}
		this.details.clear()
		if (this.disposed) return
		if (version !== this.selectionVersion) {
			void this.refresh()
			return
		}
		this.notice = notice
		await this.select(this.selected)
	}

	private setTab(next: Tab) {
		this.tab = next
		this.focusStage = next === "flow"
		this.offset = this.lastOffset = 0
		if (next === "catalog") void this.loadCatalog()
		this.tui.requestRender()
	}

	handleInput(key: string) {
		if (isKeyRelease(key)) return
		if (this.noteEditor) {
			this.noteEditor.handleInput(key)
			this.tui.requestRender()
			return
		}
		// While the search is open, the arrows still move through the list and the paging keys scroll the details.
		const navigation = ["up", "down", "pageUp", "pageDown"] as const
		if (this.search && !navigation.some((name) => matchesKey(key, name))) {
			this.handleSearch(key)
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
			const allowNote = this.confirm.kind === "coordination" || this.confirm.action !== "approve"
			const offer = this.confirm
			const stages = offer.kind === "run" ? (offer.stages ?? []) : []
			const step =
				matchesKey(key, "up") || matchesKey(key, "k") ? -1 : matchesKey(key, "down") || matchesKey(key, "j") ? 1 : 0
			if (offer.kind === "run" && step && stages.length > 1) {
				const to = Math.max(0, Math.min(stages.length - 1, stages.indexOf(offer.next_stage ?? "") + step))
				this.confirm = { ...offer, next_stage: stages[to] }
				this.confirmationVisible = false
				this.tui.requestRender()
			} else if (this.detail && this.confirmationVisible && matchesKey(key, "y") && !isKeyRepeat(key))
				void this.send(this.confirm, this.detail)
			else if (this.detail && allowNote && matchesKey(key, "e") && !isKeyRepeat(key)) {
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
		// Search and scope belong to the run list. While an answer is sent, the list stays as it is,
		// so the server's reply lands on the run it was about.
		if (matchesKey(key, "/") && !this.submitting && this.tab === "runs" && !isKeyRepeat(key)) {
			this.openSearch()
			return
		}
		if (matchesKey(key, "s") && this.personal && !this.submitting && this.tab === "runs" && !isKeyRepeat(key)) {
			void this.toggleScope()
			return
		}
		const back = matchesKey(key, "escape") || matchesKey(key, "q")
		// An applied query is cleared before Esc closes the panel, so the panel never closes on a hidden filter.
		if (back && !this.submitting && this.tab === "runs" && this.query.trim()) {
			this.applyQuery("")
			return
		}
		if (!this.submitting && !isKeyRepeat(key)) {
			if (matchesKey(key, "tab")) {
				const order: Tab[] = ["runs", "flow", "catalog"]
				this.setTab(order[(order.indexOf(this.tab) + 1) % order.length])
				return
			}
			if (matchesKey(key, "f")) {
				this.setTab(this.tab === "flow" ? "runs" : "flow")
				return
			}
			if (matchesKey(key, "right")) {
				if (this.tab === "runs") {
					this.setTab("flow")
					return
				}
				if (this.tab === "flow") {
					this.setTab("catalog")
					return
				}
			}
			if (matchesKey(key, "left")) {
				if (this.tab === "catalog") {
					this.setTab("flow")
					return
				}
				if (this.tab === "flow") {
					this.setTab("runs")
					return
				}
			}
			if (this.tab === "runs" && this.visible.length > 0 && matchesKey(key, "enter")) {
				this.setTab("flow")
				return
			}
			if (this.tab !== "runs" && back) {
				this.setTab("runs")
				return
			}
		}
		if (back) {
			this.dispose()
			this.done()
			return
		}
		if (this.submitting) return
		if (matchesKey(key, "ctrl+r")) {
			this.notice = ""
			void this.refresh()
		} else if (this.tab === "catalog") {
			const count = this.catalog?.factories.length ?? 0
			if (!count) return
			const direction =
				matchesKey(key, "up") || matchesKey(key, "k") ? -1 : matchesKey(key, "down") || matchesKey(key, "j") ? 1 : 0
			if (direction) {
				const next = Math.max(0, Math.min(count - 1, this.catalogSelected + direction))
				if (next !== this.catalogSelected) {
					this.catalogSelected = next
					this.offset = 0
					this.tui.requestRender()
				}
			}
		} else if (matchesKey(key, "m") && !isKeyRepeat(key)) {
			void this.refresh(true)
		} else if (this.visible.length) {
			const direction =
				matchesKey(key, "up") || matchesKey(key, "k") ? -1 : matchesKey(key, "down") || matchesKey(key, "j") ? 1 : 0
			if (direction) {
				const next = Math.max(0, Math.min(this.visible.length - 1, this.selected + direction))
				if (next === this.selected) return
				this.notice = ""
				if (this.tab === "flow") this.details.delete(this.visible[next].id)
				void this.select(next, true)
			} else if (this.tab === "runs" && this.detail && !isKeyRepeat(key)) {
				if (matchesKey(key, "h") && this.detail.history?.length) this.section = "history"
				if (matchesKey(key, "b") && this.detail.coordination_events?.length) this.section = "board"
				if (matchesKey(key, checksKey(this.detail)) && this.detail.pending_approval?.checks?.items.length)
					this.section = "checks"
				if (this.section) {
					this.offset = this.lastOffset = 0
					this.tui.requestRender()
					return
				}
				if (matchesKey(key, "v") && this.detail.attempts?.length) {
					const { stop, attempts } = this.detail
					const origin = attempts.findIndex((a) => a.stage === stop?.stage && a.attempt === stop.attempt)
					const i = origin >= 0 ? origin : attempts.length - 1
					void this.openVisit(this.detail, i)
					return
				}
				const offer = offered(this.detail).find((candidate) => matchesKey(key, offerKey(candidate)))
				if (offer) {
					this.notice = ""
					void this.select(this.selected, false, offer)
				}
			}
		}
	}

	/** Read the count of the scope that is not shown. */
	private async readOtherCount(version: number) {
		const scope = otherScope(this.scope)
		try {
			const total = await this.client.count(scope)
			if (version !== this.listVersion) return
			if (total !== undefined) this.scopeCounts[scope] = total
			this.tui.requestRender()
		} catch (error) {
			// The count is a hint; a failure leaves it unknown rather than failing the list.
			if (error instanceof NotAPersonError && version === this.listVersion) this.leavePersonalScope()
		}
	}

	/** Only a person has own runs. Everyone else sees the whole organization, with no scope to switch. */
	private leavePersonalScope() {
		this.personal = false
		this.scope = "everyone"
		this.listProblem = ""
		this.tui.requestRender()
	}

	/** Switch between the caller's own runs and everyone's, and read the new scope. */
	private async toggleScope() {
		// A detail read started in the old scope must not land in the new one.
		clearTimeout(this.timer)
		this.selectionVersion++
		this.details.clear()
		this.scope = otherScope(this.scope)
		this.runs = []
		this.visible = []
		this.selected = 0
		this.detail = undefined
		this.nextCursor = ""
		this.notice = ""
		this.listProblem = ""
		this.loading = "Reading factory runs…"
		this.tui.requestRender()
		await this.refresh()
	}

	/** Open the search field. The current query stays so it can be refined. */
	private openSearch() {
		const input = new Input({ prompt: searchPrompt, placeholder: searchPlaceholder })
		input.focused = true
		// Feeding the text in puts the cursor behind it, so the next keystroke extends the query.
		input.handleInput(cleanLine(this.query))
		this.search = input
		this.tui.requestRender()
	}

	/** Feed a keystroke to the search field and apply the resulting query. */
	private handleSearch(key: string) {
		const input = this.search
		if (!input) return
		if (matchesKey(key, "escape")) {
			// Esc gives up the search: the query is cleared and the field closes.
			this.closeSearch()
			this.applyQuery("")
			return
		}
		if (matchesKey(key, "enter")) {
			this.closeSearch()
			return
		}
		input.handleInput(key)
		// A pasted query must not carry terminal commands into the field or the status line.
		const value = input.getValue()
		const clean = cleanLine(value)
		if (clean !== value) input.setValue(clean)
		this.applyQuery(clean)
	}

	/** Apply a query, keeping the selection on the same run when it still matches. */
	private applyQuery(query: string) {
		const selected = this.visible[this.selected]?.id
		this.query = query
		this.visible = filterRuns(this.runs, query)
		const index = this.visible.findIndex((run) => run.id === selected)
		const next = index >= 0 ? index : 0
		const changed = this.visible[next]?.id !== selected
		this.selected = next
		this.offset = this.lastOffset = 0
		// The detail follows the selection, so a run the search drops is read out of the overview.
		if (changed) void this.select(next, true)
		else this.tui.requestRender()
	}

	/** Leave the search field and keep the query in the panel. */
	private closeSearch() {
		this.search = undefined
		this.tui.requestRender()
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
		const inner = Math.max(1, cols - 4)
		const tab = (name: string, active: boolean) =>
			active ? this.theme.bg("selectedBg", this.theme.bold(fg("accent", ` ${name} `))) : fg("muted", ` ${name} `)
		const menu = (lines: string[], section?: string) => {
			const views = section
				? fg("muted", `›  ${section}`)
				: `${tab("Runs", this.tab === "runs")}  ${tab("Full flow", this.tab === "flow")}  ${tab("Catalog", this.tab === "catalog")}`
			return [`${this.theme.bold("Factories")}    ${views}`, fg("border", "─".repeat(inner)), ...lines].map((s) =>
				truncateToWidth(`  ${truncateToWidth(s, inner)}`, cols),
			)
		}
		// Reserve part of the terminal for the transcript and session footer.
		const height = Math.max(1, this.tui.terminal.rows - Math.max(4, Math.ceil(this.tui.terminal.rows / 4)))
		const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
		if (this.tab === "catalog") {
			return menu(
				catalogView(
					this.theme,
					inner,
					height,
					{
						catalog: this.catalog,
						config: this.runtimeConfig,
						selected: this.catalogSelected,
						loading: this.catalogLoading ? "Reading factories catalog…" : "",
						problem: this.catalogProblem,
					},
					(lines, room) => this.page(lines, room).lines,
				),
			)
		}
		const d = this.detail
		const loading =
			this.loading ||
			(this.pendingList?.version === this.listVersion && this.pendingList.older ? "Reading older runs…" : "")
		if (this.tab === "flow") {
			const messages = [this.problem, this.listProblem].filter(Boolean).map((s) => fg("error", s))
			if (loading) messages.push(fg("muted", loading))
			if (this.nextCursor) messages.push(fg("muted", "More runs available. Press m to load older runs."))
			return menu(
				fullFlow(this.theme, inner, height, this.visible, this.selected, d, messages, (lines, room, current) => {
					if (d && !this.loading && this.focusStage) {
						this.offset = current >= room - 1 ? current - Math.floor((room - 1) / 2) : 0
						this.focusStage = false
					}
					return this.page(lines, room).lines
				}),
			)
		}
		if (!this.runs.length && this.listProblem) return menu(wrap([this.listProblem]))
		if (d && this.visit) {
			const { index, lines } = this.visit
			return menu(
				[
					`${this.theme.bold(d.task)}  ·  ${index + 1} of ${d.attempts?.length}`,
					"",
					...this.page(wrap(lines), Math.max(2, height - 7)).lines,
					"",
					fg("dim", "← →  Select visit     Esc  Back"),
				],
				"Visit results",
			)
		}
		if (d && this.section) {
			const sectionTitles = { history: "Recent history", checks: "Checks", board: "Coordination board" } as const
			const lines =
				this.section === "history"
					? historyLines(d)
					: this.section === "board"
						? coordinationLines(d)
						: checkLines(this.theme, d, inner)
			return menu(
				[
					this.theme.bold(d.task),
					"",
					...this.page(wrap(lines), Math.max(2, height - 7)).lines,
					"",
					fg("dim", "Esc  Back"),
				],
				sectionTitles[this.section],
			)
		}
		if (d && this.confirm) {
			const view = confirmation(
				this.theme,
				d,
				this.confirm,
				this.note,
				this.noteEditor,
				inner,
				height,
				(lines, room) => this.page(lines, room),
				this.runs,
			)
			this.confirmationVisible = view.visible
			return menu(view.lines, offerLabel(this.confirm))
		}

		const info = d ? overview(this.theme, d, inner, this.runs) : []
		if (this.notice) info.push(...wrap([this.notice]))
		if (this.problem) info.push(...wrap([fg("error", this.problem)]))
		if (this.listProblem) info.push(...wrap([fg("error", this.listProblem)]))
		if (loading) info.push(fg("muted", loading))

		const list = runList(
			this.theme,
			inner,
			height,
			{
				runs: this.visible,
				selected: this.selected,
				detail: d,
				more: Boolean(this.nextCursor),
				submitting: this.submitting,
				total: this.runs.length,
				query: this.query,
				field: this.search,
				scope: this.personal ? { shown: this.scope, otherCount: this.scopeCounts[otherScope(this.scope)] } : undefined,
			},
			info,
			(lines, room) => this.page(lines, room).lines,
		)
		return menu(list)
	}

	invalidate() {}
	dispose() {
		this.disposed = true
		this.tab = "runs"
		this.section = this.visit = undefined
		this.search = undefined
		clearTimeout(this.timer)
		this.selectionVersion++
		this.listVersion++
		this.catalogVersion++
		this.details.clear()
	}
}
