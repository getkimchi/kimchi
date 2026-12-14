import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { CoordinationRequest, Detail, Run } from "./client.js"
import { shortId, shortTime, statusLabel } from "./results.js"

type Group = { color: ThemeColor; attention?: boolean; waiting?: boolean }
const groups: Record<string, Group> = {
	FACTORY_RUN_STATUS_WAITING_FOR_APPROVAL: { color: "error", attention: true, waiting: true },
	FACTORY_RUN_STATUS_NEEDS_HUMAN: { color: "error", attention: true },
	FACTORY_RUN_STATUS_FAILED: { color: "error", attention: true },
	FACTORY_RUN_STATUS_RUNNING: { color: "warning" },
	FACTORY_RUN_STATUS_SUCCEEDED: { color: "success" },
}
export function group(run: Run): Group {
	if (run.attention?.action === "answer") return { color: "error", attention: true, waiting: true }
	if (
		run.status_enum === "FACTORY_RUN_STATUS_WAITING" &&
		(run.attention?.action === "fix-access" || run.attention?.action === "fix-settings")
	) {
		return { color: "error", attention: true }
	}
	return Object.hasOwn(groups, run.status_enum) ? groups[run.status_enum] : { color: "dim" }
}

export function runStatusText(run: Run) {
	return run.attention?.action === "answer" ? statusLabel("needs-answer") : statusLabel(run.status)
}

export function statusCell(theme: Theme, run: Run) {
	return `${theme.fg(group(run).color, "●")} ${runStatusText(run)}`
}

export function primaryRequest(
	d: Pick<Detail, "requests" | "attention" | "ticket_attention"> & { id?: string },
): CoordinationRequest | undefined {
	const requests = d.requests ?? []
	if (!requests.length) return undefined
	const targetRunId =
		d.ticket_attention?.action === "answer"
			? d.ticket_attention.run_id
			: d.attention?.action === "answer"
				? d.attention.run_id
				: undefined
	if (targetRunId) return requests.find((r) => (r.requesting_run_id || d.id) === targetRunId)
	const answerable = requests.filter((r) => Boolean(r.id) && r.allowed_responses.length > 0)
	return answerable[0] ?? requests[0]
}

const stageStates = new Map<string, [string, ThemeColor, string?]>([
	["done", ["✓", "success", "Completed"]],
	["running", ["●", "warning"]],
	["waiting-for-approval", ["●", "error"]],
	["needs-human", ["!", "error"]],
	["failed", ["×", "error"]],
	["skipped", ["–", "muted", "Skipped"]],
	["not-reached", ["○", "dim", ""]],
])

export function runStages(d: Detail) {
	const progress = new Map(d.stage_progress?.map((s) => [s.stage, s]))
	const visits = new Map(d.attempts?.map((v) => [v.stage, v]))
	const work = new Set(d.work_stages)
	const names = new Set([...progress.keys(), ...work, ...visits.keys(), d.stage])
	names.delete("")
	return Array.from(names, (name) => {
		const state = (progress.get(name) ?? visits.get(name))?.state ?? ""
		const [symbol, color, label] = stageStates.get(state) ?? [visits.has(name) ? "●" : "○", "dim"]
		const current = name === d.stage
		const outcome = work.size > 0 && progress.has(name) && !work.has(name)
		return {
			name,
			current,
			outcome,
			completed: state === "done",
			symbol: current ? "◉" : outcome && symbol === "○" ? "◇" : symbol,
			label: label ?? statusLabel(state),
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
	const req = primaryRequest(d)
	const situation: string[] = []
	if (p) situation.push(theme.fg("warning", d.need || `Review the request at ${p.stage}.`))
	else if (req?.repository) {
		const answerable = Boolean(req.id && req.allowed_responses.length > 0)
		const ask = req.operation === "move" ? `Move work to ${req.repository}` : `Add repository ${req.repository}`
		situation.push(
			answerable
				? theme.fg("warning", `${ask}?`)
				: `Coordinator reviewing request to ${ask[0].toLowerCase()}${ask.slice(1)}`,
		)
		if (req.reason) situation.push(`${theme.fg("muted", "Reason")}  “${req.reason}”`)
	} else if (group(d).attention) {
		if (d.stop) {
			const s = d.stop
			const origin = s.stage && `${s.stage}${s.attempt ? ` (visit ${s.attempt})` : ""} · `
			situation.push(`${origin}${s.reason}`)
			const detail = stopExplanationLine(s)
			if (detail) situation.push(detail)
		} else if (d.need) situation.push(d.need)
	} else if (d.attention?.reason) {
		const retry = d.attention.next_attempt_time ? ` · next ${shortTime(d.attention.next_attempt_time)}` : ""
		situation.push(`Next  ${d.attention.reason}${retry}`)
	}
	if (d.waiting_on?.length) {
		const pending = d.waiting_on.filter((w) => !w.satisfied)
		if (pending.length) {
			const deps = pending
				.map((w) => (w.contract_name ? `${w.repository} (${w.contract_name})` : w.repository))
				.join(", ")
			situation.push(`Waiting on  ${deps}`)
		}
	}
	const facts: string[] = []
	const contextParts: string[] = []
	if (d.repository) {
		contextParts.push(
			`${theme.fg("muted", "Repo")}  ${d.repository}${
				d.parent_run_id
					? ` · parent ${d.parent_factory_alias ? `${d.parent_factory_alias} ` : ""}${shortId(d.parent_run_id)}`
					: ""
			}`,
		)
	} else if (d.coordinator_role || d.child_runs?.length) {
		const role = d.coordinator_role ? d.coordinator_role.replaceAll("-", " ") : "coordinator"
		const count = d.child_runs?.length
			? ` · ${d.child_runs.length} ${d.child_runs.length === 1 ? "flow" : "flows"}`
			: ""
		contextParts.push(`${theme.fg("muted", "Role")}  ${role}${count}`)
	}
	if (d.tracker || d.ticket_url) {
		const label = d.tracker ? `${d.tracker[0].toUpperCase()}${d.tracker.slice(1)}` : "Ticket"
		contextParts.push(`${theme.fg("muted", label)}  ${d.ticket_url || d.task}`)
	}
	if (contextParts.length) facts.push(contextParts.join("   ·   "))
	if (d.child_runs?.length) {
		const summary = d.child_runs
			.map((c) => `${c.repository || c.flow || shortId(c.id)}: ${runStatusText(c)}`)
			.join(" · ")
		facts.push(`${theme.fg("muted", "Flows")}  ${summary}`)
	}
	const uri = p ? p.merge_request_uri : d.request_uri
	if (uri) facts.push(`${theme.fg("muted", "Request")}  ${uri}`)
	if (!p && d.pull_request && (d.pull_request.state || d.pull_request.checks || d.pull_request.number)) {
		const pr = d.pull_request
		const ref = [pr.repository, pr.number ? `#${pr.number}` : ""].filter(Boolean).join(" ")
		const state = pr.state ?? "open"
		const checks = pr.checks
			? ` · ${pr.checks.passed !== undefined && pr.checks.total !== undefined ? `${pr.checks.passed}/${pr.checks.total} ` : ""}${pr.checks.state}`
			: ""
		facts.push(`${theme.fg("muted", "PR")}  ${ref ? `${ref} (${state})` : state}${checks}`)
	}
	const sha = p ? p.head_sha : d.head_sha
	const commit = sha && `${theme.fg("muted", "Commit")}  ${shortId(sha)}`
	const observation = p && checkSummary(p.checks)
	if (commit || observation) facts.push([commit, observation].filter(Boolean).join("   ·   "))
	const runtimeParts: string[] = []
	if (d.supervisor) {
		const mode = d.supervisor.mode.replaceAll("-", " ")
		runtimeParts.push(
			`${theme.fg("muted", "Watchdog")}  ${mode}${d.supervisor.status ? ` · ${d.supervisor.status}` : ""}`,
		)
	}
	if (d.retries_remaining !== undefined) {
		runtimeParts.push(`${theme.fg("muted", "Retries left")}  ${d.retries_remaining}`)
	}
	if (runtimeParts.length) facts.push(runtimeParts.join("   ·   "))
	if (d.observation?.text) facts.push(`${theme.fg("muted", "Observed")}  ${d.observation.text}`)
	if (d.coordination_events?.length) {
		const latest = d.coordination_events.at(-1)
		if (latest) {
			const summary = [latest.actor, latest.summary || latest.kind.replaceAll("-", " ")].filter(Boolean).join(": ")
			if (summary) facts.push(`${theme.fg("muted", "Board")}  ${summary}`)
		}
	}
	return { situation, facts }
}

export function overview(theme: Theme, d: Detail, width: number, rows: Run[] = []) {
	const title = d.title ? `${theme.fg("muted", d.task)}  ${theme.bold(d.title)}` : theme.bold(d.task)
	const { situation, facts } = evidence(theme, d)
	const hasStages = Boolean(d.stage_progress?.length || d.work_stages?.length || d.attempts?.length || d.stage)
	const lines = [
		...twoLines(title, width),
		...situation.flatMap((line) => twoLines(line, width)),
		...(hasStages || !d.child_runs?.length ? workflowLines(theme, d, width) : []),
		...facts.flatMap((line) => twoLines(line, width)),
	]
	const links: string[] = []
	if (d.restart_of_run_id) links.push(`Restart of ${shortId(d.restart_of_run_id)}`)
	if (d.successor_run_id) {
		// A restart carries the original issue even when its successor is on another page.
		const issue =
			rows.find((r) => r.id === d.successor_run_id)?.task ?? (d.task !== d.id ? d.task : shortId(d.successor_run_id))
		links.push(`Restarted as ${issue}`)
	}
	if (d.superseded_by_run_id) links.push(`Superseded by ${shortId(d.superseded_by_run_id)}`)
	if (links.length) lines.push(links.join("   ·   "))
	return lines
}
