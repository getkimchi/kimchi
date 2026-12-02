import { z } from "zod"
import { safePanelText } from "../../components/input-panel.js"

export const line = z.string().transform((value) => safePanelText(value).replaceAll("\n", " "))
const count = z.number().int().optional()
export const recordedAnswer = z.object({
	decision: line,
	answered_by: line.optional(),
	answer_time: line.optional(),
	note: line.optional(),
})
export const attempt = z.object({
	stage: line,
	attempt: z.number().int().positive(),
	state: line,
	state_enum: z.string().optional(),
	answer: recordedAnswer.optional(),
})
const sha = line.optional()
const item = z.object({
	name: line,
	kind: line,
	produced_time: line.optional(),
	uri: line.optional(),
	document: z.object({ steps: count }).optional(),
	commit: z
		.object({ start_sha: sha, head_sha: sha, changed_files: count, paths_truncated: z.boolean().optional() })
		.optional(),
	checks: z
		.object({
			head_sha: sha,
			exit_code: count,
			complete: z.boolean().optional(),
			total: count,
			passed: count,
			failed: count,
		})
		.optional(),
	review: z.object({ verdict: line.optional(), findings: count }).optional(),
	decision: recordedAnswer.extend({ head_sha: sha }).optional(),
	link: z.object({ head_sha: sha, request_number: count, merge_status: line.optional() }).optional(),
	stage_state: line.optional(),
})
export const visitResult = attempt.extend({
	tries: z.number().int(),
	start_time: line.optional(),
	end_time: line.optional(),
	summary: line.optional(),
	items: z.array(item),
})

export function shortId(id: string) {
	return id.slice(0, 8)
}

export function shortTime(value: string) {
	const time = new Date(value)
	if (Number.isNaN(time.getTime())) return "—"
	const day = time.toDateString() === new Date().toDateString() ? {} : ({ month: "short", day: "numeric" } as const)
	return time.toLocaleString([], { ...day, hour: "2-digit", minute: "2-digit" })
}

export function answerAttribution(answer: z.infer<typeof recordedAnswer>) {
	const lines: string[] = []
	if (answer.answered_by) lines.push(`Answered by  ${answer.answered_by}`)
	if (answer.answer_time) lines.push(`Answered at  ${shortTime(answer.answer_time)}`)
	if (answer.note) lines.push(`Note  ${answer.note}`)
	return lines
}

export function visitLines(visit: z.infer<typeof visitResult>) {
	const lines = [
		`Stage  ${visit.stage}     Status  ${visit.state}`,
		`Attempt  ${visit.attempt}     Tries  ${visit.tries}`,
	]
	if (visit.start_time) lines.push(`Started  ${shortTime(visit.start_time)}`)
	if (visit.end_time) lines.push(`Ended  ${shortTime(visit.end_time)}`)
	if (visit.summary) lines.push(visit.summary)
	if (visit.answer && !visit.items.some((i) => i.decision))
		lines.push(`Decision  ${visit.answer.decision}`, ...answerAttribution(visit.answer))
	for (const i of visit.items) {
		lines.push("", i.name || i.kind)
		if (i.produced_time) lines.push(`Recorded  ${shortTime(i.produced_time)}`)
		if (i.decision) {
			lines.push(`Decision  ${i.decision.decision}`, ...answerAttribution(i.decision))
			if (visit.answer?.decision === i.decision.decision && visit.answer.note) lines.push(`Note  ${visit.answer.note}`)
		}
		const fields = i.document ??
			i.commit ??
			i.checks ??
			i.review ??
			i.link ?? { head_sha: i.decision?.head_sha, stage_state: i.stage_state }
		for (const [key, value] of Object.entries(fields)) {
			if (value === undefined || value === "") continue
			const label = (key[0].toUpperCase() + key.slice(1)).replaceAll("_", " ").replace("sha", "SHA")
			lines.push(`${label}  ${key.endsWith("_sha") && typeof value === "string" ? shortId(value) : value}`)
		}
		if (i.uri) lines.push(`Link  ${i.uri}`)
	}
	if (!visit.items.length) lines.push("No result items were recorded.")
	return lines
}
