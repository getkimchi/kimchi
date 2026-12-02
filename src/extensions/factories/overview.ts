import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { formatRelativeTime } from "../teleport/ui/sessions-table.js"
import type { Detail, Run } from "./client.js"
import { shortId } from "./results.js"

const attention = [
	"FACTORY_RUN_STATUS_WAITING_FOR_PERSON",
	"FACTORY_RUN_STATUS_ENDED_NEEDING_A_PERSON",
	"FACTORY_RUN_STATUS_FAILED",
]

export function priority(run: Run) {
	const index = attention.indexOf(run.status_enum)
	return index < 0 ? attention.length : index
}

export function statusCell(theme: Theme, run: Run) {
	const color = attention.includes(run.status_enum)
		? "error"
		: run.status_enum === "FACTORY_RUN_STATUS_RUNNING"
			? "warning"
			: run.status_enum === "FACTORY_RUN_STATUS_SUCCEEDED"
				? "success"
				: "dim"
	return `${theme.fg(color, "●")} ${run.status}`
}

function stageColor(code: string) {
	switch (code) {
		case "FACTORY_STAGE_STATE_RUNNING":
			return "warning"
		case "FACTORY_STAGE_STATE_FAILED":
		case "FACTORY_STAGE_STATE_WAITING_FOR_PERSON":
			return "error"
		case "FACTORY_STAGE_STATE_DONE":
			return "success"
		default:
			return "dim"
	}
}

function flowLine(theme: Theme, d: Detail, width: number) {
	const work = new Set(d.work_stages)
	const visited = new Map(d.attempts?.map((a) => [a.stage, a]))
	const dots = (d.stage_progress ?? []).flatMap((p) => {
		const code = (work.has(p.stage) && visited.get(p.stage)?.state_enum) || p.state_enum
		const color = stageColor(code)
		const reached = visited.has(p.stage) || color !== "dim" || code === "FACTORY_STAGE_STATE_SKIPPED"
		if (!reached && !work.has(p.stage)) return []
		const dot = p.stage === d.stage ? "◉" : reached ? "●" : "○"
		return [theme.fg(color, dot)]
	})
	const name = d.stage || "No current stage"
	const room = Math.max(1, width - visibleWidth(name) - 10)
	const track = truncateToWidth(dots.join(dots.length * 2 - 1 <= room ? " " : ""), room, "…")
	return `${theme.fg("muted", "Stage")}  ${track ? `${track}   ` : ""}${name}`
}

function checkSummary(checks: NonNullable<Detail["pending_approval"]>["checks"]) {
	if (!checks?.items.length) return checks && !checks.complete ? "Check results incomplete" : "No checks recorded"
	const failed = checks.items.filter((c) => c.state === "failed")
	const states = new Map<string, number>()
	for (const c of checks.items) states.set(c.state, (states.get(c.state) ?? 0) + 1)
	const facts = failed.length
		? `Failed: ${failed.map((c) => c.name).join(", ")}`
		: [...states].map(([state, count]) => `${count} ${state}`).join(" · ")
	return checks.complete ? facts : `${facts} · incomplete`
}

function twoLines(text: string, width: number) {
	const lines = wrapTextWithAnsi(text, width)
	return lines.length > 2 ? [lines[0], truncateToWidth(lines.slice(1).join(" "), width, "…")] : lines
}

export function overview(theme: Theme, d: Detail, width: number) {
	const title = d.title ? `${theme.fg("muted", d.task)}  ${theme.bold(d.title)}` : theme.bold(d.task)
	const lines = twoLines(title, width)
	const p = d.pending_approval
	if (p) lines.push(...twoLines(`Review the request at ${p.stage}.`, width))
	else if (d.stop) {
		const s = d.stop
		const origin = s.stage && `${s.stage}${s.attempt ? ` (attempt ${s.attempt})` : ""} · `
		lines.push(...twoLines(`${origin}${s.reason}`, width))
		if (s.explanation) lines.push(...twoLines(`Author  “${s.explanation}”`, width))
	} else if (attention.includes(d.status_enum) && d.need) {
		lines.push(...twoLines(d.need, width))
	}
	lines.push(flowLine(theme, d, width))
	const publication = p ? undefined : d.history?.find((e) => e.pull_request?.uri)
	const uri = p ? p.merge_request_uri : publication?.pull_request?.uri
	if (uri) lines.push(`${theme.fg("muted", "Request")}  ${uri}`)
	if (p) {
		const fact = checkSummary(p.checks)
		lines.push(p.head_sha ? `${theme.fg("muted", "Commit")}  ${shortId(p.head_sha)}   ·   ${fact}` : fact)
	} else if (publication?.head_sha) {
		lines.push(`${theme.fg("muted", "Commit")}  ${shortId(publication.head_sha)}`)
	} else {
		const push = d.history?.find((e) => e.kind === "branch-pushed" && e.head_sha)
		if (push?.head_sha) lines.push(`${theme.fg("muted", "Last push")}  ${shortId(push.head_sha)}`)
	}
	const links = [
		d.restart_of_run_id && `Restart of ${shortId(d.restart_of_run_id)}`,
		d.successor_run_id && `Restarted as ${shortId(d.successor_run_id)}`,
	]
	if (links.some(Boolean)) lines.push(links.filter(Boolean).join("   ·   "))
	return lines
}

export function runTable(theme: Theme, rows: Run[], selected: number, inner: number) {
	const gap = inner >= 90 ? "   " : "  "
	const now = new Date()
	const header = ["Issue", "Flow", "Stage", "Status", "Updated"]
	const values = rows.map((r) => {
		const changed = new Date(r.update_time ?? "")
		return [
			r.task,
			r.flow || "—",
			r.stage || "—",
			statusCell(theme, r),
			Number.isNaN(changed.getTime()) ? "—" : formatRelativeTime(changed, now),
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
