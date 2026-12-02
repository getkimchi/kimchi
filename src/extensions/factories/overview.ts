import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { Detail, Run } from "./client.js"
import { shortId } from "./results.js"

type Group = { color: ThemeColor; priority?: number; waiting?: boolean }
const groups: Record<string, Group> = {
	FACTORY_RUN_STATUS_WAITING_FOR_PERSON: { color: "error", priority: 0, waiting: true },
	FACTORY_RUN_STATUS_ENDED_NEEDING_A_PERSON: { color: "error", priority: 1 },
	FACTORY_RUN_STATUS_FAILED: { color: "error", priority: 2 },
	FACTORY_RUN_STATUS_RUNNING: { color: "warning" },
	FACTORY_RUN_STATUS_SUCCEEDED: { color: "success" },
}
export function group(run: Run): Group {
	return Object.hasOwn(groups, run.status_enum) ? groups[run.status_enum] : { color: "dim" }
}

export function priority(run: Run) {
	return run.successor_run_id ? 3 : (group(run).priority ?? 3)
}

export function statusCell(theme: Theme, run: Run) {
	return `${theme.fg(group(run).color, "●")} ${run.status}`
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
	const visits = new Map(d.attempts?.map((v) => [v.stage, v]))
	if (!d.stage && !visits.size) return ""
	const stages = new Set([...(d.work_stages ?? []), ...visits.keys()])
	if (d.stage) stages.add(d.stage)
	const dots = Array.from(stages, (stage) => {
		const current = stage === d.stage
		const visit = visits.get(stage)
		const color = visit?.state_enum ? stageColor(visit.state_enum) : current ? group(d).color : "dim"
		return theme.fg(color, current ? "◉" : visit ? "●" : "○")
	})
	const name = d.stage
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

export function evidence(theme: Theme, d: Detail) {
	const p = d.pending_approval
	const situation: string[] = []
	if (group(d).priority !== undefined) {
		if (p) situation.push(d.need || `Review the request at ${p.stage}.`)
		else if (d.stop) {
			const s = d.stop
			const origin = s.stage && `${s.stage}${s.attempt ? ` (visit ${s.attempt})` : ""} · `
			situation.push(`${origin}${s.reason}`)
			if (s.explanation) situation.push(`Author  “${s.explanation}”`)
		} else if (d.need) situation.push(d.need)
	}
	const facts: string[] = []
	const uri = p ? p.merge_request_uri : d.request_uri
	if (uri) facts.push(`${theme.fg("muted", "Request")}  ${uri}`)
	const sha = p ? p.head_sha : d.head_sha
	const commit = sha && `${theme.fg("muted", "Commit")}  ${shortId(sha)}`
	const observation = p && checkSummary(p.checks)
	if (commit || observation) facts.push([commit, observation].filter(Boolean).join("   ·   "))
	return { situation, facts }
}

export function overview(theme: Theme, d: Detail, width: number, rows: Run[] = []) {
	const title = d.title ? `${theme.fg("muted", d.task)}  ${theme.bold(d.title)}` : theme.bold(d.task)
	const { situation, facts } = evidence(theme, d)
	const flow = flowLine(theme, d, width)
	const lines = [
		...twoLines(title, width),
		...situation.flatMap((line) => twoLines(line, width)),
		...(flow ? [flow] : []),
		...facts,
	]
	const links: string[] = []
	if (d.restart_of_run_id) links.push(`Restart of ${shortId(d.restart_of_run_id)}`)
	if (d.successor_run_id) {
		// A restart carries the original issue even when its successor is on another page.
		const issue =
			rows.find((r) => r.id === d.successor_run_id)?.task ?? (d.task !== d.id ? d.task : shortId(d.successor_run_id))
		links.push(`Restarted as ${issue}`)
	}
	if (links.length) lines.push(links.join("   ·   "))
	return lines
}
