import { safePanelText } from "../../components/input-panel.js"
import { formatRelativeTime } from "../../components/relative-time.js"

export function cleanLine(value: unknown): string {
	return typeof value === "string" ? safePanelText(value).replaceAll("\n", " ") : ""
}

export function statusLabel(status: string, count = 1): string {
	if (status === "waiting-for-approval") return count === 1 ? "needs approval" : "need approval"
	if (status === "needs-answer") return count === 1 ? "needs answer" : "need answer"
	return status.replaceAll("-", " ")
}

export interface RecordedAnswer {
	decision: string
	answered_by?: string
	answer_time?: string
	note?: string
}

export interface Attempt {
	stage: string
	attempt: number
	visit_count?: number
	state: string
	start_time?: string
	end_time?: string
	summary?: string
	answer?: RecordedAnswer
}

export interface VisitItem {
	name: string
	kind: string
	produced_time?: string
	uri?: string
	document?: { steps?: number }
	commit?: { start_sha?: string; head_sha?: string; changed_files?: number; paths_truncated?: boolean }
	checks?: {
		head_sha?: string
		exit_code?: number
		complete?: boolean
		total?: number
		passed?: number
		failed?: number
	}
	review?: { verdict?: string; findings?: number }
	decision?: RecordedAnswer & { head_sha?: string }
	link?: { head_sha?: string; request_number?: number; merge_status?: string }
	stage_state?: string
}

export interface VisitResult extends Attempt {
	tries: number
	items: VisitItem[]
}

export function shortId(id: string) {
	return id.slice(0, 8)
}

export function shortTime(value: string) {
	return formatRelativeTime(new Date(value))
}

export function answerAttribution(answer: RecordedAnswer) {
	const lines: string[] = []
	if (answer.answered_by) lines.push(`Answered by  ${answer.answered_by}`)
	if (answer.answer_time) lines.push(`Answered at  ${shortTime(answer.answer_time)}`)
	if (answer.note) lines.push(`Note  ${answer.note}`)
	return lines
}

export function visitLines(visit: VisitResult) {
	const lines = [
		`Stage  ${visit.stage}     Status  ${statusLabel(visit.state)}`,
		`Visit  ${visit.attempt}${visit.tries >= visit.attempt ? ` of ${visit.tries}` : ""}`,
	]
	if (visit.start_time) lines.push(`Started  ${shortTime(visit.start_time)}`)
	if (visit.end_time) lines.push(`Ended  ${shortTime(visit.end_time)}`)
	if (visit.summary) lines.push(`Summary  ${visit.summary}`)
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
		if (i.stage_state) fact("Stage state", statusLabel(i.stage_state))
		if (i.uri) lines.push(`Link  ${i.uri}`)
	}
	if (!visit.items.length) lines.push("No result items were recorded.")
	return lines
}
