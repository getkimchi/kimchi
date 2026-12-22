/**
 * Every fold rule of "collapse work" lives here, as one pure function over
 * transcript units. Render patches only ask for the role of their component,
 * so the rules can be read and tested without a TUI.
 */

import type { ThinkingPartInfo } from "./message-parts.js"

export type FoldMode = "all" | "tools"

/** `interrupted`: it never got a result and the agent is idle, so it will not finish. */
export type FoldToolUnit = {
	kind: "tool"
	ref: object
	key: string
	running: boolean
	failed: boolean
	interrupted: boolean
}

/**
 * `live`: its message is still streaming, so the user must see it.
 * `turnStart`: a user prompt, so the work after it is the current turn.
 * `decision`: a tool that waits for the user, so the work before it is done.
 * Thinking `collapsed`, `label`, `startedAt`, `endedAt`: see `ThinkingPartInfo`.
 */
export type FoldUnit =
	| ({ kind: "thinking"; ref: object; live: boolean } & Partial<ThinkingPartInfo>)
	| { kind: "text"; ref: object; live: boolean }
	| FoldToolUnit
	| { kind: "breaker"; ref: object; turnStart?: true; decision?: true }

export interface FoldSegment {
	/** Key of the first tool. Stable across renders, so row state survives. */
	key: string
	/** In transcript order: thinking, tools, and in "all" mode folded text. */
	members: FoldUnit[]
	tools: FoldToolUnit[]
	/** A tool runs, or the agent may still add work to this row. */
	inProgress: boolean
	failedCount: number
	interruptedCount: number
	open: boolean
	/**
	 * Quiet work only: the row holds collapsed thinking. `durationMs` sums the
	 * known durations; it is missing when none is known (after a resume).
	 * `startedAt`/`endedAt` span the known thinking, so the row time covers it.
	 */
	thought?: { durationMs?: number; startedAt?: number; endedAt?: number }
}

export type FoldRole =
	| { kind: "normal" }
	| { kind: "hidden" }
	/** Row header. `renderSelf`: also render the owner's own content below it. */
	| { kind: "row"; segment: FoldSegment; renderSelf: boolean }

export interface FoldMemberPlacement {
	readonly segment: FoldSegment
	readonly ownsFooter: boolean
}

export interface FoldPlan {
	/** Only segments that got a row. */
	segments: FoldSegment[]
	/** A row exists after the last user prompt. ctrl+o skips "open" without one. */
	hasCurrentTurnRow: boolean
	/** Unknown refs are `normal`. */
	roleOf(ref: object): FoldRole
	/** Only for parts that fold with a row, not for parts that always stay visible. */
	memberPlacementOf(ref: object): FoldMemberPlacement | undefined
}

/**
 * `quiet`: quiet work is on, so every tool run is a row and collapsed thinking
 * folds into rows. `turnActive`: the agent still works on the last turn.
 * `settledTool`: key of the newest row's last tool when the agent was last
 * idle. A run can start without a user prompt, and that row must stay finished.
 * `regularTui`: the TUI draws on the main screen, not fullscreen.
 */
export interface FoldOptions {
	quiet: boolean
	turnActive: boolean
	settledTool?: string
	regularTui?: boolean
}

export const DEFAULT_FOLD_OPTIONS: FoldOptions = { quiet: false, turnActive: false }

const NORMAL: FoldRole = { kind: "normal" }
const HIDDEN: FoldRole = { kind: "hidden" }

/**
 * Quiet work in "all" mode: the note that tells the user what the agent does
 * now. While a turn runs, that is its newest text, so a note never folds
 * moments after it appears. A turn that ended without an answer (Esc, an
 * error, a last tool) keeps its last note, so the user sees where it stopped.
 * The rule reads only the units, so a resumed session looks like a live one.
 */
function keptNoteIndexes(units: readonly FoldUnit[], mode: FoldMode, options: FoldOptions): Set<number> {
	const kept = new Set<number>()
	if (!options.quiet || mode !== "all") return kept
	let lastText = -1
	let lastTool = -1
	const closeTurn = (active: boolean) => {
		if (lastText >= 0 && (active || lastText < lastTool)) kept.add(lastText)
		lastText = -1
		lastTool = -1
	}
	units.forEach((unit, i) => {
		if (unit.kind === "breaker" && unit.turnStart) closeTurn(false)
		else if (unit.kind === "text") lastText = i
		else if (unit.kind === "tool") lastTool = i
	})
	closeTurn(options.turnActive)
	return kept
}

/**
 * In "all" mode, text folds when a tool comes before and after it with no
 * breaker between. Text that is still streaming or next to running work stays
 * visible: it is the live narration of what the agent does now.
 */
function foldableTextIndexes(units: readonly FoldUnit[], kept: ReadonlySet<number>): Set<number> {
	const foldable = new Set<number>()
	for (let i = 0; i < units.length; i++) {
		const unit = units[i]
		if (unit?.kind !== "text" || unit.live || kept.has(i)) continue
		const before = nearestTool(units, i, -1)
		if (!before || before.running) continue
		const after = nearestTool(units, i, 1)
		if (!after || after.running) continue
		foldable.add(i)
	}
	return foldable
}

function nearestTool(units: readonly FoldUnit[], from: number, step: 1 | -1): FoldToolUnit | undefined {
	for (let i = from + step; i >= 0 && i < units.length; i += step) {
		const unit = units[i]
		if (unit?.kind === "tool") return unit
		if (unit?.kind === "breaker") return undefined
	}
	return undefined
}

function splitSegments(units: readonly FoldUnit[], mode: FoldMode, kept: ReadonlySet<number>): FoldUnit[][] {
	const foldable = mode === "all" ? foldableTextIndexes(units, kept) : new Set<number>()
	const groups: FoldUnit[][] = []
	let current: FoldUnit[] = []
	const close = () => {
		if (current.length > 0) groups.push(current)
		current = []
	}
	units.forEach((unit, i) => {
		// A kept note stays in its segment, so the turn keeps one row and the
		// row does not join and jump when the note folds later.
		if (unit.kind === "breaker" || (unit.kind === "text" && !foldable.has(i) && !kept.has(i))) {
			close()
			return
		}
		current.push(unit)
	})
	close()
	return groups
}

function isCollapsedThinking(unit: FoldUnit): boolean {
	return unit.kind === "thinking" && unit.collapsed === true
}

/** Thinking text the user shows (ctrl+t), or an untagged part: anything but the one-line label. */
function isShownThinking(unit: FoldUnit): boolean {
	return unit.kind === "thinking" && unit.collapsed !== true
}

/**
 * Work the user is watching happen now: it never hides behind a row. Quiet
 * work shows tool progress in the row only, because a block that shows while
 * the tool runs and folds when it ends reads as a flash. A collapsed
 * label is settled there too, so neither counts as live.
 */
function isLive(unit: FoldUnit, quiet: boolean): boolean {
	if (unit.kind === "tool") return !quiet && unit.running
	if (unit.kind === "breaker") return false
	if (quiet && isCollapsedThinking(unit)) return false
	return unit.live
}

/** Without quiet work, one tool reads better classic, and all-running work has nothing to sum up. */
function earnsRow(tools: readonly FoldToolUnit[], quiet: boolean): boolean {
	if (quiet) return tools.length > 0
	return tools.length >= 2 && !tools.every((tool) => tool.running)
}

interface LeadingUnits {
	attached: Array<{ unit: FoldUnit; segment: FoldSegment }>
	/** Collapsed thinking with no row to join. */
	orphans: number[]
}

/**
 * Quiet work: units outside every row join the row of the next tool, unless a
 * breaker comes first. That is collapsed thinking anywhere, and in "all" mode
 * the note before a turn's first tool, unless it is the kept note.
 */
function attachLeadingUnits(
	units: readonly FoldUnit[],
	mode: FoldMode,
	segmentOfTool: ReadonlyMap<object, FoldSegment>,
	isRowMember: (ref: object) => boolean,
	kept: ReadonlySet<number>,
): LeadingUnits {
	const attached: LeadingUnits["attached"] = []
	const orphans: number[] = []
	let pending: Array<{ unit: FoldUnit; index: number }> = []
	let toolSinceBreaker = false
	const orphanPending = () => {
		for (const { unit, index } of pending) if (unit.kind === "thinking") orphans.push(index)
		pending = []
	}
	units.forEach((unit, index) => {
		if (unit.kind === "breaker") {
			orphanPending()
			toolSinceBreaker = false
			return
		}
		if (unit.kind === "tool") {
			const segment = segmentOfTool.get(unit.ref)
			if (segment) for (const { unit: leading } of pending) attached.push({ unit: leading, segment })
			else orphanPending()
			pending = []
			toolSinceBreaker = true
			return
		}
		if (isRowMember(unit.ref)) return
		if (isCollapsedThinking(unit)) pending.push({ unit, index })
		else if (mode === "all" && unit.kind === "text" && !toolSinceBreaker && !unit.live && !kept.has(index)) {
			pending.push({ unit, index })
		}
	})
	orphanPending()
	return { attached, orphans }
}

function thoughtOf(units: readonly FoldUnit[]): FoldSegment["thought"] {
	let found = false
	const thought: NonNullable<FoldSegment["thought"]> = {}
	for (const unit of units) {
		if (unit.kind !== "thinking" || !unit.collapsed) continue
		found = true
		const { startedAt, endedAt } = unit
		if (!unit.label || startedAt === undefined || endedAt === undefined) continue
		thought.durationMs = (thought.durationMs ?? 0) + (unit.durationMs ?? endedAt - startedAt)
		thought.startedAt = Math.min(thought.startedAt ?? startedAt, startedAt)
		thought.endedAt = Math.max(thought.endedAt ?? endedAt, endedAt)
	}
	return found ? thought : undefined
}

/**
 * Between two tools nothing runs, but the work goes on. So the newest row of
 * the current turn counts as working until the run ends or waits for the user.
 */
function newestRowStillWorks(
	units: readonly FoldUnit[],
	newest: FoldSegment,
	mode: FoldMode,
	options: FoldOptions,
): boolean {
	const lastTool = newest.tools.at(-1)
	if (!options.turnActive || !lastTool || lastTool.key === options.settledTool) return false
	// Tall content under the row pushes it off the main screen. Each change of a
	// line up there makes pi-tui redraw everything and clear the scrollback.
	if (options.regularTui && newest.open) return false
	const after = units.slice(units.indexOf(lastTool) + 1)
	let brokenOff = false
	return !after.some((unit) => {
		if (unit.kind === "breaker") {
			brokenOff = true
			return options.regularTui || unit.turnStart || unit.decision
		}
		// A tool with no row of its own: in "all" mode it joins this row later, in
		// "tools" mode or after a breaker never, so its time must not count here.
		if (unit.kind === "tool") return brokenOff || mode === "tools"
		return options.regularTui && (unit.kind === "text" || isShownThinking(unit))
	})
}

export function planFold(
	units: readonly FoldUnit[],
	mode: FoldMode,
	isRowOpen: (key: string) => boolean,
	options: FoldOptions = DEFAULT_FOLD_OPTIONS,
): FoldPlan {
	const roles = new Map<object, FoldRole>()
	const segments: FoldSegment[] = []
	const segmentOfTool = new Map<object, FoldSegment>()
	const memberPlacements = new Map<object, FoldMemberPlacement>()

	const kept = keptNoteIndexes(units, mode, options)
	const keptRefs = new Set([...kept].map((index) => units[index]?.ref))
	for (const members of splitSegments(units, mode, kept)) {
		const tools = members.filter((m): m is FoldToolUnit => m.kind === "tool")
		const first = tools[0]
		if (!first || !earnsRow(tools, options.quiet)) continue

		const open = isRowOpen(first.key)
		const segment: FoldSegment = {
			key: first.key,
			members,
			tools,
			inProgress: tools.some((tool) => tool.running),
			failedCount: tools.filter((tool) => tool.failed).length,
			interruptedCount: tools.filter((tool) => tool.interrupted).length,
			open,
		}
		segments.push(segment)
		for (const tool of tools) segmentOfTool.set(tool.ref, segment)

		// Quiet work makes even one tool a row, so thinking the user chose to
		// see (ctrl+t) and the kept note must stay visible in place.
		const visible = members.filter((member) => keptRefs.has(member.ref) || (options.quiet && isShownThinking(member)))
		const candidates = members.filter((member) => !visible.includes(member))
		// A message draws its row below its own visible parts. With a kept note
		// before the first tool, a thinking owner would draw the row above the
		// thinking it hides, so the first tool owns the row.
		const noteLeads = members.slice(0, members.indexOf(first)).some((member) => keptRefs.has(member.ref))
		const owner = noteLeads ? first : candidates[0]
		if (!owner) continue
		const rest = candidates.filter((member) => member !== owner)
		roles.set(owner.ref, { kind: "row", segment, renderSelf: open || isLive(owner, options.quiet) })
		for (const member of rest) roles.set(member.ref, open || isLive(member, options.quiet) ? NORMAL : HIDDEN)
		for (const member of visible) roles.set(member.ref, NORMAL)

		// Visible and live parts stay on screen when the row folds, so they do not
		// make the row longer. The regular TUI gets no mouse clicks, so it has no footer.
		const measured = candidates.filter((member) => !isLive(member, options.quiet))
		const footerOwner = open && !options.regularTui ? measured.at(-1) : undefined
		for (const member of measured) {
			memberPlacements.set(member.ref, { segment, ownsFooter: member === footerOwner })
		}
	}

	const newest = segments.at(-1)
	if (newest && newestRowStillWorks(units, newest, mode, options)) newest.inProgress = true

	// Rows of earlier turns are often far up in scrollback, where an "open"
	// step would change nothing the user can see.
	const turnStart = units.findLastIndex((unit) => unit.kind === "breaker" && unit.turnStart === true)
	const currentTurn = new Set(units.slice(turnStart + 1).map((unit) => unit.ref))

	if (options.quiet) {
		const inActiveTurn = (index: number) => options.turnActive && index > turnStart
		const { attached, orphans } = attachLeadingUnits(units, mode, segmentOfTool, (ref) => roles.has(ref), kept)
		for (const { unit, segment } of attached) roles.set(unit.ref, segment.open ? NORMAL : HIDDEN)
		// A label that shows during the turn and then folds would flicker; with no
		// row to join it shows once the turn ends.
		for (const index of orphans) {
			const unit = units[index]
			if (unit) roles.set(unit.ref, inActiveTurn(index) ? HIDDEN : NORMAL)
		}
		const attachedTo = new Map<FoldSegment, FoldUnit[]>()
		for (const { unit, segment } of attached) attachedTo.set(segment, [...(attachedTo.get(segment) ?? []), unit])
		for (const segment of segments) {
			const thought = thoughtOf([...segment.members, ...(attachedTo.get(segment) ?? [])])
			if (thought) segment.thought = thought
		}
	}

	return {
		segments,
		hasCurrentTurnRow: segments.some((segment) => segment.tools.some((tool) => currentTurn.has(tool.ref))),
		roleOf: (ref) => roles.get(ref) ?? NORMAL,
		memberPlacementOf: (ref) => memberPlacements.get(ref),
	}
}
