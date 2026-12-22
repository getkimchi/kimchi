import { type ResolvedReviewPanel, reviewLensDisplayName } from "../review-panel/lenses.js"
import type {
	ReviewLensStatus,
	ReviewOrchestrationProgress,
	ReviewOrchestratorActivity,
	ReviewPanelProgress,
} from "../review-panel/types.js"
import type { ResolvedReviewTarget } from "../review-targets/index.js"

export const REVIEW_PROGRESS_COALESCE_MS = 100

export interface ReviewProgressModel {
	target: ResolvedReviewTarget
	selection?: ResolvedReviewPanel
	progress?: ReviewPanelProgress
	orchestration?: ReviewOrchestrationProgress
	error?: string
}

export type ReviewProgressPhase = "setup" | "review" | "verify" | "report" | "done"

export interface ReviewProgressWorkRow {
	id: string
	name?: string
	status: ReviewLensStatus
	candidateCount: number
}

export interface ReviewProgressEvent {
	type: "review_progress"
	phase: ReviewProgressPhase
	lenses: Array<{
		id: string
		status: ReviewLensStatus
		candidates: number
	}>
	verify: {
		queued: number
		running: number
		done: number
	}
	activity?: ReviewOrchestratorActivity
	elapsedMs: number
}

export function currentReviewPhase(model: ReviewProgressModel): ReviewOrchestrationProgress["phase"] {
	return model.orchestration?.phase ?? model.progress?.phase ?? "setup"
}

export function reviewLensRows(model: ReviewProgressModel): ReviewProgressWorkRow[] {
	// Wrap-up restores persisted progress without a separate selection callback.
	const selected = model.selection?.lenses ?? model.progress?.lenses ?? []
	const byId = new Map((model.progress?.lenses ?? []).map((lens) => [lens.id, lens]))
	return selected.map((lens) => ({
		id: lens.id,
		...(lens.name === undefined ? {} : { name: reviewLensDisplayName(lens, selected) }),
		status: byId.get(lens.id)?.status ?? "queued",
		candidateCount: byId.get(lens.id)?.candidateCount ?? 0,
	}))
}

export function reviewFollowUpRows(model: ReviewProgressModel): ReviewProgressWorkRow[] {
	return (model.orchestration?.followUps ?? []).map((followUp) => ({
		id: followUp.id,
		status: followUp.status,
		candidateCount: followUp.candidateCount,
	}))
}

export function reviewVerificationActive(model: ReviewProgressModel): boolean {
	const phase = currentReviewPhase(model)
	const lenses = reviewLensRows(model)
	return (
		reviewFollowUpRows(model).length > 0 ||
		(lenses.length > 0 && lenses.every((lens) => lens.status !== "queued" && lens.status !== "running")) ||
		phase === "reconciling" ||
		phase === "reserve"
	)
}

/** The visible phase is shared by the TUI widget and print JSON projection. */
export function reviewProgressPhase(model: ReviewProgressModel): ReviewProgressPhase {
	const phase = currentReviewPhase(model)
	if (phase === "setup") return "setup"
	if (phase === "complete") return "done"
	if (phase === "finalizing") return "report"
	return reviewVerificationActive(model) ? "verify" : "review"
}

export function deriveReviewProgressEvent(model: ReviewProgressModel, elapsedMs: number): ReviewProgressEvent {
	const phase = reviewProgressPhase(model)
	const followUps = reviewFollowUpRows(model)
	const activity = phase === "verify" ? model.orchestration?.activity : undefined
	return {
		type: "review_progress",
		phase,
		lenses: reviewLensRows(model).map((lens) => ({
			id: lens.id,
			status: lens.status,
			candidates: lens.candidateCount,
		})),
		verify: {
			queued: followUps.filter((followUp) => followUp.status === "queued").length,
			running: followUps.filter((followUp) => followUp.status === "running").length,
			done: followUps.filter(
				(followUp) =>
					followUp.status === "submitted" || followUp.status === "failed" || followUp.status === "cancelled",
			).length,
		},
		...(activity ? { activity } : {}),
		elapsedMs: Math.max(0, Math.floor(elapsedMs)),
	}
}

function progressKey(event: ReviewProgressEvent): string {
	const { elapsedMs: _elapsedMs, ...change } = event
	return JSON.stringify(change)
}

/** Emits the first change immediately, then at most one trailing latest snapshot
 * per window. Time alone never schedules work or changes the comparison key. */
export class ReviewProgressEvents {
	private readonly startedAt: number
	private readonly now: () => number
	private readonly coalesceMs: number
	private timer: ReturnType<typeof setTimeout> | undefined
	private pending: { model: ReviewProgressModel; key: string } | undefined
	private lastKey: string | undefined
	private lastEmittedAt = Number.NEGATIVE_INFINITY

	constructor(
		private readonly emit: (event: ReviewProgressEvent) => void,
		options: { now?: () => number; coalesceMs?: number } = {},
	) {
		this.now = options.now ?? (() => performance.now())
		this.coalesceMs = options.coalesceMs ?? REVIEW_PROGRESS_COALESCE_MS
		this.startedAt = this.now()
	}

	update(model: ReviewProgressModel): void {
		const key = progressKey(deriveReviewProgressEvent(model, 0))
		if (key === this.lastKey) {
			this.pending = undefined
			if (this.timer) clearTimeout(this.timer)
			this.timer = undefined
			return
		}
		if (key === this.pending?.key) {
			this.pending = { model, key }
			return
		}
		this.pending = { model, key }
		if (this.timer) return
		const delay = Math.max(0, this.lastEmittedAt + this.coalesceMs - this.now())
		if (delay === 0) this.flush()
		else {
			this.timer = setTimeout(() => {
				this.timer = undefined
				this.flush()
			}, delay)
			this.timer.unref?.()
		}
	}

	flush(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = undefined
		const pending = this.pending
		this.pending = undefined
		if (!pending || pending.key === this.lastKey) return
		const now = this.now()
		const event = deriveReviewProgressEvent(pending.model, now - this.startedAt)
		this.emit(event)
		this.lastKey = pending.key
		this.lastEmittedAt = now
	}

	close(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = undefined
		this.pending = undefined
	}
}
