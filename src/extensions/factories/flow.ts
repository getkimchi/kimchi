import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import type { Detail, Run } from "./client.js"
import { group, runStages, runStatusText } from "./overview.js"
import { shortTime } from "./results.js"

function stageRows(theme: Theme, stage: ReturnType<typeof runStages>[number], width: number) {
	const tone = stage.current && stage.color === "dim" ? "accent" : stage.color
	const marker = theme.fg(tone, stage.symbol)
	const name = stage.current ? theme.bold(stage.name) : stage.name
	const label = [stage.current ? "Current" : "", stage.label].filter(Boolean).join(" · ")
	const left = `  ${marker}  ${name}`
	const gap = width - visibleWidth(left) - visibleWidth(label) - 1
	const right = theme.fg(tone, label)
	const lines =
		gap >= 2 ? [left + " ".repeat(gap) + right] : wrapTextWithAnsi(left + (label ? `  ${right}` : ""), width)
	return stage.current ? lines.map((line) => theme.bg("selectedBg", truncateToWidth(line, width, "", true))) : lines
}

function workflow(theme: Theme, d: Detail, width: number) {
	const stages = runStages(d)
	if (!stages.length) return { heading: [], lines: [theme.fg("muted", "Workflow unavailable")], current: 0 }
	const work = stages.filter((stage) => !stage.outcome)
	const outcomes = stages.filter((stage) => stage.outcome)
	const heading = d.stage_progress?.length || d.work_stages?.length ? "Stages" : "Known stages"
	const count = work.filter((s) => s.completed).length
	const tally = d.work_stages?.length ? `${count} of ${work.length} completed` : `${count} completed`
	const lines: string[] = []
	let current = 0
	const addStage = (stage: (typeof stages)[number]) => {
		if (stage.current) current = lines.length
		lines.push(...stageRows(theme, stage, width))
	}
	work.forEach((stage, index) => {
		if (index > 0) lines.push(theme.fg(work[index - 1].completed ? "success" : "borderMuted", "  │"))
		addStage(stage)
	})
	if (outcomes.length) {
		lines.push("", theme.bold("Outcomes"))
		if (outcomes.every((s) => !s.current && !s.label && s.symbol === "◇")) {
			lines.push(...wrapTextWithAnsi(theme.fg("muted", outcomes.map((s) => `◇ ${s.name}`).join("    ")), width))
		} else {
			for (const stage of outcomes) addStage(stage)
		}
	}
	return { heading: wrapTextWithAnsi(`${theme.bold(heading)}   ${theme.fg("muted", tally)}`, width), lines, current }
}

export function fullFlow(
	theme: Theme,
	width: number,
	height: number,
	runs: Run[],
	selected: number,
	detail: Detail | undefined,
	messages: string[],
	page: (lines: string[], room: number, current: number) => string[],
) {
	const sidebar = width >= 64 ? Math.min(24, Math.floor(width / 4)) : 0
	const main = sidebar ? width - sidebar - 5 : width
	const run = detail ?? runs[selected]
	const wrap = (s: string) => wrapTextWithAnsi(s, main)
	const hints = wrapTextWithAnsi(
		theme.fg("muted", "↑ ↓  Switch run     ←  Runs     Ctrl+R  Refresh     Esc  Back"),
		width,
	)
	const header: string[] = []
	if (run) {
		const position = sidebar ? "" : `   ${selected + 1} of ${runs.length}`
		const flowLabel = [run.flow, run.repository].filter(Boolean).join(" · ")
		header.push(
			truncateToWidth(
				[flowLabel && theme.fg("accent", flowLabel), run.task].filter(Boolean).join(theme.fg("dim", "  /  ")) +
					position,
				main,
				"…",
			),
			...(run.title ? [truncateToWidth(theme.bold(run.title), main, "…")] : []),
			truncateToWidth(
				run.stage
					? theme.fg("muted", "Current stage  ") + theme.bold(run.stage)
					: theme.fg("muted", "No current stage"),
				main,
				"…",
			),
			"",
		)
	}
	const content = messages.flatMap(wrap)
	const flow = detail && workflow(theme, detail, main)
	const current = flow ? content.length + flow.current : 0
	if (flow) {
		if (detail.child_runs?.length && !detail.stage_progress?.length && !detail.work_stages?.length && !detail.stage) {
			content.push(theme.bold(`Flows  ${detail.child_runs.length}`))
			for (const child of detail.child_runs) {
				const repo = child.repository || child.flow || child.task
				content.push(
					...wrap(
						`  ${theme.fg(group(child).color, "●")} ${theme.bold(repo)}  ${child.flow ? `${child.flow} · ` : ""}${child.stage || "—"}  (${runStatusText(child)})`,
					),
				)
			}
		} else {
			header.push(...flow.heading)
			content.push(...flow.lines)
		}
		if (detail.coordination_events?.length) {
			content.push("", theme.bold("Recent board"))
			for (const event of [...detail.coordination_events].reverse().slice(0, 5)) {
				const line = [
					event.occur_time && shortTime(event.occur_time),
					event.actor,
					event.summary || event.kind.replaceAll("-", " "),
				]
					.filter(Boolean)
					.join(" · ")
				content.push(...wrap(`  ${line}`))
			}
		}
	}
	if (!run && !content.length) content.push("No factory runs.")
	const room = Math.max(2, height - 5 - hints.length - header.length)
	const right = [...header, ...page(content, room, current)]
	let body = right
	if (sidebar) {
		const slots = Math.max(1, Math.floor((height - 7 - hints.length) / 2))
		const start = Math.max(0, Math.min(selected - Math.floor(slots / 2), runs.length - slots))
		const left = [theme.bold("Runs") + theme.fg("muted", `  ${runs.length}`), ""]
		for (const [i, row] of runs.slice(start, start + slots).entries()) {
			const active = start + i === selected
			const name = row.parent_run_id ? `↳ ${row.task}` : row.task
			const label = (active ? theme.fg("accent", "› ") : "  ") + (active ? theme.bold(name) : name)
			left.push(
				active ? theme.bg("selectedBg", truncateToWidth(label, sidebar, "…", true)) : label,
				`  ${theme.fg(group(row).color, "●")} ${theme.fg("muted", runStatusText(row))}`,
			)
		}
		body = Array.from(
			{ length: Math.max(left.length, right.length) },
			(_, i) =>
				truncateToWidth(left[i] ?? "", sidebar, "…", true) + theme.fg("borderMuted", "  │  ") + (right[i] ?? ""),
		)
	}
	return ["", ...body, "", theme.fg("borderMuted", "─".repeat(width)), ...hints]
}
