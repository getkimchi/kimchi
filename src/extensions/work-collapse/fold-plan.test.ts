import { describe, expect, it } from "vitest"
import {
	DEFAULT_FOLD_OPTIONS,
	type FoldMode,
	type FoldOptions,
	type FoldPlan,
	type FoldUnit,
	planFold,
} from "./fold-plan.js"

// Tiny fixture builders. Each unit's ref is a fresh object with a readable name.
type Opts = { running?: boolean; failed?: boolean; interrupted?: boolean }
const t = (id: string, opts: Opts = {}): FoldUnit => ({
	kind: "tool",
	ref: { id },
	key: id,
	running: opts.running === true,
	failed: opts.failed === true,
	interrupted: opts.interrupted === true,
})
const x = (id = "x", live = false): FoldUnit => ({ kind: "text", ref: { id }, live })
const th = (id = "th", live = false): FoldUnit => ({ kind: "thinking", ref: { id }, live })
const br = (id = "br"): FoldUnit => ({ kind: "breaker", ref: { id } })
const user = (id = "user"): FoldUnit => ({ kind: "breaker", ref: { id }, turnStart: true })

const decision = (id = "dec"): FoldUnit => ({ kind: "breaker", ref: { id }, decision: true })

const closed = () => false

/** Role summary by unit id: "row", "row+self", "hidden" or "normal". */
function roles(units: FoldUnit[], plan: FoldPlan): Record<string, string> {
	const out: Record<string, string> = {}
	for (const unit of units) {
		const role = plan.roleOf(unit.ref)
		const id = (unit.ref as { id: string }).id
		out[id] = role.kind === "row" ? (role.renderSelf ? "row+self" : "row") : role.kind
	}
	return out
}

const ids = (units: readonly FoldUnit[]) => units.map((u) => (u.ref as { id: string }).id)

function plan(units: FoldUnit[], mode: FoldMode = "tools", isOpen: (key: string) => boolean = closed) {
	return planFold(units, mode, isOpen)
}

function typicalTurn(): FoldUnit[] {
	return [th("th1"), x("x1"), t("A"), t("B"), t("C"), th("th2"), x("x2"), t("D"), t("E"), th("th3"), x("x3")]
}

describe("planFold", () => {
	it("folds a tools-only run into one row at its first tool", () => {
		const units = [t("A"), t("B"), t("C")]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", C: "hidden" })
		expect(p.segments).toHaveLength(1)
		expect(ids(p.segments[0]?.tools ?? [])).toEqual(["A", "B", "C"])
		expect(p.segments[0]?.key).toBe("A")
		expect(p.segments[0]?.inProgress).toBe(false)
		expect(p.segments[0]?.failedCount).toBe(0)
	})

	it("splits a typical turn at text in tools mode and folds later thinking into rows", () => {
		const units = typicalTurn()
		const p = plan(units, "tools")
		expect(roles(units, p)).toEqual({
			th1: "normal",
			x1: "normal",
			A: "row",
			B: "hidden",
			C: "hidden",
			th2: "hidden",
			x2: "normal",
			D: "row",
			E: "hidden",
			th3: "hidden",
			x3: "normal",
		})
		expect(p.segments.map((s) => ids(s.members))).toEqual([
			["A", "B", "C", "th2"],
			["D", "E", "th3"],
		])
	})

	it("folds interstitial text in all mode so the turn becomes one row", () => {
		const units = typicalTurn()
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({
			th1: "normal",
			x1: "normal",
			A: "row",
			B: "hidden",
			C: "hidden",
			th2: "hidden",
			x2: "hidden",
			D: "hidden",
			E: "hidden",
			th3: "hidden",
			x3: "normal",
		})
		expect(p.segments).toHaveLength(1)
		expect(ids(p.segments[0]?.members ?? [])).toEqual(["A", "B", "C", "th2", "x2", "D", "E", "th3"])
	})

	it("puts the thinking of a message without text first in the row", () => {
		const units = [th("th"), t("A"), t("B")]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ th: "row", A: "hidden", B: "hidden" })
		expect(p.segments[0]?.key).toBe("A")
	})

	it("keeps a one-tool segment classic", () => {
		const units = [x("x1"), t("A"), x("x2")]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ x1: "normal", A: "normal", x2: "normal" })
		expect(p.segments).toEqual([])
	})

	it("keeps a thinking-only segment classic", () => {
		const units = [x("x1"), th("th"), x("x2")]
		expect(roles(units, plan(units))).toEqual({ x1: "normal", th: "normal", x2: "normal" })
	})

	it("splits a run at a breaker in all mode", () => {
		const units = [t("A"), t("B"), br("br"), t("C"), t("D")]
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", br: "normal", C: "row", D: "hidden" })
		expect(p.segments).toHaveLength(2)
	})

	it("does not fold text across a breaker in all mode", () => {
		const units = [t("A"), t("B"), x("x"), br("br"), t("C"), t("D")]
		const p = plan(units, "all")
		expect(roles(units, p).x).toBe("normal")
	})

	it("counts a failed tool and hides it while folded", () => {
		const units = [t("A"), t("B", { failed: true }), t("C")]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", C: "hidden" })
		expect(p.segments[0]?.failedCount).toBe(1)
	})

	it("keeps a running tool at the tail visible under the row", () => {
		const units = [t("A"), t("B"), t("C", { running: true })]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", C: "normal" })
		expect(p.segments[0]?.inProgress).toBe(true)
	})

	it("draws no row while every tool is still running", () => {
		const units = [th("th"), t("A", { running: true }), t("B", { running: true })]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ th: "normal", A: "normal", B: "normal" })
		expect(p.segments).toEqual([])
	})

	it("lets a running owner render its own output below the row", () => {
		const units = [t("A", { running: true }), t("B")]
		expect(roles(units, plan(units))).toEqual({ A: "row+self", B: "hidden" })
	})

	it("keeps live narration visible in all mode", () => {
		const units = [t("A"), x("x"), t("B", { running: true })]
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({ A: "normal", x: "normal", B: "normal" })
	})

	it("keeps narration visible when the tool before it is still running", () => {
		const units = [t("A", { running: true }), x("x"), t("B"), t("C")]
		const p = plan(units, "all")
		expect(roles(units, p).x).toBe("normal")
	})

	it("renders members of an open row in place under the header", () => {
		const units = [th("th0"), x("x0"), t("A"), t("B"), th("th"), t("C")]
		const p = plan(units, "tools", (key) => key === "A")
		expect(roles(units, p)).toEqual({
			th0: "normal",
			x0: "normal",
			A: "row+self",
			B: "normal",
			th: "normal",
			C: "normal",
		})
		expect(p.segments[0]?.open).toBe(true)
	})

	it("opens only the row whose key is open", () => {
		const units = [t("A"), t("B"), x("x"), t("C"), t("D")]
		const p = plan(units, "tools", (key) => key === "C")
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", x: "normal", C: "row+self", D: "normal" })
	})

	it("the tools-mode segments of a turn add up to its all-mode segment", () => {
		const units = typicalTurn()
		const toolsIds = plan(units, "tools").segments.flatMap((s) => ids(s.tools))
		const allSegments = plan(units, "all").segments
		expect(allSegments).toHaveLength(1)
		expect(ids(allSegments[0]?.tools ?? [])).toEqual(toolsIds)
	})

	it("keeps the thinking of a streaming message visible after a finished row", () => {
		const units = [t("A"), t("B"), th("th", true)]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", th: "normal" })
		expect(ids(p.segments[0]?.members ?? [])).toEqual(["A", "B", "th"])
		expect(p.segments[0]?.inProgress).toBe(false)
	})

	it("folds the same thinking once its message stops streaming", () => {
		const units = [t("A"), t("B"), th("th", false)]
		expect(roles(units, plan(units))).toEqual({ A: "row", B: "hidden", th: "hidden" })
	})

	it("keeps live text between finished tools visible in all mode", () => {
		const units = [t("A"), t("B"), x("x", true), t("C"), t("D")]
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", x: "normal", C: "row", D: "hidden" })
		expect(p.segments).toHaveLength(2)
	})

	it("folds the same text in all mode once it is no longer live", () => {
		const units = [t("A"), t("B"), x("x", false), t("C"), t("D")]
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", x: "hidden", C: "hidden", D: "hidden" })
		expect(p.segments).toHaveLength(1)
	})

	it("lets a live owner render its own content below the row", () => {
		const units = [th("th", true), t("A"), t("B")]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ th: "row+self", A: "hidden", B: "hidden" })
		expect(p.segments[0]?.key).toBe("A")
	})

	it("folds a live owner into a plain row once it stops streaming", () => {
		const units = [th("th", false), t("A"), t("B")]
		expect(roles(units, plan(units))).toEqual({ th: "row", A: "hidden", B: "hidden" })
	})

	it("returns normal for unknown refs and no segments for empty input", () => {
		const p = plan([])
		expect(p.segments).toEqual([])
		expect(p.hasCurrentTurnRow).toBe(false)
		expect(p.roleOf({})).toEqual({ kind: "normal" })
	})

	it("counts an interrupted tool as finished, not running", () => {
		const units = [t("A"), t("B", { interrupted: true })]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden" })
		expect(p.segments[0]?.inProgress).toBe(false)
		expect(p.segments[0]?.interruptedCount).toBe(1)
		expect(p.segments[0]?.failedCount).toBe(0)
	})

	it("draws a row when every tool is interrupted", () => {
		const units = [t("A", { interrupted: true }), t("B", { interrupted: true })]
		const p = plan(units)
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden" })
		expect(p.segments[0]?.interruptedCount).toBe(2)
	})
})

describe("planFold member placement", () => {
	it("places open-row members in their segment and gives the footer to the last visible member", () => {
		const units = [t("A"), t("B"), th("tail")]
		const p = planFold(units, "tools", (key) => key === "A")
		const segment = p.segments[0]!
		expect(p.memberPlacementOf(units[0]!.ref)).toEqual({ segment, ownsFooter: false })
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment, ownsFooter: false })
		expect(p.memberPlacementOf(units[2]!.ref)).toEqual({ segment, ownsFooter: true })
		expect(p.memberPlacementOf({})).toBeUndefined()
	})

	it("gives no member footer ownership while the row is folded", () => {
		const units = [t("A"), t("B"), th("tail")]
		const p = plan(units)
		const segment = p.segments[0]!
		for (const unit of units) {
			expect(p.memberPlacementOf(unit.ref)).toEqual({ segment, ownsFooter: false })
		}
	})

	it("gives an open quiet-work row footer ownership to its row-and-self owner", () => {
		const units = [t("A")]
		const p = planFold(units, "tools", () => true, { quiet: true, turnActive: false })
		expect(p.memberPlacementOf(units[0]!.ref)).toEqual({ segment: p.segments[0]!, ownsFooter: true })
	})

	it("gives a trailing kept note no placement, so the last tool owns the footer", () => {
		const units = [t("A"), x("old"), t("B"), x("note")]
		const p = qplan(units, "all", quietLive, () => true)
		const segment = p.segments[0]!
		expect(roles(units, p).note).toBe("normal")
		expect(p.memberPlacementOf(units[3]!.ref)).toBeUndefined()
		expect(p.memberPlacementOf(units[2]!.ref)).toEqual({ segment, ownsFooter: true })
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment, ownsFooter: false })
	})

	it("gives a kept note between two tools no placement", () => {
		const units = [t("A"), x("note"), t("B")]
		const p = qplan(units, "all", quietLive, () => true)
		const segment = p.segments[0]!
		expect(p.memberPlacementOf(units[1]!.ref)).toBeUndefined()
		expect(p.memberPlacementOf(units[0]!.ref)).toEqual({ segment, ownsFooter: false })
		expect(p.memberPlacementOf(units[2]!.ref)).toEqual({ segment, ownsFooter: true })
	})

	it.each(["tools", "all"] as const)("gives thinking shown in quiet work no placement in %s mode", (mode) => {
		const units = [th("before"), t("A"), th("after")]
		const p = qplan(units, mode, quietLive, () => true)
		expect(roles(units, p)).toEqual({ before: "normal", A: "row+self", after: "normal" })
		expect(p.memberPlacementOf(units[0]!.ref)).toBeUndefined()
		expect(p.memberPlacementOf(units[2]!.ref)).toBeUndefined()
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment: p.segments[0]!, ownsFooter: true })
	})

	it("gives a running tool no placement, so the last finished member owns the footer", () => {
		const units = [t("A"), t("B"), t("C", { running: true })]
		const p = planFold(units, "tools", () => true)
		const segment = p.segments[0]!
		expect(p.memberPlacementOf(units[0]!.ref)).toEqual({ segment, ownsFooter: false })
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment, ownsFooter: true })
		expect(p.memberPlacementOf(units[2]!.ref)).toBeUndefined()
	})

	it("gives a running row owner no placement", () => {
		const units = [t("A", { running: true }), t("B")]
		const p = planFold(units, "tools", () => true)
		expect(roles(units, p).A).toBe("row+self")
		expect(p.memberPlacementOf(units[0]!.ref)).toBeUndefined()
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment: p.segments[0]!, ownsFooter: true })
	})

	it("keeps the placement of a running tool in quiet work, where folding hides it", () => {
		const units = [t("A"), t("B", { running: true })]
		const p = planFold(units, "tools", () => true, { quiet: true, turnActive: true })
		expect(p.memberPlacementOf(units[1]!.ref)).toEqual({ segment: p.segments[0]!, ownsFooter: true })
	})

	it.each([true, false])("gives no member footer ownership in the regular TUI (quiet: %s)", (quietWork) => {
		const units = [t("A"), t("B")]
		const p = planFold(units, "tools", () => true, { quiet: quietWork, turnActive: false, regularTui: true })
		expect(p.segments[0]?.open).toBe(true)
		for (const unit of units) expect(p.memberPlacementOf(unit.ref)?.ownsFooter).not.toBe(true)
	})

	it("returns no placement for unrelated refs or a classic single tool", () => {
		const p = plan([t("A"), t("B")])
		const classic = t("classic")
		expect(p.memberPlacementOf({})).toBeUndefined()
		expect(plan([classic]).memberPlacementOf(classic.ref)).toBeUndefined()
	})
})

describe("planFold hasCurrentTurnRow", () => {
	it("is true for a row with no user prompt before it", () => {
		expect(plan([t("A"), t("B")]).hasCurrentTurnRow).toBe(true)
	})

	it("is true for a row after the last user prompt", () => {
		expect(plan([user("u1"), t("A"), t("B"), user("u2"), t("C"), t("D")]).hasCurrentTurnRow).toBe(true)
	})

	it("is false when rows exist only in earlier turns", () => {
		const p = plan([user("u1"), t("A"), t("B"), user("u2"), x("answer"), t("C")])
		expect(p.segments).toHaveLength(1)
		expect(p.hasCurrentTurnRow).toBe(false)
	})

	it("is false right after a new prompt, before any work", () => {
		expect(plan([t("A"), t("B"), user("u2")]).hasCurrentTurnRow).toBe(false)
	})

	it("ignores breakers that are not user prompts", () => {
		expect(plan([user("u1"), t("A"), t("B"), br("notice"), x("x")]).hasCurrentTurnRow).toBe(true)
	})

	it("splits segments at a user prompt like any breaker", () => {
		const units = [t("A"), t("B"), user("u"), t("C"), t("D")]
		const p = plan(units, "all")
		expect(roles(units, p)).toEqual({ A: "row", B: "hidden", u: "normal", C: "row", D: "hidden" })
	})
})

// A settled "Thought for" label of a user who hides thinking.
const qth = (id: string, durationMs?: number, live = false): FoldUnit => ({
	kind: "thinking",
	ref: { id },
	live,
	collapsed: true,
	label: true,
	...(durationMs === undefined ? {} : { startedAt: 0, endedAt: durationMs }),
})
// The gap after a collapsed label: it hides with the label but has no duration.
const qgap = (id: string): FoldUnit => ({ kind: "thinking", ref: { id }, live: false, collapsed: true, label: false })
const quiet: FoldOptions = { quiet: true, turnActive: false }
const quietLive: FoldOptions = { quiet: true, turnActive: true }

function qplan(
	units: FoldUnit[],
	mode: FoldMode = "tools",
	options = quiet,
	isOpen: (key: string) => boolean = closed,
) {
	return planFold(units, mode, isOpen, options)
}

describe("planFold with quiet work", () => {
	it("quiet off is the default and keeps a one-tool segment classic", () => {
		const units = [t("A")]
		expect(roles(units, planFold(units, "tools", closed, DEFAULT_FOLD_OPTIONS))).toEqual({ A: "normal" })
		expect(DEFAULT_FOLD_OPTIONS).toEqual({ quiet: false, turnActive: false })
	})

	it("quiet off also keeps a stopped run's answer visible and prevents one row across the run end", () => {
		const units = [user(), t("A"), x("answer"), br("runEnd"), t("B")]
		const p = planFold(units, "all", closed, { quiet: false, turnActive: false })
		expect(roles(units, p)).toEqual({ user: "normal", A: "normal", answer: "normal", runEnd: "normal", B: "normal" })
		expect(p.segments).toEqual([])
	})

	it("makes a one-tool segment a row", () => {
		const units = [t("A")]
		const p = qplan(units)
		expect(roles(units, p)).toEqual({ A: "row" })
		expect(p.segments).toHaveLength(1)
	})

	it("makes an all-running segment a plain row", () => {
		const units = [t("A", { running: true })]
		expect(roles(units, qplan(units, "tools", quietLive))).toEqual({ A: "row" })
	})

	it("hides a running tool behind the row", () => {
		const running = [t("A"), t("B", { running: true })]
		expect(roles(running, qplan(running, "tools", quietLive))).toEqual({ A: "row", B: "hidden" })
		const done = [t("A"), t("B")]
		expect(roles(done, qplan(done))).toEqual({ A: "row", B: "hidden" })
	})

	it("shows a running tool when its row is open", () => {
		const units = [t("A", { running: true }), t("B", { running: true })]
		const open = (key: string) => key === "A"
		expect(roles(units, qplan(units, "tools", quietLive, open))).toEqual({ A: "row+self", B: "normal" })
	})

	it("quiet off still shows a running tool under the row", () => {
		const units = [t("A"), t("B"), t("C", { running: true })]
		const off: FoldOptions = { quiet: false, turnActive: true }
		expect(roles(units, planFold(units, "tools", closed, off))).toEqual({ A: "row", B: "hidden", C: "normal" })
	})

	it("live narration still shows next to running work in all mode with quiet on", () => {
		const units = [user(), t("A"), x("x", true), t("B", { running: true })]
		expect(roles(units, qplan(units, "all", quietLive))).toEqual({
			user: "normal",
			A: "row",
			x: "normal",
			B: "hidden",
		})
	})

	it("folds the first thinking of a turn into the first row past its note", () => {
		const units = [user(), qth("th1", 8_000), x("x1"), t("A"), t("B")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th1: "hidden", x1: "normal", A: "row", B: "hidden" })
		expect(p.segments[0]?.thought).toEqual({ durationMs: 8_000, startedAt: 0, endedAt: 8_000 })
	})

	it("hides the gap of a folded label with it, without counting it", () => {
		const units = [user(), qth("th1", 2_000), qgap("gap"), x("x1"), t("A")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th1: "hidden", gap: "hidden" })
		expect(p.segments[0]?.thought).toEqual({ durationMs: 2_000, startedAt: 0, endedAt: 2_000 })
	})

	it("keeps thinking right after a row in that row", () => {
		const units = [user(), t("A"), t("B"), qth("th2", 1_000), x("x2"), t("C")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th2: "hidden", x2: "normal" })
		expect(p.segments[0]?.thought).toEqual({ durationMs: 1_000, startedAt: 0, endedAt: 1_000 })
		expect(p.segments[1]?.thought).toBeUndefined()
	})

	it("joins loose thinking after text to the next row", () => {
		const units = [user(), t("A"), x("x1"), qth("th", 4_000), x("x2"), t("B")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th: "hidden", x1: "normal", x2: "normal", B: "row" })
		expect(p.segments[1]?.thought).toEqual({ durationMs: 4_000, startedAt: 0, endedAt: 4_000 })
	})

	it("turns pending thinking into an orphan at a breaker", () => {
		const units = [qth("th"), br(), t("A")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th: "normal", A: "row" })
		expect(p.segments[0]?.thought).toBeUndefined()
	})

	it("folds thinking after a decision-tool breaker into the next row", () => {
		const units = [user(), t("A"), br("ask"), qth("th", 3_000), x("x"), t("B")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th: "hidden", B: "row" })
		expect(p.segments[1]?.thought).toEqual({ durationMs: 3_000, startedAt: 0, endedAt: 3_000 })
	})

	it("sums a label's own duration, not the gap between its blocks", () => {
		const th: FoldUnit = {
			kind: "thinking",
			ref: { id: "th" },
			live: false,
			collapsed: true,
			label: true,
			startedAt: 0,
			endedAt: 10_000,
			durationMs: 5_000,
		}
		const units = [user(), th, t("A")]
		expect(qplan(units).segments[0]?.thought).toEqual({ durationMs: 5_000, startedAt: 0, endedAt: 10_000 })
	})

	it("hides orphan thinking while the turn is active and shows it after", () => {
		const units = [user(), qth("th", 5_000), x("x")]
		expect(roles(units, qplan(units, "tools", quietLive))).toMatchObject({ th: "hidden", x: "normal" })
		expect(roles(units, qplan(units, "tools", quiet))).toMatchObject({ th: "normal", x: "normal" })
		expect(qplan(units).segments).toEqual([])
	})

	it("hides a settled label while its message still streams text", () => {
		const units = [user(), qth("th", 2_000, true), x("x", true)]
		expect(roles(units, qplan(units, "tools", quietLive))).toMatchObject({ th: "hidden", x: "normal" })
	})

	it("hides a settled label inside a row while its message still streams", () => {
		const units = [user(), t("A"), qth("th", 2_000, true), x("x", true)]
		expect(roles(units, qplan(units, "tools", quietLive))).toMatchObject({ A: "row", th: "hidden", x: "normal" })
	})

	it("shows orphans of earlier turns even while the current turn is active", () => {
		const units = [user("u1"), qth("old"), x("answer"), user("u2"), qth("new")]
		expect(roles(units, qplan(units, "tools", quietLive))).toMatchObject({ old: "normal", new: "hidden" })
	})

	it("folds the first note in all mode once the turn is not active", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B"), x("final")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toMatchObject({ x1: "hidden", A: "row", x2: "hidden", B: "hidden", final: "normal" })
	})

	it("folds the first note in all mode once a newer note exists while the turn is active", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B")]
		expect(roles(units, qplan(units, "all", quietLive))).toMatchObject({
			x1: "hidden",
			A: "row",
			x2: "normal",
			B: "hidden",
		})
	})

	it("keeps a leading first note in all mode while it is the newest text", () => {
		const units = [user(), x("x1"), t("A"), t("B")]
		expect(roles(units, qplan(units, "all", quietLive))).toMatchObject({ x1: "normal", A: "row", B: "hidden" })
	})

	it("keeps the newest note between two finished tools in one row while the turn is active", () => {
		const units = [user(), t("A"), x("note"), t("B")]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", note: "normal", B: "hidden" })
		expect(p.segments.map((s) => ids(s.members))).toEqual([["A", "note", "B"]])
	})

	it("folds an older note when a newer note exists, still in one row", () => {
		const units = [user(), t("A"), x("old"), t("B"), x("new"), t("C")]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({
			user: "normal",
			A: "row",
			old: "hidden",
			B: "hidden",
			new: "normal",
			C: "hidden",
		})
		expect(p.segments.map((s) => ids(s.tools))).toEqual([["A", "B", "C"]])
	})

	it("keeps a leading answer visible when a run-end breaker precedes the next run's tools", () => {
		const units = [user(), x("answer"), br("runEnd"), t("A"), x("note"), t("B")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({
			user: "normal",
			answer: "normal",
			runEnd: "normal",
			A: "row",
			note: "normal",
			B: "hidden",
		})
		expect(p.segments.map((s) => ids(s.tools))).toEqual([["A", "B"]])
	})

	it("hides that leading answer in the next run's row without the breaker", () => {
		const units = [user(), x("answer"), t("A"), x("note"), t("B")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toMatchObject({ answer: "hidden", A: "row", note: "normal", B: "hidden" })
		expect(p.segments.map((s) => ids(s.tools))).toEqual([["A", "B"]])
	})

	it("keeps an answer after earlier work visible and splits the next run's row", () => {
		const units = [user(), t("A"), x("answer"), br("runEnd"), t("B")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", answer: "normal", runEnd: "normal", B: "row" })
		expect(p.segments.map((s) => ids(s.tools))).toEqual([["A"], ["B"]])
	})

	it("keeps notes between a run's last tool and its answer visible together with the answer", () => {
		const units = [user(), t("A"), x("note"), x("answer"), br("runEnd"), t("B")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({
			user: "normal",
			A: "row",
			note: "normal",
			answer: "normal",
			runEnd: "normal",
			B: "row",
		})
		expect(p.segments.map((s) => ids(s.tools))).toEqual([["A"], ["B"]])
	})

	it("keeps collapsed thinking normal in idle tools mode at a run end", () => {
		const units = [user(), qth("th", 2_000), x("answer"), br("runEnd"), t("A")]
		const p = qplan(units, "tools", quiet)
		expect(roles(units, p)).toEqual({ user: "normal", th: "normal", answer: "normal", runEnd: "normal", A: "row" })
		expect(p.segments[0]?.thought).toBeUndefined()
	})

	it("folds every note when the turn ends with an answer", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B"), x("x3"), t("C"), x("answer")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({
			user: "normal",
			x1: "hidden",
			A: "row",
			x2: "hidden",
			B: "hidden",
			x3: "hidden",
			C: "hidden",
			answer: "normal",
		})
		expect(p.segments).toHaveLength(1)
	})

	it("keeps the last note when the turn ends without an answer", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B"), x("x3"), t("C", { interrupted: true })]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({
			user: "normal",
			x1: "hidden",
			A: "row",
			x2: "hidden",
			B: "hidden",
			x3: "normal",
			C: "hidden",
		})
		expect(p.segments).toHaveLength(1)
		expect(p.segments[0]?.interruptedCount).toBe(1)
	})

	it("keeps the last note of an earlier turn that ended without an answer", () => {
		const units = [user("u1"), x("a1"), t("A"), x("a2"), t("B"), user("u2"), x("b1"), t("C"), x("answer")]
		const idle = qplan(units, "all")
		expect(roles(units, idle)).toMatchObject({
			a1: "hidden",
			A: "row",
			a2: "normal",
			B: "hidden",
			b1: "hidden",
			answer: "normal",
		})
		const active = qplan(units, "all", quietLive)
		expect(roles(units, active)).toMatchObject({ a1: "hidden", A: "row", a2: "normal", B: "hidden", answer: "normal" })
	})

	it("keeps only the newer of two notes with no tool between them", () => {
		const units = [user(), t("A"), x("x1"), x("x2"), t("B")]
		const active = qplan(units, "all", quietLive)
		expect(roles(units, active)).toEqual({ user: "normal", A: "row", x1: "hidden", x2: "normal", B: "hidden" })
		const later = [...units, x("x3"), t("C")]
		expect(roles(later, qplan(later, "all", quietLive))).toMatchObject({ x1: "hidden", x2: "hidden", x3: "normal" })
		const idle = qplan(units, "all")
		expect(roles(units, idle)).toMatchObject({ x1: "hidden", x2: "normal", B: "hidden" })
		expect(idle.segments).toHaveLength(1)
	})

	it("keeps only the last text part when one message has several", () => {
		const units = [user(), t("A"), x("part1"), x("part2"), t("B"), x("next"), t("C")]
		expect(roles(units, qplan(units, "all", quietLive))).toMatchObject({
			part1: "hidden",
			part2: "hidden",
			next: "normal",
		})
	})

	it("does not let a message with only thinking and a tool call displace the kept note", () => {
		const units = [user(), t("A"), x("note"), t("B"), qth("th", 1_000), t("C")]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toMatchObject({ A: "row", note: "normal", B: "hidden", th: "hidden", C: "hidden" })
		expect(p.segments).toHaveLength(1)
		expect(p.segments[0]?.thought).toEqual({ durationMs: 1_000, startedAt: 0, endedAt: 1_000 })
	})

	it("does not change an earlier finished turn while a later turn is active", () => {
		const earlier = [user("u1"), x("a1"), t("A"), x("a2"), t("B"), x("answer")]
		const units = [...earlier, user("u2"), x("b1"), t("C")]
		const expected = roles(earlier, qplan(earlier, "all"))
		expect(roles(units, qplan(units, "all", quietLive))).toMatchObject({ ...expected, b1: "normal", C: "row" })
	})

	it("keeps the newest note rule out of tools mode", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B")]
		expect(roles(units, qplan(units, "tools", quietLive))).toEqual({
			user: "normal",
			x1: "normal",
			A: "row",
			x2: "normal",
			B: "row",
		})
	})

	it("keeps the newest note rule out of quiet off", () => {
		const units = [user(), x("x1"), t("A"), x("x2"), t("B"), t("C"), x("x3"), t("D")]
		const off: FoldOptions = { quiet: false, turnActive: true }
		expect(roles(units, planFold(units, "all", closed, off))).toEqual({
			user: "normal",
			x1: "normal",
			A: "row",
			x2: "hidden",
			B: "hidden",
			C: "hidden",
			x3: "hidden",
			D: "hidden",
		})
	})

	it("applies the newest note rule to a run with no user prompt", () => {
		const units = [x("x1"), t("A"), x("x2"), t("B")]
		expect(roles(units, qplan(units, "all", quietLive))).toEqual({ x1: "hidden", A: "row", x2: "normal", B: "hidden" })
		expect(roles(units, qplan(units, "all"))).toEqual({ x1: "hidden", A: "row", x2: "normal", B: "hidden" })
	})

	it("folds the first note of an earlier turn in all mode while a new turn runs", () => {
		const units = [user("u1"), x("x1"), t("A"), x("final"), user("u2"), x("x2"), t("B")]
		expect(roles(units, qplan(units, "all", quietLive))).toMatchObject({ x1: "hidden", final: "normal", x2: "normal" })
	})

	it("folds the first note after a decision-tool breaker in all mode", () => {
		const units = [user(), t("A"), br("ask"), x("x1"), t("B"), x("final")]
		expect(roles(units, qplan(units, "all"))).toMatchObject({ x1: "hidden", B: "row", final: "normal" })
	})

	it("never folds the first note in tools mode", () => {
		const units = [user(), x("x1"), t("A"), x("final")]
		expect(roles(units, qplan(units, "tools"))).toMatchObject({ x1: "normal", A: "row", final: "normal" })
	})

	it("keeps text between two rows visible in tools mode", () => {
		const units = [user(), t("A"), x("between"), t("B"), x("final")]
		expect(roles(units, qplan(units, "tools"))).toMatchObject({
			A: "row",
			between: "normal",
			B: "row",
			final: "normal",
		})
	})

	it("always shows the final answer", () => {
		const units = [user(), qth("th", 1_000), t("A"), qth("th2", 1_000), x("final")]
		const p = qplan(units, "all")
		expect(roles(units, p)).toMatchObject({ final: "normal" })
	})

	it("shows attached units in place when their row is open", () => {
		const units = [user(), qth("th1", 1_000), x("x1"), t("A"), t("B")]
		const open = (key: string) => key === "A"
		expect(roles(units, qplan(units, "all", quiet, open))).toMatchObject({
			th1: "normal",
			x1: "normal",
			A: "row+self",
			B: "normal",
		})
	})

	it("spans the thinking from the first start to the last end", () => {
		const timed = (id: string, startedAt: number, endedAt: number): FoldUnit => ({
			kind: "thinking",
			ref: { id },
			live: false,
			collapsed: true,
			label: true,
			startedAt,
			endedAt,
		})
		const units = [user(), timed("a", 1_000, 4_000), x("note"), t("A"), timed("b", 9_000, 10_000), x("n2"), t("B")]
		expect(qplan(units).segments[0]?.thought).toEqual({ durationMs: 4_000, startedAt: 1_000, endedAt: 10_000 })
	})

	it("sums known durations and has no seconds when none is known", () => {
		const members = [user(), qth("a", 3_000), t("A"), qth("b", 5_000), x("x"), t("B")]
		expect(qplan(members).segments[0]?.thought).toEqual({ durationMs: 8_000, startedAt: 0, endedAt: 5_000 })
		const summed = [user(), qth("a", 3_000), x("note"), qth("b", 5_000), x("n2"), t("A")]
		expect(qplan(summed).segments[0]?.thought).toEqual({ durationMs: 8_000, startedAt: 0, endedAt: 5_000 })
		const unknown = [user(), qth("a"), x("note"), t("A")]
		expect(qplan(unknown).segments[0]?.thought).toEqual({})
		const mixed = [user(), qth("a", 2_000), x("note"), qth("b"), x("n2"), t("A")]
		expect(qplan(mixed).segments[0]?.thought).toEqual({ durationMs: 2_000, startedAt: 0, endedAt: 2_000 })
	})

	it("never attaches thinking the user shows", () => {
		const units = [user(), th("th"), x("x1"), t("A")]
		const p = qplan(units)
		expect(roles(units, p)).toMatchObject({ th: "normal", A: "row" })
		expect(p.segments[0]?.thought).toBeUndefined()
	})

	it("never hides thinking the user shows behind a row", () => {
		const units = [user(), th("lead"), t("A"), th("after"), t("B")]
		const p = qplan(units)
		expect(roles(units, p)).toEqual({ user: "normal", lead: "normal", A: "row", after: "normal", B: "hidden" })
		expect(p.segments[0]?.key).toBe("A")
	})

	it("keeps quiet off folding shown thinking as before", () => {
		const units = [th("lead"), t("A"), t("B")]
		expect(roles(units, plan(units))).toEqual({ lead: "row", A: "hidden", B: "hidden" })
	})

	it("still splits rows at decision tools", () => {
		const units = [t("A"), br("ask"), t("B")]
		const p = qplan(units, "all")
		expect(p.segments.map((s) => s.key)).toEqual(["A", "B"])
		expect(roles(units, p)).toMatchObject({ A: "row", ask: "normal", B: "row" })
	})

	it("keeps a turn with thinking and no tools as one classic line", () => {
		const units = [user(), qth("th", 2_000), x("answer")]
		const p = qplan(units, "all")
		expect(p.segments).toEqual([])
		expect(roles(units, p)).toEqual({ user: "normal", th: "normal", answer: "normal" })
	})

	it("gives an empty turn no rows", () => {
		expect(qplan([user()]).segments).toEqual([])
		expect(qplan([]).segments).toEqual([])
	})

	it("keeps failed and interrupted counts", () => {
		const units = [t("A", { failed: true }), t("B", { interrupted: true })]
		const p = qplan(units)
		expect(p.segments[0]?.failedCount).toBe(1)
		expect(p.segments[0]?.interruptedCount).toBe(1)
	})
})

describe("planFold with quiet work: one row per turn under the kept note", () => {
	const segmentIds = (p: FoldPlan) => p.segments.map((s) => ids(s.members))

	it("joins tools, a kept note and more tools into one row owned by the first tool", () => {
		const units = [user(), t("A"), t("B"), x("note"), t("C"), t("D")]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", B: "hidden", note: "normal", C: "hidden", D: "hidden" })
		expect(segmentIds(p)).toEqual([["A", "B", "note", "C", "D"]])
		expect(p.segments[0]?.key).toBe("A")
	})

	it("replaces the older note with the newer one in the same row", () => {
		const before = [user(), t("A"), x("n1"), t("B")]
		const after = [...before, x("n2"), t("C")]
		const p1 = qplan(before, "all", quietLive)
		const p2 = qplan(after, "all", quietLive)
		expect(roles(before, p1)).toMatchObject({ A: "row", n1: "normal", B: "hidden" })
		expect(roles(after, p2)).toMatchObject({ A: "row", n1: "hidden", B: "hidden", n2: "normal", C: "hidden" })
		expect(p2.segments).toHaveLength(1)
		expect(p2.segments[0]?.key).toBe(p1.segments[0]?.key)
	})

	it("keeps a streaming note visible in the row", () => {
		const units = [user(), t("A"), x("note", true)]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", note: "normal" })
		expect(segmentIds(p)).toEqual([["A", "note"]])
	})

	it("gives a turn with one leading note the row on its first tool, not on the note", () => {
		const units = [user(), x("note"), t("A"), t("B", { running: true })]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", note: "normal", A: "row", B: "hidden" })
		expect(segmentIds(p)).toEqual([["note", "A", "B"]])
		expect(p.segments[0]?.inProgress).toBe(true)
	})

	it("gives the row to the first tool when collapsed thinking comes before a leading note", () => {
		const units = [user(), qth("th", 2_000), x("note"), t("A"), t("B")]
		const p = qplan(units, "all", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", th: "hidden", note: "normal", A: "row", B: "hidden" })
		expect(p.segments[0]?.thought).toEqual({ durationMs: 2_000, startedAt: 0, endedAt: 2_000 })
	})

	it("still lets leading collapsed thinking own the row when no note is kept", () => {
		const units = [user(), qth("th", 2_000), t("A"), x("answer")]
		expect(roles(units, qplan(units, "all"))).toEqual({ user: "normal", th: "row", A: "hidden", answer: "normal" })
	})

	it("folds the note when the answer arrives and keeps the one row", () => {
		const running = [user(), x("n1"), t("A"), x("n2"), t("B")]
		const done = [...running, x("answer")]
		const live = qplan(running, "all", quietLive)
		const idle = qplan(done, "all")
		expect(live.segments).toHaveLength(1)
		expect(idle.segments).toHaveLength(1)
		expect(roles(done, idle)).toEqual({
			user: "normal",
			n1: "hidden",
			A: "row",
			n2: "hidden",
			B: "hidden",
			answer: "normal",
		})
		expect(idle.segments[0]?.key).toBe(live.segments[0]?.key)
		expect(ids(idle.segments[0]?.tools ?? [])).toEqual(ids(live.segments[0]?.tools ?? []))
	})

	it("keeps the last note under one row when the turn ends without an answer", () => {
		const units = [user(), x("n1"), t("A"), x("n2"), t("B", { interrupted: true })]
		const p = qplan(units, "all")
		expect(roles(units, p)).toEqual({ user: "normal", n1: "hidden", A: "row", n2: "normal", B: "hidden" })
		expect(segmentIds(p)).toEqual([["A", "n2", "B"]])
		expect(p.segments[0]?.interruptedCount).toBe(1)
	})

	it("shows every member in place when the joined row is open", () => {
		const units = [user(), qth("th", 1_000), x("n1"), t("A"), x("n2"), t("B")]
		const open = (key: string) => key === "A"
		const p = qplan(units, "all", quietLive, open)
		expect(roles(units, p)).toEqual({
			user: "normal",
			th: "normal",
			n1: "normal",
			A: "row+self",
			n2: "normal",
			B: "normal",
		})
		const idleOpen = qplan(units, "all", quiet, open)
		expect(roles(units, idleOpen)).toMatchObject({ A: "row+self", n2: "normal", B: "normal" })
	})

	it("still splits at a decision tool", () => {
		const units = [user(), t("A"), x("note"), br("ask"), t("B"), x("n2"), t("C")]
		const p = qplan(units, "all", quietLive)
		expect(segmentIds(p)).toEqual([["A"], ["B", "n2", "C"]])
		expect(roles(units, p)).toMatchObject({
			A: "row",
			note: "normal",
			ask: "normal",
			B: "row",
			n2: "normal",
			C: "hidden",
		})
	})

	it("still splits at a user message", () => {
		const units = [user("u1"), t("A"), x("n1"), t("B"), user("u2"), t("C"), x("n2"), t("D")]
		const p = qplan(units, "all", quietLive)
		expect(segmentIds(p)).toEqual([
			["A", "n1", "B"],
			["C", "n2", "D"],
		])
	})

	it("does not join rows in tools mode", () => {
		const units = [user(), t("A"), x("note"), t("B")]
		const p = qplan(units, "tools", quietLive)
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", note: "normal", B: "row" })
		expect(p.segments).toHaveLength(2)
	})

	it("does not join rows with quiet off", () => {
		const units = [user(), t("A"), t("B"), x("note", true), t("C"), t("D")]
		const off: FoldOptions = { quiet: false, turnActive: true }
		const p = planFold(units, "all", closed, off)
		expect(roles(units, p)).toEqual({ user: "normal", A: "row", B: "hidden", note: "normal", C: "row", D: "hidden" })
		expect(p.segments).toHaveLength(2)
	})

	it("does not join a separate run that a breaker ends", () => {
		const units = [t("A"), x("between"), br("ask"), t("B")]
		const p = qplan(units, "all")
		expect(segmentIds(p)).toEqual([["A", "between"], ["B"]])
		expect(roles(units, p)).toEqual({ A: "row", between: "normal", ask: "normal", B: "row" })
	})
})

describe("planFold: which rows are still working", () => {
	const live: FoldOptions = { quiet: true, turnActive: true }
	const regular: FoldOptions = { ...live, regularTui: true }
	const collapsedThinking: FoldUnit = { kind: "thinking", ref: { id: "cth" }, live: true, collapsed: true }
	const u = () => user()
	const cases: Array<[string, FoldUnit[], FoldMode, FoldOptions, boolean[]]> = [
		["between tools", [u(), t("A"), t("B")], "all", live, [true]],
		["while the answer streams", [u(), t("A"), t("B"), x("ans", true)], "all", live, [true]],
		["run ended", [u(), t("A"), t("B"), x()], "all", { ...live, turnActive: false }, [false]],
		["older row in tools mode", [u(), t("A"), x(), t("B")], "tools", live, [false, true]],
		["text after the newest row in tools mode", [u(), t("A"), x()], "tools", live, [true]],
		["status line after the row", [u(), t("A"), br()], "all", live, [true]],
		["user decision after the row", [u(), t("A"), decision()], "all", live, [false]],
		["new work after a decision", [u(), t("A"), decision(), t("B")], "all", live, [false, true]],
		["row of an earlier turn", [user("u1"), t("A"), user("u2")], "all", live, [false]],
		["no user message at all", [t("A"), t("B")], "all", live, [true]],
		["quiet work off", [u(), t("A"), t("B")], "all", { quiet: false, turnActive: true }, [true]],
		["settled row stays finished", [u(), t("A"), br()], "all", { ...live, settledTool: "A" }, [false]],
		["new tool in a settled row", [u(), t("A"), t("B")], "all", { ...live, settledTool: "A" }, [true]],
		["running tool in a settled row", [u(), t("A", { running: true })], "all", { ...live, settledTool: "A" }, [true]],
		// A one-tool or all-running segment gets no row without quiet work.
		[
			"row with a newer tool outside it, tools mode, quiet work off",
			[u(), t("A"), t("B"), x(), t("C", { running: true })],
			"tools",
			{ quiet: false, turnActive: true },
			[false],
		],
		[
			"row with a newer tool that joins it later, all mode, quiet work off",
			[u(), t("A"), t("B"), x(), t("C", { running: true })],
			"all",
			{ quiet: false, turnActive: true },
			[true],
		],
		[
			"tool after a status line runs, quiet work off",
			[u(), t("A"), t("B"), br(), t("C", { running: true })],
			"all",
			{ quiet: false, turnActive: true },
			[false],
		],
		[
			"tool after a status line is done, quiet work off",
			[u(), t("A"), t("B"), br(), t("C")],
			"all",
			{ quiet: false, turnActive: true },
			[false],
		],
		["regular TUI, status line after the row", [u(), t("A"), br()], "all", regular, [false]],
		["regular TUI, status line before the row", [u(), br(), t("A")], "all", regular, [true]],
		["regular TUI, answer streams", [u(), t("A"), x("ans", true)], "all", regular, [false]],
		["regular TUI, note below the row", [u(), t("A"), x()], "all", regular, [false]],
		["regular TUI, shown thinking below the row", [u(), t("A"), th("th", true)], "all", regular, [false]],
		["regular TUI, collapsed thinking", [u(), t("A"), collapsedThinking], "all", regular, [true]],
		["regular TUI, between tools", [u(), x("note"), t("A")], "all", regular, [true]],
		["regular TUI, a tool runs", [u(), t("A"), x(), t("B", { running: true })], "all", regular, [true]],
	]
	it.each(cases)("%s", (_name, units, mode, options, expected) => {
		expect(planFold(units, mode, closed, options).segments.map((s) => s.inProgress)).toEqual(expected)
	})

	it.each([
		["regular", true, false],
		["fullscreen", false, true],
	])("an open row in the %s TUI", (_name, regularTui, working) => {
		const p = planFold([user(), t("A"), t("B")], "all", () => true, { ...live, regularTui })
		expect(p.segments[0]?.inProgress).toBe(working)
	})
})
