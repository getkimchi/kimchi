import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { Detail, Run } from "./client.js"
import { shortId } from "./results.js"

type Group = { color: ThemeColor; attention?: boolean; waiting?: boolean }
const groups: Record<string, Group> = {
	FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL: { color: "error", attention: true, waiting: true },
	FACTORY_RUN_STATUS_NEEDS_HUMAN: { color: "error", attention: true },
	FACTORY_RUN_STATUS_FAILED: { color: "error", attention: true },
	FACTORY_RUN_STATUS_RUNNING: { color: "warning" },
	FACTORY_RUN_STATUS_SUCCEEDED: { color: "success" },
}
export function group(run: Run): Group {
	return Object.hasOwn(groups, run.status_enum) ? groups[run.status_enum] : { color: "dim" }
}

export function statusCell(theme: Theme, run: Run) {
	return `${theme.fg(group(run).color, "●")} ${run.status}`
}

const stageStates = new Map<string, [string, string, ThemeColor]>([
	["done", ["✓", "Completed", "success"]],
	["running", ["●", "Running", "warning"]],
	["waiting-for-approval", ["●", "Waiting for approval", "error"]],
	["needs-human", ["!", "Needs human", "error"]],
	["failed", ["×", "Failed", "error"]],
	["skipped", ["–", "Skipped", "muted"]],
	["not-reached", ["○", "", "dim"]],
])

export function runStages(d: Detail) {
	const progress = new Map(d.stage_progress?.map((s) => [s.stage, s]))
	const visits = new Map(d.attempts?.map((v) => [v.stage, v]))
	const work = new Set(d.work_stages)
	const names = new Set([...progress.keys(), ...work, ...visits.keys(), d.stage])
	names.delete("")
	return Array.from(names, (name) => {
		const record = progress.get(name) ?? visits.get(name)
		const state =
			record?.state_enum
				?.replace(/^FACTORY_STAGE_STATE_/, "")
				.toLowerCase()
				.replaceAll("_", "-") ?? record?.state
		const [symbol, label, color] = stageStates.get(state ?? "") ?? [
			visits.has(name) ? "●" : "○",
			record?.state ?? "",
			"dim",
		]
		const current = name === d.stage
		const outcome = work.size > 0 && progress.has(name) && !work.has(name)
		return {
			name,
			current,
			outcome,
			completed: state === "done",
			symbol: current ? "◉" : outcome && symbol === "○" ? "◇" : symbol,
			label,
			color,
		}
	})
}

function workflowLines(theme: Theme, d: Detail, width: number) {
	const stages = runStages(d)
	if (!stages.length) return wrapTextWithAnsi(theme.fg("muted", "Workflow unavailable"), width)
	const label = d.stage_progress?.length || d.work_stages?.length ? "Workflow" : "Known stages"
	const current = d.stage || "No current stage"
	const track = stages
		.filter((s) => !s.outcome || s.current)
		.map((s) => theme.fg(s.color, s.symbol))
		.join(theme.fg("borderMuted", "─"))
	const room = Math.max(0, width - visibleWidth(label) - visibleWidth(current) - 4)
	const strip = truncateToWidth(track, room, "…")
	return wrapTextWithAnsi([theme.fg("muted", label), strip, theme.bold(current)].filter(Boolean).join("  "), width)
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

const AUTHORED_STOP_RESULTS = new Set([
	"FACTORY_STOP_RESULT_DECLINED_BY_A_PERSON",
	"FACTORY_STOP_RESULT_FLOW_ROUTED_TO_A_PERSON",
])

export function stopExplanationLine(stop: NonNullable<Detail["stop"]>): string | undefined {
	if (!stop.explanation) return undefined
	return stop.result_enum && AUTHORED_STOP_RESULTS.has(stop.result_enum)
		? `Author  “${stop.explanation}”`
		: `Detail  ${stop.explanation}`
}

export function evidence(theme: Theme, d: Detail) {
	const p = d.pending_approval
	const situation: string[] = []
	if (group(d).attention) {
		if (p) situation.push(d.need || `Review the request at ${p.stage}.`)
		else if (d.stop) {
			const s = d.stop
			const origin = s.stage && `${s.stage}${s.attempt ? ` (visit ${s.attempt})` : ""} · `
			situation.push(`${origin}${s.reason}`)
			const detail = stopExplanationLine(s)
			if (detail) situation.push(detail)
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
	const lines = [
		...twoLines(title, width),
		...situation.flatMap((line) => twoLines(line, width)),
		...workflowLines(theme, d, width),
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
