import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { Loader, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import { friendlyRef, sanitizeReviewDisplayText } from "../review-targets/provider-url.js"
import {
	currentReviewPhase,
	type ReviewProgressModel,
	type ReviewProgressWorkRow,
	reviewFollowUpRows,
	reviewLensRows,
	reviewVerificationActive,
} from "./progress-events.js"

type StageState = "waiting" | "running" | "done" | "failed"
type WorkStatus = ReviewProgressWorkRow["status"]

class ReviewActivityLoader extends Loader {
	frame(): string {
		return this.getRenderedIndicator()
	}
}

const activities = new Map<string, ReviewActivityLoader>()
const startupMessages = new Map<string, string>()
const visibilityListeners = new Map<string, Set<() => void>>()

function reviewContextKey(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId()
}

export function isReviewWidgetMounted(ctx: ExtensionContext): boolean {
	return activities.has(reviewContextKey(ctx))
}

export function subscribeReviewWidgetVisibility(ctx: ExtensionContext, listener: () => void): () => void {
	const key = reviewContextKey(ctx)
	const listeners = visibilityListeners.get(key) ?? new Set<() => void>()
	listeners.add(listener)
	visibilityListeners.set(key, listeners)
	return () => {
		listeners.delete(listener)
		if (listeners.size === 0) visibilityListeners.delete(key)
	}
}

function notifyReviewWidgetVisibility(ctx: ExtensionContext): void {
	for (const listener of visibilityListeners.get(reviewContextKey(ctx)) ?? []) listener()
}

function stopReviewActivity(ctx: ExtensionContext): void {
	const key = reviewContextKey(ctx)
	const loader = activities.get(key)
	if (!loader) return
	activities.delete(key)
	loader.stop()
	notifyReviewWidgetVisibility(ctx)
}

export function stopReviewProgressAnimation(ctx: ExtensionContext): void {
	startupMessages.delete(reviewContextKey(ctx))
	stopReviewActivity(ctx)
}

function reviewActivity(ctx: ExtensionContext, ui: TUI): ReviewActivityLoader {
	const key = reviewContextKey(ctx)
	let loader = activities.get(key)
	if (!loader) {
		loader = new ReviewActivityLoader(
			ui,
			(frame) => frame,
			(text) => text,
			"",
		)
		activities.set(key, loader)
		notifyReviewWidgetVisibility(ctx)
	}
	return loader
}

export function showReviewStartupIndicator(ctx: ExtensionContext, message: string): void {
	if (!ctx.hasUI || ctx.mode !== "tui") return
	const key = reviewContextKey(ctx)
	startupMessages.set(key, message)
	ctx.ui.setWidget(
		"review-panel",
		(ui, theme) => {
			const loader = reviewActivity(ctx, ui)
			return {
				render(width: number): string[] {
					const text = `${loader.frame()} ${startupMessages.get(key) ?? message}`
					return [theme.fg("warning", truncateToWidth(text, Math.max(1, width), "…"))]
				},
				invalidate(): void {},
			}
		},
		{ placement: "aboveEditor" },
	)
}

/** Keep prompts unobstructed. A cancelled decision can opt out of restarting the animation. */
export async function withReviewStartupHidden<T>(
	ctx: ExtensionContext,
	operation: () => Promise<T>,
	shouldResume: (result: T) => boolean = () => true,
): Promise<T> {
	const key = reviewContextKey(ctx)
	if (!startupMessages.has(key)) return operation()
	stopReviewActivity(ctx)
	ctx.ui.setWidget("review-panel", undefined, { placement: "aboveEditor" })
	const result = await operation()
	const message = startupMessages.get(key)
	if (message && shouldResume(result)) showReviewStartupIndicator(ctx, message)
	return result
}

export function mountReviewProgressComponent(
	ctx: ExtensionContext,
	ui: TUI,
	theme: Theme,
	model: () => ReviewProgressModel,
) {
	const loader = reviewActivity(ctx, ui)
	return createReviewProgressComponent(theme, model, () => loader.frame())
}

function issueCount(count: number, status: WorkStatus): string {
	if (count > 0) return `${count} issue${count === 1 ? "" : "s"}${status === "running" ? " so far" : ""}`
	return status === "submitted" ? "no issues" : ""
}

function stateColor(theme: Theme, state: StageState, text: string): string {
	if (state === "done") return theme.fg("success", text)
	if (state === "running") return theme.fg("warning", text)
	if (state === "failed") return theme.fg("error", text)
	return theme.fg("dim", text)
}

function stateIcon(state: StageState, indicator: () => string): string {
	return state === "running" ? indicator() : state === "failed" ? "✖" : state === "done" ? "●" : "○"
}

const MAX_REVIEW_PROGRESS_ROWS = 13
const REVIEW_PROGRESS_FRAME_ROWS = 5

function displayPriority(status: WorkStatus): number {
	if (status === "failed") return 0
	if (status === "cancelled") return 1
	if (status === "running") return 2
	if (status === "queued") return 3
	return 4
}

function lensesForDisplay(
	lenses: readonly ReviewProgressWorkRow[],
	followUpCount: number,
): { visible: ReviewProgressWorkRow[]; overflow: ReviewProgressWorkRow[] } {
	const available = Math.max(0, MAX_REVIEW_PROGRESS_ROWS - REVIEW_PROGRESS_FRAME_ROWS - followUpCount)
	if (lenses.length <= available) return { visible: [...lenses], overflow: [] }
	const visibleCount = Math.max(0, available - 1)
	const prioritized = [...lenses].sort((left, right) => displayPriority(left.status) - displayPriority(right.status))
	return { visible: prioritized.slice(0, visibleCount), overflow: prioritized.slice(visibleCount) }
}

function lensOverflowRow(theme: Theme, width: number, rows: readonly ReviewProgressWorkRow[]): string {
	const counts: Array<[WorkStatus, string]> = [
		["running", "running"],
		["submitted", "done"],
		["failed", "failed"],
		["cancelled", "cancelled"],
		["queued", "queued"],
	]
	const summary = counts.flatMap(([status, label]) => {
		const count = rows.filter((row) => row.status === status).length
		return count > 0 ? [`${count} ${label}`] : []
	})
	return theme.fg("dim", truncateToWidth(`      +${rows.length} more lenses: ${summary.join(", ")}`, width, "…"))
}

function columnsLine(width: number, statusColumn: number, name: string, status: string): string {
	const safeWidth = Math.max(1, width)
	if (safeWidth === 1) return truncateToWidth(name, 1, "…")
	const column = Math.max(1, Math.min(statusColumn, safeWidth - 1))
	const left = truncateToWidth(name, column, "…")
	const right = truncateToWidth(status, safeWidth - column, "…")
	return `${left}${" ".repeat(Math.max(0, column - visibleWidth(left)))}${right}`
}

function stageLine(
	theme: Theme,
	width: number,
	statusColumn: number,
	indicator: () => string,
	number: number,
	title: string,
	state: StageState,
	label: string,
): string {
	return stateColor(
		theme,
		state,
		columnsLine(width, statusColumn, `  ${number} ${title}`, `${stateIcon(state, indicator)} ${label}`),
	)
}

function workRow(
	theme: Theme,
	width: number,
	statusColumn: number,
	indicator: () => string,
	row: ReviewProgressWorkRow,
): string {
	const state: StageState =
		row.status === "submitted"
			? "done"
			: row.status === "running"
				? "running"
				: row.status === "failed" || row.status === "cancelled"
					? "failed"
					: "waiting"
	const fallbackStatus = row.status === "queued" ? "waiting" : row.status === "submitted" ? "done" : row.status
	const status = issueCount(row.candidateCount, row.status) || fallbackStatus
	const name = sanitizeReviewDisplayText(row.name ?? row.id)
	return stateColor(
		theme,
		state,
		columnsLine(width, statusColumn, `      ${name}`, `${stateIcon(state, indicator)} ${status}`),
	)
}

function reviewStage(model: ReviewProgressModel): { state: StageState; label: string } {
	if (currentReviewPhase(model) === "setup") return { state: "waiting", label: "waiting" }
	const rows = reviewLensRows(model)
	const total = rows.length
	if (total === 0) return { state: model.error ? "failed" : "waiting", label: "waiting" }
	const terminal = rows.filter((row) => row.status !== "queued" && row.status !== "running")
	const unsuccessful = rows.some((row) => row.status === "failed" || row.status === "cancelled")
	if (terminal.length === total) {
		return unsuccessful
			? { state: "failed", label: "reviewers did not finish" }
			: { state: "done", label: `${total} reviewer${total === 1 ? "" : "s"} done` }
	}
	if (model.error) return { state: "failed", label: "review stopped" }
	return { state: "running", label: terminal.length > 0 ? `running · ${terminal.length}/${total} done` : "running" }
}

function renderReviewProgress(
	model: ReviewProgressModel,
	theme: Theme,
	width: number,
	indicator: () => string = () => "◐",
): string[] {
	const safeWidth = Math.max(1, width)
	const currentPhase = currentReviewPhase(model)
	const scope = model.target.scope
	const branch = friendlyRef(scope.refs.head)
	const base = friendlyRef(model.target.baseDisplayRef ?? scope.refs.resolvedBase)
	const headQualifier = scope.pinned.headSha ? ` · ${scope.pinned.headSha.slice(0, 7)}` : ""
	const header = theme.bold(truncateToWidth(`Reviewing  ${branch}  →  ${base}${headQualifier}`, safeWidth, "…"))
	const setupState: StageState = currentPhase === "setup" ? (model.error ? "failed" : "running") : "done"
	const followUps = reviewFollowUpRows(model)
	const review = reviewStage(model)
	const lenses = reviewLensRows(model)
	const verifying = reviewVerificationActive(model)
	const finalState: StageState =
		currentPhase === "complete"
			? "done"
			: model.error && (verifying || currentPhase === "finalizing")
				? "failed"
				: verifying || currentPhase === "finalizing"
					? "running"
					: "waiting"
	const fallback =
		finalState !== "waiting" &&
		(model.orchestration?.fallback === true ||
			(currentPhase === "complete" && model.progress?.reconciliation.status === "fallback"))
	const finalLabel =
		finalState === "waiting"
			? "waiting"
			: finalState === "running"
				? (model.orchestration?.activity ??
					(fallback
						? "deterministic fallback"
						: currentPhase === "reconciling" || currentPhase === "reserve"
							? "verifying & reconciling"
							: currentPhase === "finalizing"
								? "findings reconciled"
								: "checking findings"))
				: fallback
					? "deterministic fallback"
					: "findings reconciled"
	const reportState: StageState =
		currentPhase === "finalizing"
			? model.error
				? "failed"
				: "running"
			: currentPhase === "complete"
				? "done"
				: "waiting"
	const statusColumn = Math.max(
		20,
		...lenses.map((lens) => visibleWidth(sanitizeReviewDisplayText(lens.name ?? lens.id)) + 7),
		...followUps.map((followUp) => visibleWidth(sanitizeReviewDisplayText(followUp.id)) + 7),
	)
	const lines = [
		header,
		stageLine(
			theme,
			safeWidth,
			statusColumn,
			indicator,
			1,
			"Setup",
			setupState,
			setupState === "running" ? "preparing worktrees" : setupState === "failed" ? "setup stopped" : "worktrees ready",
		),
		stageLine(theme, safeWidth, statusColumn, indicator, 2, "Review", review.state, review.label),
	]
	const display = lensesForDisplay(lenses, followUps.length)
	const lensRows = display.visible.map((lens) => workRow(theme, safeWidth, statusColumn, indicator, lens))
	const overflowRows = display.overflow.length > 0 ? [lensOverflowRow(theme, safeWidth, display.overflow)] : []
	const followUpRows = followUps.map((followUp) => workRow(theme, safeWidth, statusColumn, indicator, followUp))
	lines.push(
		...lensRows,
		...overflowRows,
		stageLine(theme, safeWidth, statusColumn, indicator, 3, "Verify", finalState, finalLabel),
	)
	lines.push(...followUpRows)
	lines.push(
		stageLine(
			theme,
			safeWidth,
			statusColumn,
			indicator,
			4,
			"Report",
			reportState,
			reportState === "running" ? "writing findings" : reportState === "done" ? "findings written" : "waiting",
		),
	)
	return lines
}

function createReviewProgressComponent(theme: Theme, model: () => ReviewProgressModel, indicator?: () => string) {
	return {
		render(width: number): string[] {
			return renderReviewProgress(model(), theme, width, indicator)
		},
		invalidate(): void {},
	}
}
