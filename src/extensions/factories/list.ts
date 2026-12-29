import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { type Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../../components/relative-time.js"
import { apiKeyNotice, type Detail, needsAnswer, otherScope, type Run, type Scope } from "./client.js"
import { group, statusCell } from "./overview.js"
import { statusLabel } from "./results.js"
import { checksKey, offered, offerKey, offerLabel } from "./views.js"

function formatTaskCell(r: Run): string {
	return r.parent_run_id ? `↳ ${r.task}` : r.task
}

function formatFlowCell(r: Run): string {
	if (r.repository) return r.flow ? `${r.flow} · ${r.repository}` : r.repository
	if (!r.flow && (r.coordinator_role === "org-coordinator" || r.coordinator_role === "factory-coordinator")) {
		return "coordinator"
	}
	return r.flow || "—"
}

export function runTable(theme: Theme, rows: Run[], selected: number, inner: number) {
	const gap = inner >= 90 ? "   " : "  "
	const now = new Date()
	const header = ["Issue", "Flow", "Stage", "Status", "Updated"]
	const values = rows.map((r) => {
		const changed = new Date(r.update_time ?? "")
		return [
			formatTaskCell(r),
			formatFlowCell(r),
			r.stage || "—",
			statusCell(theme, r),
			formatRelativeTime(changed, now),
		]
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
		for (const offer of offered(d)) {
			hints.push(hint(offerKey(offer), offerLabel(offer)))
		}
		if (d.attempts?.length) hints.push(hint("v", "Visits"))
		if (d.history?.length) hints.push(hint("h", "History"))
		if (d.coordination_events?.length) hints.push(hint("b", "Board"))
		if (d.pending_approval?.checks?.items.length) hints.push(hint(checksKey(d), "Checks"))
	}
	const keys = hints.length ? wrap([hints.join("   ")]) : []
	if (d?.readOnly && !submitting) keys.unshift(...wrap([fg("muted", apiKeyNotice)]))
	const content = [statusLine(theme, inner, state), ""]
	// Reserve the run list first. Exceptionally long notices can page within the remaining space.
	const keyGap = keys.length > 0 ? 1 : 0
	const room = Math.max(1, height - 9 - keys.length - keyGap)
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
		...(details.length && keys.length ? [""] : []),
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
 * Lay out a line of text followed by a key. When the line is too narrow for both, the text
 * gives up room first and the key is cut only when it cannot fit on its own.
 */
function textThenKey(text: string, key: string, width: number) {
	const room = width - visibleWidth(key) - 3
	// A text cut below six columns is mostly the ellipsis, so the key takes the line.
	if (room < 6) return truncateToWidth(key, width)
	return `${truncateToWidth(text, room)}   ${key}`
}

/** Lay out a line with the right part at its end when both fit; otherwise keep the left part. */
function alignRight(left: string, right: string, width: number) {
	const gap = width - visibleWidth(left) - visibleWidth(right)
	return right && gap >= 2 ? left + " ".repeat(gap) + right : truncateToWidth(left, width)
}

/** What the runs that wait on a person need: an approval, an answer, or a mix of both. */
function waitingSummary(waiting: Run[]) {
	if (!waiting.length) return ""
	if (waiting.every((r) => needsAnswer(r))) return statusLabel("needs-answer", waiting.length)
	if (waiting.every((r) => r.status === "waiting-for-approval"))
		return statusLabel("waiting-for-approval", waiting.length)
	return waiting.length === 1 ? "needs action" : "need action"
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
	const shownOfRead = `${runs.length} of ${total}${more ? " loaded" : ""} ${noun(total)}`
	if (field) {
		const count = fg("muted", shownOfRead)
		const room = width - visibleWidth(count) - 2
		if (room < 12) return field.render(Math.max(1, width))[0] ?? ""
		return alignRight(field.render(room)[0] ?? "", count, width)
	}
	const waiting = runs.filter((r) => group(r).waiting)
	const summary = waitingSummary(waiting)
	const counts = query
		? `${shownOfRead} ${runs.length === 1 ? "matches" : "match"} "${theme.bold(query)}"${more ? " · [m] Load older runs" : ""}`
		: `${runs.length} ${noun(runs.length)}${more ? " loaded · [m] Load older runs" : ""}`
	const left =
		(scope ? `${theme.bold(scopeNames[scope.shown])}${fg("muted", " · ")}` : "") +
		fg("muted", counts) +
		(summary ? fg("muted", ` · ${waiting.length} ${summary}`) : "")
	if (!scope) return truncateToWidth(left, width)
	// The switch reads like every other key of the panel, so it is seen as something to press.
	const otherCount = scope.otherCount === undefined ? "" : ` (${scope.otherCount})`
	const key = `${fg("accent", "[s]")} Show ${scopeNames[otherScope(scope.shown)].toLowerCase()}${fg("muted", otherCount)}`
	return textThenKey(left, key, width)
}

/**
 * The keys of the run list. Esc clears an applied query before it closes the panel.
 * The scope key is not listed: the status line offers it beside the scope it changes.
 */
function footer(submitting: boolean, searching: boolean, filtered: boolean) {
	if (submitting) return "Esc  Close"
	if (searching) return "↑ ↓  Select     Enter  Keep     Esc  Clear"
	const esc = filtered ? "Esc  Clear search" : "Esc  Close"
	return `↑ ↓  Select     Tab  Tabs     /  Search     Ctrl+R  Refresh     ${esc}`
}
