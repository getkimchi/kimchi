import type { Theme } from "@earendil-works/pi-coding-agent"
import { type Input, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { safePanelText } from "../../components/input-panel.js"
import type { Action, Detail } from "./client.js"
import { evidence, statusCell, stopExplanationLine } from "./overview.js"
import { answerAttribution, shortId, shortTime } from "./results.js"

export const actions = { approve: ["a", "Approve"], decline: ["d", "Decline"], restart: ["r", "Restart"] } as const
export function offered(d: Detail) {
	if (d.readOnly) return []
	return d.allowed_actions.filter(({ action }) => (action === "restart" ? !d.successor_run_id : d.pending_approval))
}
export function checkLines(theme: Theme, d: Detail, width: number) {
	return (d.pending_approval?.checks?.items ?? []).flatMap((c) => [
		`${c.name} · ${c.state}`,
		...(c.uri ? wrapTextWithAnsi(c.uri, Math.max(1, width - 2)).map((l) => theme.fg("muted", `  ${l}`)) : []),
	])
}
export function historyLines(d: Detail) {
	return (d.history ?? []).slice(0, 5).flatMap((e) => {
		const stopDetail = e.stop ? stopExplanationLine(e.stop) : undefined
		return [
			[e.occur_time && shortTime(e.occur_time), e.stage, e.sentence, e.head_sha && shortId(e.head_sha)]
				.filter(Boolean)
				.join("  ·  "),
			...(e.answer ? answerAttribution(e.answer) : []),
			...(stopDetail ? [stopDetail] : []),
		]
	})
}
export function confirmation(
	theme: Theme,
	d: Detail,
	action: Action,
	note: string,
	editor: Input | undefined,
	inner: number,
	height: number,
	page: (lines: string[], room: number) => { lines: string[]; atEnd: boolean },
) {
	const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
	const title = wrap([
		theme.bold(`${actions[action][1]} ${d.task}?`),
		`Run  ${shortId(safePanelText(d.id).replaceAll("\n", " "))}`,
	])
	const position = `Stage  ${d.stage || "—"}     Status  ${statusCell(theme, d)}`
	const next = d.allowed_actions.find((offer) => offer.action === action)?.next_stage
	const { situation, facts } = evidence(theme, d)
	const body = [
		position,
		...(d.pending_approval?.stage === d.stage ? [] : situation),
		...facts,
		...checkLines(theme, d, inner),
	]
	if (action === "restart") body.push("Start a new run from the beginning. This run stays in history.")
	if (next && !note && !editor) body.push(`Next stage  ${next}`)
	if (note && !editor) body.push(`Note  ${note}`)
	const shortcuts = (send: boolean) =>
		wrap([
			...(action === "approve" ? [] : ["e  Edit optional note"]),
			`${send ? "y  Send once" : "PgDn  Review"}     n / Esc  Cancel`,
		])
	const keys = editor ? [...editor.render(inner), ...wrap(["Enter  Keep note     Esc  Discard edit"])] : shortcuts(true)
	const room = height - title.length - keys.length - 2

	if (inner < 8 || room < 2) return { lines: ["Resize to confirm.", "Esc  Cancel"], visible: false }
	const visible = page(wrap(body), room)
	// A buffered y cannot confirm evidence or an edited note that has not been shown.
	const visibleToPerson = !editor && visible.atEnd
	return {
		visible: visibleToPerson,
		lines: [...title, ...visible.lines, ...(editor || visibleToPerson ? keys : shortcuts(false))],
	}
}
