import type { Theme } from "@earendil-works/pi-coding-agent"
import { type Input, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui"
import { safePanelText } from "../../components/input-panel.js"
import { formatRelativeTime } from "../../components/relative-time.js"
import type {
	Action,
	CoordinationDecision,
	CoordinationRequest,
	Detail,
	FactoryCatalog,
	Run,
	RuntimeConfig,
} from "./client.js"
import { evidence, primaryRequest, statusCell, stopExplanationLine } from "./overview.js"
import { answerAttribution, shortId, shortTime } from "./results.js"

export const actions = {
	approve: ["a", "Approve"],
	decline: ["d", "Decline"],
	restart: ["r", "Restart"],
	continue: ["c", "Continue"],
} as const
export const coordinationActions = {
	approve: ["a", "Approve repo"],
	decline: ["d", "Decline repo"],
} as const

export type ActionOffer =
	| { kind: "run"; action: Action; next_stage?: string; stages?: string[] }
	| { kind: "coordination"; action: CoordinationDecision; request: CoordinationRequest }

export function offerKey(offer: ActionOffer): "a" | "d" | "r" | "c" {
	return offer.kind === "run" ? actions[offer.action][0] : coordinationActions[offer.action][0]
}

export function offerLabel(offer: ActionOffer): string {
	return offer.kind === "run" ? actions[offer.action][1] : coordinationActions[offer.action][1]
}

function knownOperation(req: CoordinationRequest) {
	return !req.operation || req.operation === "add" || req.operation === "move"
}

export function offered(d: Detail): ActionOffer[] {
	if (d.readOnly) return []
	const runOffers: ActionOffer[] = d.allowed_actions
		.filter(({ action }) =>
			action === "restart" || action === "continue" ? !d.successor_run_id : Boolean(d.pending_approval),
		)
		.map((offer) => ({ kind: "run" as const, ...offer }))
		.sort((a, b) => Number(b.action === "continue") - Number(a.action === "continue"))
	if (!d.pending_approval) {
		const req = primaryRequest(d)
		if (req?.id && req.allowed_responses.length > 0 && knownOperation(req)) {
			for (const response of req.allowed_responses) {
				runOffers.push({ kind: "coordination", action: response, request: req })
			}
		}
	}
	return runOffers
}

// Checks use "c" unless an offered action (Continue) already has it.
export function checksKey(d: Detail): "c" | "x" {
	return offered(d).some((offer) => offerKey(offer) === "c") ? "x" : "c"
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

export function coordinationLines(d: Detail) {
	return [...(d.coordination_events ?? [])]
		.reverse()
		.slice(0, 20)
		.flatMap((e) => {
			const head = [e.occur_time && shortTime(e.occur_time), e.actor, e.kind.replaceAll("-", " "), e.summary]
				.filter(Boolean)
				.join("  ·  ")
			return [
				head,
				...(e.mentions?.length ? [`  Mentions  ${e.mentions.join(", ")}`] : []),
				...(e.hint ? [`  Hint  ${e.hint}`] : []),
			]
		})
}

export function confirmation(
	theme: Theme,
	d: Detail,
	actionOrOffer: Action | ActionOffer,
	note: string,
	editor: Input | undefined,
	inner: number,
	height: number,
	page: (lines: string[], room: number) => { lines: string[]; atEnd: boolean },
	runs: Run[] = [],
) {
	const offer: ActionOffer =
		typeof actionOrOffer === "string"
			? {
					kind: "run",
					action: actionOrOffer,
					...d.allowed_actions.find((item) => item.action === actionOrOffer),
				}
			: actionOrOffer
	const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
	const isCoord = offer.kind === "coordination"
	const req = isCoord ? offer.request : undefined
	const askingRun =
		req?.requesting_run_id && req.requesting_run_id !== d.id
			? (d.child_runs?.find((c) => c.id === req.requesting_run_id) ?? runs.find((r) => r.id === req.requesting_run_id))
			: isCoord
				? d
				: undefined
	const displayRun = isCoord ? askingRun : d
	const targetRunId = isCoord ? (askingRun?.id ?? req?.requesting_run_id ?? d.id) : d.id
	const headerText = isCoord
		? `${coordinationActions[offer.action][1]} ${offer.request.repository}?`
		: `${actions[offer.action][1]} ${d.task}?`
	const title = wrap([theme.bold(headerText), `Run  ${shortId(safePanelText(targetRunId).replaceAll("\n", " "))}`])
	const position = `Stage  ${displayRun?.stage || "—"}     Status  ${statusCell(theme, displayRun ?? d)}`
	const body = [position]
	if (offer.kind === "coordination") {
		const req = offer.request
		const flowLabel =
			askingRun?.repository ||
			(askingRun?.flow && askingRun.flow !== "triage" ? askingRun.flow : "") ||
			askingRun?.task ||
			shortId(req.requesting_run_id || d.id)
		const opText = req.operation === "move" ? `Move work to ${req.repository}` : `Add repository ${req.repository}`
		body.push(`Asking flow  ${flowLabel}`, `Operation  ${opText}`)
		if (req.reason) body.push(`Reason  “${req.reason}”`)
		body.push(
			offer.action === "approve"
				? req.operation === "move"
					? `Work moves to ${req.repository}. ${flowLabel} stops.`
					: `Starts a new flow in ${req.repository}. ${flowLabel} continues.`
				: `${flowLabel} continues${askingRun?.stage ? ` at ${askingRun.stage}` : ""} with your note.`,
		)
	} else {
		const { situation, facts } = evidence(theme, d)
		body.push(...(d.pending_approval?.stage === d.stage ? [] : situation), ...facts, ...checkLines(theme, d, inner))
		if (offer.action === "restart") body.push("Start a new run from the beginning. This run stays in history.")
		if (offer.action === "continue") {
			body.push(`Start a new run at ${offer.next_stage}, keeping the work done so far? This run stays in history.`)
			if (offer.stages && offer.stages.length > 1) {
				body.push(...offer.stages.map((stage) => `${stage === offer.next_stage ? "›" : " "} ${stage}`))
			}
		}
		const next = offer.next_stage
		if (next && offer.action !== "continue" && !note && !editor) body.push(`Next stage  ${next}`)
	}
	if (note && !editor) body.push(`Note  ${note}`)
	const allowNote = isCoord || offer.action !== "approve"
	const shortcuts = (send: boolean) =>
		wrap([
			...(!isCoord && (offer.stages?.length ?? 0) > 1 ? ["↑/↓  Choose stage"] : []),
			...(allowNote ? ["e  Edit optional note"] : []),
			`${send ? "y  Send once" : "PgDn  Review"}     n / Esc  Cancel`,
		])
	const keys = editor
		? ["", ...editor.render(inner), ...wrap(["Enter  Keep note     Esc  Discard edit"])]
		: ["", ...shortcuts(true)]
	const room = height - title.length - keys.length - 3

	if (inner < 8 || room < 2) return { lines: ["Resize to confirm.", "Esc  Cancel"], visible: false }
	const visible = page(wrap(body), room)
	// A buffered y cannot confirm evidence or an edited note that has not been shown.
	const visibleToPerson = !editor && visible.atEnd
	return {
		visible: visibleToPerson,
		lines: [...title, "", ...visible.lines, ...(editor || visibleToPerson ? keys : ["", ...shortcuts(false)])],
	}
}

export function catalogView(
	theme: Theme,
	inner: number,
	height: number,
	state: {
		catalog?: FactoryCatalog
		config?: RuntimeConfig
		selected: number
		loading: string
		problem: string
	},
	page: (lines: string[], room: number) => string[],
) {
	const fg = (color: Parameters<Theme["fg"]>[0], text: string) => theme.fg(color, text)
	const wrap = (lines: string[]) => lines.flatMap((line) => wrapTextWithAnsi(line, inner))
	const { catalog, config, selected, loading, problem } = state
	const content: string[] = []
	if (loading && !catalog) {
		content.push(fg("muted", "Reading factories catalog…"))
	} else if (problem && !catalog) {
		content.push(...wrap([fg("error", problem)]))
	} else if (catalog && !catalog.available) {
		content.push(...wrap([fg("muted", "Factories catalog is unavailable on this server.")]))
	} else if (catalog) {
		const factories = catalog.factories
		const statusBits: string[] = []
		if (catalog.stale)
			statusBits.push(fg("warning", catalog.last_error ? `Catalog stale: ${catalog.last_error}` : "Catalog stale"))
		if (catalog.attention?.reason) statusBits.push(fg("error", catalog.attention.reason))
		if (statusBits.length) content.push(...wrap([statusBits.join(" · ")]))
		content.push(fg("muted", `${factories.length} ${factories.length === 1 ? "factory" : "factories"}`), "")
		if (factories.length) {
			const now = new Date()
			const gap = inner >= 90 ? "   " : "  "
			const header = ["Factory", "Sources", "Needs", "Run", "Updated"]
			const rows = factories.map((f) => [
				f.alias,
				f.sources.join(", ") || "—",
				f.counts ? String(f.counts.needs_attention) : "—",
				f.counts ? String(f.counts.running) : "—",
				f.latest_activity_time ? formatRelativeTime(new Date(f.latest_activity_time), now) : "—",
			])
			const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => visibleWidth(r[i]))))
			const fixed = widths[2] + widths[3] + widths[4]
			const free = Math.max(2, inner - 2 - gap.length * 4 - fixed)
			const flex = [Math.min(widths[0], free), Math.min(widths[1], free)]
			let used = flex[0] + flex[1]
			while (used > free) {
				if (flex[1] >= flex[0] && flex[1] > 1) flex[1]--
				else flex[0]--
				used--
			}
			const extra = Math.max(0, free - used)
			const factoryExtra = Math.floor(extra * 0.45)
			widths[0] = flex[0] + factoryExtra
			widths[1] = flex[1] + (extra - factoryExtra)
			const cellRow = (vals: string[], active = false) =>
				vals
					.map((v, i) => {
						const styled =
							i === 0 && active
								? theme.bold(v)
								: i === 2 && Number(v) > 0
									? fg("error", v)
									: i === 3 && Number(v) > 0
										? fg("warning", v)
										: v
						return truncateToWidth(styled, widths[i], "…", i < 4)
					})
					.join(gap)
			content.push(fg("muted", `  ${cellRow(header)}`))
			const rowRoom = Math.max(1, Math.min(factories.length, Math.max(3, Math.floor(height / 3))))
			const start = Math.max(0, Math.min(selected - Math.floor(rowRoom / 2), factories.length - rowRoom))
			for (const [offset, row] of rows.slice(start, start + rowRoom).entries()) {
				const idx = start + offset
				const active = idx === selected
				content.push((active ? fg("accent", "› ") : "  ") + cellRow(row, active))
			}
			const chosen = factories[Math.min(selected, factories.length - 1)]
			if (chosen) {
				content.push("", fg("borderMuted", "─".repeat(inner)))
				const detailLines: string[] = [
					chosen.name !== chosen.alias
						? `${theme.bold(chosen.name)}  ${fg("muted", chosen.alias)}`
						: theme.bold(chosen.alias),
				]
				if (chosen.description) detailLines.push(chosen.description)
				if (chosen.attention?.reason) detailLines.push(fg("error", `Attention  ${chosen.attention.reason}`))
				if (chosen.repositories.length) detailLines.push(`${fg("muted", "Repos")}  ${chosen.repositories.join(", ")}`)
				if (chosen.pipelines.length) detailLines.push(`${fg("muted", "Flows")}  ${chosen.pipelines.join(", ")}`)
				content.push(...wrap(detailLines))
			}
		} else {
			content.push("  No factories configured.")
		}
	}
	const settingsLines: string[] = []
	if (config?.available) {
		const scope = config.repository_scope ?? "factory"
		const writes =
			config.ticket_writes_permitted === false
				? "off (policy)"
				: config.write_to_tickets
					? config.tracker_credentials_configured === false
						? "on (credentials missing)"
						: "on"
					: "off"
		settingsLines.push(
			`${fg("muted", "Settings")}  scope: ${scope}   ·   ticket writes: ${writes}`,
			`${fg("muted", "Models")}  coordinator: ${config.coordinator_model || "default"}   ·   watchdog: ${config.watchdog_model || "default"}`,
		)
		if (config.documentation_sources.length) {
			settingsLines.push(
				`${fg("muted", "Docs")}  ${config.documentation_sources.map((s) => s.name || shortId(s.id)).join(", ")}`,
			)
		}
	} else if (config && !config.available) {
		settingsLines.push(fg("muted", "Runtime settings unavailable on this server."))
	}
	if (problem && catalog) settingsLines.push(fg("error", problem))
	if (loading && catalog) settingsLines.push(fg("muted", loading))
	const wrappedSettings = wrap(settingsLines)
	const room = Math.max(2, height - 5 - wrappedSettings.length)
	const paged = page(content, room)
	return [
		...paged,
		...(wrappedSettings.length ? ["", fg("borderMuted", "─".repeat(inner)), ...wrappedSettings] : []),
		"",
		fg("dim", "↑ ↓  Select     Tab / ←  Runs     Ctrl+R  Refresh     Esc  Close"),
	]
}
