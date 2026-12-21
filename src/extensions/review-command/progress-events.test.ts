import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { customReviewLensFixture } from "../__mocks__/review-lenses.js"
import { resolveReviewPanel } from "../review-panel/lenses.js"
import type { ReviewOrchestrationProgress, ReviewPanelProgress } from "../review-panel/types.js"
import type { ResolvedReviewTarget } from "../review-targets/types.js"
import {
	deriveReviewProgressEvent,
	type ReviewProgressEvent,
	ReviewProgressEvents,
	type ReviewProgressModel,
	reviewLensRows,
} from "./progress-events.js"

type ActiveReviewProgressModel = ReviewProgressModel & {
	progress: ReviewPanelProgress
	orchestration: ReviewOrchestrationProgress
}

function reviewModel(phase: ReviewOrchestrationProgress["phase"] = "reviewing"): ActiveReviewProgressModel {
	const selection = resolveReviewPanel({ lenses: ["spec", "standards"], concurrency: 2 })
	const lenses: ReviewPanelProgress["lenses"] = selection.lenses.map((lens, index) => ({
		id: lens.id,
		writer: lens.writer,
		status: index === 0 ? "running" : "queued",
		reasons: lens.reasons,
		candidateCount: index === 0 ? 2 : 0,
	}))
	return {
		target: {} as ResolvedReviewTarget,
		selection,
		progress: {
			phase: phase === "complete" ? "complete" : phase === "reconciling" ? "reconciling" : "reviewing",
			lenses,
			counts: { queued: 1, running: 1, submitted: 0, failed: 0, cancelled: 0, candidates: 2 },
			coverage: {} as ReviewPanelProgress["coverage"],
			reconciliation: { status: "pending", reason: "Pending." },
		},
		orchestration: { phase, followUps: [], fallback: false },
	}
}

describe("review progress event derivation", () => {
	it("starts in setup with no selected work", () => {
		expect(deriveReviewProgressEvent({ target: {} as ResolvedReviewTarget }, 1_250)).toEqual({
			type: "review_progress",
			phase: "setup",
			lenses: [],
			verify: { queued: 0, running: 0, done: 0 },
			elapsedMs: 1_250,
		})
	})

	it("uses the widget's selected lens rows and safe activity label during verification", () => {
		const model = reviewModel()
		const [spec, standards] = model.progress.lenses
		if (!spec || !standards) throw new Error("Expected two test lenses")
		spec.status = "submitted"
		spec.candidateCount = 3
		standards.status = "cancelled"
		standards.error = "/secret/path with environment values"
		model.orchestration = {
			phase: "reviewing",
			fallback: false,
			activity: "running commands",
			followUps: [
				{ id: "follow-up-1", status: "queued", candidateCount: 0 },
				{ id: "follow-up-2", status: "running", candidateCount: 1 },
				{ id: "follow-up-3", status: "submitted", candidateCount: 2 },
				{ id: "orchestrator", status: "failed", candidateCount: 0 },
				{ id: "worker", status: "cancelled", candidateCount: 0 },
			],
		}

		const event = deriveReviewProgressEvent(model, 2_000.9)
		expect(event).toEqual({
			type: "review_progress",
			phase: "verify",
			lenses: [
				{ id: "spec", status: "submitted", candidates: 3 },
				{ id: "standards", status: "cancelled", candidates: 0 },
			],
			verify: { queued: 1, running: 1, done: 3 },
			activity: "running commands",
			elapsedMs: 2_000,
		})
		expect(JSON.stringify(event)).not.toContain("/secret/path")
	})

	it("disambiguates duplicate custom names in work rows without changing event IDs", () => {
		const customLenses = [
			customReviewLensFixture("first", "Shared Name", "First focus."),
			customReviewLensFixture("second", "Shared Name", "Second focus."),
		]
		const model = reviewModel()
		model.selection = resolveReviewPanel({ lenses: customLenses.map((lens) => lens.id), customLenses })
		model.progress.lenses = model.selection.lenses.map((lens) => ({
			id: lens.id,
			name: lens.name,
			writer: lens.writer,
			status: "failed",
			reasons: lens.reasons,
			candidateCount: 0,
		}))

		expect(reviewLensRows(model).map((lens) => lens.name)).toEqual(["first", "second"])
		const event = deriveReviewProgressEvent(model, 0)
		expect(event.lenses).toEqual([
			{ id: "first", status: "failed", candidates: 0 },
			{ id: "second", status: "failed", candidates: 0 },
		])
		expect(JSON.stringify(event)).not.toContain("Shared Name")
	})

	it("begins verification after terminal lenses even without follow-ups", () => {
		const model = reviewModel()
		for (const lens of model.progress.lenses) lens.status = "submitted"
		expect(deriveReviewProgressEvent(model, 0).phase).toBe("verify")
	})

	it("uses persisted lenses when wrap-up has no selection callback", () => {
		const resumed = reviewModel("complete")
		resumed.selection = undefined
		expect(deriveReviewProgressEvent(resumed, 0).lenses).toEqual([
			{ id: "spec", status: "running", candidates: 2 },
			{ id: "standards", status: "queued", candidates: 0 },
		])
	})

	it("maps finalizing to report and complete to done without stale activity", () => {
		const finalizing = reviewModel("finalizing")
		finalizing.orchestration.activity = "running commands"
		expect(deriveReviewProgressEvent(finalizing, 10)).toMatchObject({ phase: "report" })
		expect(deriveReviewProgressEvent(finalizing, 10)).not.toHaveProperty("activity")

		const complete = reviewModel("complete")
		complete.orchestration.activity = "running commands"
		expect(deriveReviewProgressEvent(complete, 20)).toMatchObject({ phase: "done", elapsedMs: 20 })
		expect(deriveReviewProgressEvent(complete, 20)).not.toHaveProperty("activity")
	})
})

describe("review progress event coalescing", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(10_000)
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("deduplicates state, keeps only the latest burst, flushes final state, and has no heartbeat", () => {
		const emitted: ReviewProgressEvent[] = []
		const events = new ReviewProgressEvents((event) => emitted.push(event))
		const setup = { target: {} as ResolvedReviewTarget }
		events.update(setup)
		expect(emitted.map((event) => event.phase)).toEqual(["setup"])

		vi.advanceTimersByTime(40)
		events.update({ ...setup })
		events.update(reviewModel())
		vi.advanceTimersByTime(20)
		const verifying = reviewModel("reconciling")
		verifying.orchestration.activity = "checking findings"
		events.update(verifying)
		events.update(verifying)
		expect(emitted).toHaveLength(1)

		vi.advanceTimersByTime(40)
		expect(emitted.map((event) => event.phase)).toEqual(["setup", "verify"])
		expect(emitted[1]).toMatchObject({ activity: "checking findings", elapsedMs: 100 })

		events.update(reviewModel("finalizing"))
		events.update(reviewModel("complete"))
		events.flush()
		expect(emitted.map((event) => event.phase)).toEqual(["setup", "verify", "done"])
		expect(vi.getTimerCount()).toBe(0)

		vi.advanceTimersByTime(1_000)
		expect(emitted).toHaveLength(3)
		expect(emitted[2]?.elapsedMs).toBe(100)
		events.close()
	})

	it("cancels a pending change when the emitted state is restored", () => {
		const emitted: ReviewProgressEvent[] = []
		const events = new ReviewProgressEvents((event) => emitted.push(event))
		const setup = { target: {} as ResolvedReviewTarget }
		events.update(setup)
		events.update(reviewModel())
		events.update(setup)
		vi.advanceTimersByTime(1_000)
		expect(emitted.map((event) => event.phase)).toEqual(["setup"])
		expect(vi.getTimerCount()).toBe(0)
		events.close()
	})

	it("uses monotonic elapsed and coalescing time when the wall clock moves backward", () => {
		const emitted: ReviewProgressEvent[] = []
		const events = new ReviewProgressEvents((event) => emitted.push(event))
		const setup = { target: {} as ResolvedReviewTarget }
		events.update(setup)
		vi.advanceTimersByTime(40)
		vi.setSystemTime(5_000)

		events.update(reviewModel())
		vi.advanceTimersByTime(60)

		expect(emitted.map((event) => event.phase)).toEqual(["setup", "review"])
		expect(emitted[1]?.elapsedMs).toBe(100)
		events.close()
	})
})
