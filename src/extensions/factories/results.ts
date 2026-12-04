import { z } from "zod"
import { safePanelText } from "../../components/input-panel.js"
import { formatRelativeTime } from "../../components/relative-time.js"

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
	visit_index: z.number().int().positive().optional(),
	visit_count: z.number().int().positive().optional(),
	state: line,
	state_enum: z.string().optional(),
	answer: recordedAnswer.optional(),
})
const sha = line.optional()
const item = z.object({
	id: line.optional(),
	can_open: z.boolean().optional(),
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
	items: z.array(item),
})

export function shortId(id: string) {
	return id.slice(0, 8)
}

export function shortTime(value: string) {
	return formatRelativeTime(new Date(value))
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
		`Visit  ${visit.attempt}${visit.tries >= visit.attempt ? ` of ${visit.tries}` : ""}`,
	]
	if (visit.start_time) lines.push(`Started  ${shortTime(visit.start_time)}`)
	if (visit.end_time) lines.push(`Ended  ${shortTime(visit.end_time)}`)
	if (
		visit.answer &&
		visit.answer.decision !== "unspecified" &&
		!visit.items.some((i) => i.decision?.decision === visit.answer?.decision)
	)
		lines.push(`Decision  ${visit.answer.decision}`, ...answerAttribution(visit.answer))
	for (const i of visit.items) {
		const missingDecision =
			i.kind === "decision" && (!i.decision || i.decision.decision === "unspecified") && !visit.answer
		lines.push("", missingDecision ? "No decision recorded." : i.name || i.kind)
		if (i.produced_time) lines.push(`Recorded  ${shortTime(i.produced_time)}`)
		if (i.decision && i.decision.decision !== "unspecified") {
			lines.push(`Decision  ${i.decision.decision}`, ...answerAttribution(i.decision))
			if (visit.answer?.decision === i.decision.decision && visit.answer.note) lines.push(`Note  ${visit.answer.note}`)
		}
		const fact = (label: string, value: string | number | undefined) => {
			if (value !== undefined && value !== "") lines.push(`${label}  ${value}`)
		}
		const base = i.commit?.start_sha
		if (base) fact("Previous commit", shortId(base))
		const head = i.commit?.head_sha ?? i.checks?.head_sha ?? i.decision?.head_sha ?? i.link?.head_sha
		if (head) fact("Commit", shortId(head))
		fact("Steps", i.document?.steps)
		fact("Changed files", i.commit?.changed_files)
		if (i.commit?.paths_truncated) lines.push("Only some changed paths were recorded.")
		fact("Exit code", i.checks?.exit_code)
		fact("Checks", i.checks?.total)
		fact("Passed", i.checks?.passed)
		fact("Failed", i.checks?.failed)
		if (i.checks?.complete) lines.push("All checks reported.")
		fact("Verdict", i.review?.verdict)
		fact("Findings", i.review?.findings)
		fact("Request number", i.link?.request_number)
		fact("Merge status", i.link?.merge_status)
		fact("Stage state", i.stage_state)
		if (i.can_open && i.id) fact("Content ID", i.id)
		if (i.uri) lines.push(`Link  ${i.uri}`)
	}
	if (!visit.items.length) lines.push("No result items were recorded.")
	return lines
}
