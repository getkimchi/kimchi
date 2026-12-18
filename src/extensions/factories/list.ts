import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { type Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../../components/relative-time.js"
import { apiKeyNotice, type Detail, type Run, type Scope } from "./client.js"
import { group, statusCell } from "./overview.js"
import { statusLabel } from "./results.js"
import { actions, offered } from "./views.js"

export function runTable(theme: Theme, rows: Run[], selected: number, inner: number) {
	const gap = inner >= 90 ? "   " : "  "
	const now = new Date()
	const header = ["Issue", "Flow", "Stage", "Status", "Updated"]
	const values = rows.map((r) => {
		const changed = new Date(r.update_time ?? "")
		return [r.task, r.flow || "—", r.stage || "—", statusCell(theme, r), formatRelativeTime(changed, now)]
	})
	const widths = header.map((label, i) => Math.max(label.length, ...values.map((v) => visibleWidth(v[i]))))
	// Keep status and time legible while long issue, flow and stage names share the remaining space.
	widths[3] = Math.min(widths[3], Math.max(6, Math.floor(inner / 2)))
	const free = Math.max(3, inner - 2 - gap.length * 4 - widths[3] - widths[4])
	const flexible = widths.slice(0, 3).map((w) => Math.min(w, free))
	let used = flexible.reduce((a, b) => a + b, 0)
	while (used > free) {
		const i = flexible.indexOf(Math.max(...flexible))
		flexible[i]--
		used--
	}
	const extra = free - used
	for (let i = 0; i < 3; i++) widths[i] = flexible[i] + Math.floor(extra / 3) + (i < extra % 3 ? 1 : 0)
	const cells = (row: string[]) => row.map((v, i) => truncateToWidth(v, widths[i], "…", i < 4)).join(gap)
	return [
		theme.fg("muted", `  ${cells(header)}`),
		...values.map((row, i) => {
			if (i !== selected) return `  ${cells(row)}`
			row[0] = theme.bold(row[0])
			return theme.fg("accent", "› ") + cells(row)
		}),
	]
}

export function runList(
	theme: Theme,
	inner: number,
	height: number,
	state: StatusState & { selected: number; detail: Detail | undefined; submitting: boolean },
	info: string[],
	page: (lines: string[], room: number) => string[],
) {
	const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
	const fg = (color: ThemeColor, s: string) => theme.fg(color, s)
	const { runs, selected, submitting, detail: d, field } = state
	const query = state.query.trim()
	const hints: string[] = []
	const hint = (key: string, label: string) => `${fg("accent", `[${key}]`)} ${label}`
	// While the search field is open, letters go to the field, so no action key is offered.
	if (d && !submitting && !field) {
		for (const { action } of offered(d)) {
			const [key, label] = actions[action]
			hints.push(hint(key, label))
		}
		if (d.attempts?.length) hints.push(hint("v", "Visits"))
		if (d.history?.length) hints.push(hint("h", "History"))
		if (d.pending_approval?.checks?.items.length) hints.push(hint("c", "Checks"))
	}
	const keys = hints.length ? wrap([hints.join("   ")]) : []
	if (d?.readOnly && !submitting) keys.unshift(...wrap([fg("muted", apiKeyNotice)]))
	const content = [statusLine(theme, inner, state), ""]
	// Reserve the run list first. Exceptionally long notices can page within the remaining space.
	const room = Math.max(1, height - 9 - keys.length)
	const detailRoom = Math.max(2, room - Math.min(6, runs.length) - 1)
	const details = page(info, detailRoom)
	const rowsRoom = Math.max(1, room - details.length)
	const visible = Math.max(1, rowsRoom - (runs.length > rowsRoom ? 1 : 0))
	const start = Math.max(0, Math.min(selected - Math.floor(visible / 2), runs.length - visible))
	const rows = runs.slice(start, start + visible)
	content.push(...runTable(theme, rows, selected - start, inner))
	if (!runs.length && !info.length) content.push(query ? "  No factory runs match the search." : "  No factory runs.")
	if (runs.length > visible) content.push(fg("dim", `  ${start + 1}–${start + rows.length} of ${runs.length}`))
	content.push(
		"",
		fg("borderMuted", "─".repeat(inner)),
		...details,
		...keys,
		"",
		fg("dim", footer(state.submitting, Boolean(field), Boolean(query))),
	)
	return content
}

/** What the status line above the run list needs to know. */
interface StatusState {
	/** The runs the list shows, after the search. */
	runs: Run[]
	/** The number of runs that were read, before the search. */
	total: number
	/** Whether the server holds older runs that were not read. */
	more: boolean
	/** The query that is applied. */
	query: string
	/** The search field, while it is open. */
	field?: Input
	/** The scope shown and the count of the other one; absent for a caller with no own runs. */
	scope?: { shown: Scope; otherCount?: number }
}

const scopeNames: Record<Scope, string> = { mine: "Mine", everyone: "Everyone" }

/**
 * Put a key after the text. When the line is too narrow for both, the text gives up
 * room first, so the key stays visible.
 */
function after(text: string, key: string, width: number) {
	const room = width - visibleWidth(key) - 3
	if (room < 8) return truncateToWidth(text, width)
	return `${truncateToWidth(text, room)}   ${key}`
}

/** Put the right part at the end of the line when both fit; otherwise keep the left part. */
function beside(left: string, right: string, width: number) {
	const gap = width - visibleWidth(left) - visibleWidth(right)
	return right && gap >= 2 ? left + " ".repeat(gap) + right : truncateToWidth(left, width)
}

/**
 * The line above the run list. It names the scope, counts the runs and shows
 * the query that is applied; while the search is open it holds the field.
 */
export function statusLine(theme: Theme, width: number, state: StatusState) {
	const fg = (color: ThemeColor, s: string) => theme.fg(color, s)
	const { runs, total, more, field, scope } = state
	const query = state.query.trim()
	const noun = (n: number) => (n === 1 ? "run" : "runs")
	// Only the runs that were read are searched, so the count says so while more wait on the server.
	const of = `${runs.length} of ${total}${more ? " loaded" : ""} ${noun(total)}`
	if (field) {
		const count = fg("muted", of)
		const room = width - visibleWidth(count) - 2
		if (room < 12) return field.render(Math.max(1, width))[0] ?? ""
		return beside(field.render(room)[0] ?? "", count, width)
	}
	const waiting = runs.filter((r) => group(r).waiting)
	const counts = query
		? `${of} ${runs.length === 1 ? "matches" : "match"} "${theme.bold(query)}"${more ? " · [m] Load older runs" : ""}`
		: `${runs.length} ${noun(runs.length)}${more ? " loaded · [m] Load older runs" : ""}`
	const left =
		(scope ? `${theme.bold(scopeNames[scope.shown])}${fg("muted", " · ")}` : "") +
		fg("muted", counts) +
		(waiting.length ? fg("muted", ` · ${waiting.length} ${statusLabel(waiting[0].status, waiting.length)}`) : "")
	if (!scope) return truncateToWidth(left, width)
	// The switch reads like every other key of the panel, so it is seen as something to press.
	const other: Scope = scope.shown === "mine" ? "everyone" : "mine"
	const otherCount = scope.otherCount === undefined ? "" : ` (${scope.otherCount})`
	const key = `${fg("accent", "[s]")} Show ${scopeNames[other].toLowerCase()}${fg("muted", otherCount)}`
	return after(left, key, width)
}

/**
 * The keys of the run list. Esc clears an applied query before it closes the panel.
 * The scope key is not listed: the status line offers it beside the scope it changes.
 */
function footer(submitting: boolean, searching: boolean, filtered: boolean) {
	if (submitting) return "Esc  Close"
	if (searching) return "↑ ↓  Select     Enter  Keep     Esc  Clear"
	const esc = filtered ? "Esc  Clear search" : "Esc  Close"
	return `↑ ↓  Select     →  Full flow     /  Search     Ctrl+R  Refresh     ${esc}`
}
