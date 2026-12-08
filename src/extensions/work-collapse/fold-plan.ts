/**
 * Every fold rule of "collapse work" lives here, as one pure function over
 * transcript units. Render patches only ask for the role of their component,
 * so the rules can be read and tested without a TUI.
 */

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
 */
export type FoldUnit =
	| { kind: "thinking"; ref: object; live: boolean }
	| { kind: "text"; ref: object; live: boolean }
	| FoldToolUnit
	| { kind: "breaker"; ref: object; turnStart?: true }

export interface FoldSegment {
	/** Key of the first tool. Stable across renders, so row state survives. */
	key: string
	/** In transcript order: thinking, tools, and in "all" mode folded text. */
	members: FoldUnit[]
	tools: FoldToolUnit[]
	inProgress: boolean
	failedCount: number
	interruptedCount: number
	open: boolean
}

export type FoldRole =
	| { kind: "normal" }
	| { kind: "hidden" }
	/** Row header. `renderSelf`: also render the owner's own content below it. */
	| { kind: "row"; segment: FoldSegment; renderSelf: boolean }

export interface FoldPlan {
	/** Only segments that got a row. */
	segments: FoldSegment[]
	/** A row exists after the last user prompt. ctrl+o skips "open" without one. */
	hasCurrentTurnRow: boolean
	/** Unknown refs are `normal`. */
	roleOf(ref: object): FoldRole
}

const NORMAL: FoldRole = { kind: "normal" }
const HIDDEN: FoldRole = { kind: "hidden" }

/**
 * In "all" mode, text folds when a tool comes before and after it with no
 * breaker between. Text that is still streaming or next to running work stays
 * visible: it is the live narration of what the agent does now.
 */
function foldableTextIndexes(units: readonly FoldUnit[]): Set<number> {
	const foldable = new Set<number>()
	for (let i = 0; i < units.length; i++) {
		const unit = units[i]
		if (unit?.kind !== "text" || unit.live) continue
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

function splitSegments(units: readonly FoldUnit[], mode: FoldMode): FoldUnit[][] {
	const foldable = mode === "all" ? foldableTextIndexes(units) : new Set<number>()
	const groups: FoldUnit[][] = []
	let current: FoldUnit[] = []
	const close = () => {
		if (current.length > 0) groups.push(current)
		current = []
	}
	units.forEach((unit, i) => {
		if (unit.kind === "breaker" || (unit.kind === "text" && !foldable.has(i))) {
			close()
			return
		}
		current.push(unit)
	})
	close()
	return groups
}

/** Work the user is watching happen now: it never hides behind a row. */
function isLive(unit: FoldUnit): boolean {
	if (unit.kind === "tool") return unit.running
	if (unit.kind === "breaker") return false
	return unit.live
}

export function planFold(units: readonly FoldUnit[], mode: FoldMode, isRowOpen: (key: string) => boolean): FoldPlan {
	const roles = new Map<object, FoldRole>()
	const segments: FoldSegment[] = []

	for (const members of splitSegments(units, mode)) {
		const tools = members.filter((m): m is FoldToolUnit => m.kind === "tool")
		const first = tools[0]
		// One tool reads better classic (it names the file or command). With
		// every tool still running there is nothing finished to sum up yet.
		if (!first || tools.length < 2 || tools.every((tool) => tool.running)) continue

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

		const [owner, ...rest] = members
		if (!owner) continue
		roles.set(owner.ref, { kind: "row", segment, renderSelf: open || isLive(owner) })
		for (const member of rest) roles.set(member.ref, open || isLive(member) ? NORMAL : HIDDEN)
	}

	// Rows of earlier turns are often far up in scrollback, where an "open"
	// step would change nothing the user can see.
	const turnStart = units.findLastIndex((unit) => unit.kind === "breaker" && unit.turnStart === true)
	const currentTurn = new Set(units.slice(turnStart + 1).map((unit) => unit.ref))

	return {
		segments,
		hasCurrentTurnRow: segments.some((segment) => segment.tools.some((tool) => currentTurn.has(tool.ref))),
		roleOf: (ref) => roles.get(ref) ?? NORMAL,
	}
}
