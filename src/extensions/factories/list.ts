import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../../components/relative-time.js"
import { apiKeyNotice, type Detail, needsAnswer, type Run } from "./client.js"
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
	state: { runs: Run[]; selected: number; detail: Detail | undefined; more: boolean; submitting: boolean },
	info: string[],
	page: (lines: string[], room: number) => string[],
) {
	const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
	const fg = (color: ThemeColor, s: string) => theme.fg(color, s)
	const { runs, selected, more, submitting, detail: d } = state
	const hints: string[] = []
	const hint = (key: string, label: string) => `${fg("accent", `[${key}]`)} ${label}`
	if (d && !submitting) {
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
	const waiting = runs.filter((r) => group(r).waiting)
	const waitingSummary = waiting.length
		? waiting.every((r) => needsAnswer(r))
			? statusLabel("needs-answer", waiting.length)
			: waiting.every((r) => r.status === "waiting-for-approval")
				? statusLabel("waiting-for-approval", waiting.length)
				: waiting.length === 1
					? "needs action"
					: "need action"
		: ""
	const counts =
		`${runs.length} ${runs.length === 1 ? "run" : "runs"}` +
		(more ? " shown · more available · [m] Load older runs" : "") +
		(waitingSummary ? `   ·   ${waiting.length} ${waitingSummary}` : "")
	const content = [fg("muted", counts), ""]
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
	if (!runs.length && !info.length) content.push("  No factory runs.")
	if (runs.length > visible) content.push(fg("dim", `  ${start + 1}–${start + rows.length} of ${runs.length}`))
	content.push(
		"",
		fg("borderMuted", "─".repeat(inner)),
		...details,
		...(details.length && keys.length ? [""] : []),
		...keys,
		"",
		fg(
			"dim",
			submitting ? "Esc  Close" : "↑ ↓  Select     →  Full flow     Tab  Tabs     Ctrl+R  Refresh     Esc  Close",
		),
	)
	return content
}
