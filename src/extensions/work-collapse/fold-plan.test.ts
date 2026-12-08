import { describe, expect, it } from "vitest"
import { type FoldMode, type FoldPlan, type FoldUnit, planFold } from "./fold-plan.js"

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
