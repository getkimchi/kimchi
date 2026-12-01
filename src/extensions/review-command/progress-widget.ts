import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent"
import { Loader, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import type { ResolvedReviewPanel, ReviewOrchestrationProgress, ReviewPanelProgress } from "../review-panel/index.js"
import type { ResolvedReviewTarget } from "../review-targets/index.js"
import { sanitizeReviewDisplayText } from "../review-targets/provider-url.js"

export interface ReviewProgressModel {
	target: ResolvedReviewTarget
	selection?: ResolvedReviewPanel
	progress?: ReviewPanelProgress
	orchestration?: ReviewOrchestrationProgress
	error?: string
}

type StageState = "waiting" | "running" | "done" | "failed"
type WorkStatus = "queued" | "running" | "submitted" | "failed" | "cancelled"

class ReviewActivityLoader extends Loader {
	frame(): string {
		return this.getRenderedIndicator()
	}
}

const activities = new Map<string, ReviewActivityLoader>()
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

export function stopReviewProgressAnimation(ctx: ExtensionContext): void {
	const key = reviewContextKey(ctx)
	const loader = activities.get(key)
	if (!loader) return
	activities.delete(key)
	loader.stop()
	notifyReviewWidgetVisibility(ctx)
}

export function mountReviewProgressComponent(
	ctx: ExtensionContext,
	ui: TUI,
	theme: Theme,
	model: () => ReviewProgressModel,
) {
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
	return createReviewProgressComponent(theme, model, () => loader?.frame() ?? "◐")
}

function friendlyRef(value: string): string {
	return sanitizeReviewDisplayText(value.replace(/^refs\/(?:heads|remotes)\//, ""))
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

function phase(model: ReviewProgressModel): ReviewOrchestrationProgress["phase"] {
	return model.orchestration?.phase ?? model.progress?.phase ?? "setup"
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

interface WorkRow {
	id: string
	status: WorkStatus
	candidateCount: number
}

function workRow(theme: Theme, width: number, statusColumn: number, indicator: () => string, row: WorkRow): string {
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
	return stateColor(
		theme,
		state,
		columnsLine(width, statusColumn, `      ${row.id}`, `${stateIcon(state, indicator)} ${status}`),
	)
}

function summaryWorkRow(
	theme: Theme,
	width: number,
	statusColumn: number,
	indicator: () => string,
	rows: readonly WorkRow[],
): string {
	const status: WorkStatus = rows.some((row) => row.status === "running" || row.status === "queued")
		? "running"
		: rows.some((row) => row.status === "failed" || row.status === "cancelled")
			? "failed"
			: "submitted"
	return workRow(theme, width, statusColumn, indicator, {
		id: `${rows.length} more follow-ups`,
		status,
		candidateCount: rows.reduce((total, row) => total + row.candidateCount, 0),
	})
}

function reviewStage(model: ReviewProgressModel, followUps: readonly WorkRow[]): { state: StageState; label: string } {
	if (phase(model) === "setup") return { state: "waiting", label: "waiting" }
	const selected = model.selection?.lenses ?? []
	const byId = new Map(model.progress?.lenses.map((lens) => [lens.id, lens]) ?? [])
	const rows: WorkRow[] = [
		...selected.map((lens) => ({
			id: lens.id,
			status: byId.get(lens.id)?.status ?? ("queued" as const),
			candidateCount: byId.get(lens.id)?.candidateCount ?? 0,
		})),
		...followUps,
	]
	const total = rows.length
	if (total === 0) return { state: model.error ? "failed" : "waiting", label: "waiting" }
	const terminal = rows.filter((row) => row.status !== "queued" && row.status !== "running")
	const unsuccessful = rows.some((row) => row.status === "failed" || row.status === "cancelled")
	if (terminal.length === total) {
		return unsuccessful
			? { state: "failed", label: "unfinished review work" }
			: { state: "done", label: `${total} ${total === 1 ? "reviewer" : "reviewers"} done` }
	}
	if (model.error) return { state: "failed", label: "review stopped" }
	return { state: "running", label: terminal.length > 0 ? `running · ${terminal.length}/${total} done` : "running" }
}

export function renderReviewProgress(
	model: ReviewProgressModel,
	theme: Theme,
	width: number,
	indicator: () => string = () => "◐",
): string[] {
	const safeWidth = Math.max(1, width)
	const currentPhase = phase(model)
	const scope = model.target.scope
	const branch = friendlyRef(scope.refs.head)
	const base = friendlyRef(model.target.baseDisplayRef ?? scope.refs.resolvedBase)
	const title = scope.pullRequest?.title ? ` · ${sanitizeReviewDisplayText(scope.pullRequest.title)}` : ""
	const header = theme.bold(truncateToWidth(`Reviewing  ${branch}  →  ${base}${title}`, safeWidth, "…"))
	const setupState: StageState = currentPhase === "setup" ? (model.error ? "failed" : "running") : "done"
	const followUps: WorkRow[] = (model.orchestration?.followUps ?? []).map((followUp) => ({
		id: followUp.id,
		status: followUp.status,
		candidateCount: followUp.candidateCount,
	}))
	const review = reviewStage(model, followUps)
	const finalState: StageState =
		currentPhase === "reconciling" || currentPhase === "reserve"
			? model.error
				? "failed"
				: "running"
			: currentPhase === "finalizing" || currentPhase === "complete"
				? model.error && currentPhase === "finalizing"
					? "failed"
					: "done"
				: "waiting"
	const fallback =
		finalState !== "waiting" &&
		(model.orchestration?.fallback === true ||
			(currentPhase === "complete" && model.progress?.reconciliation.status === "fallback"))
	const finalLabel =
		finalState === "waiting"
			? "waiting"
			: finalState === "running"
				? fallback
					? "deterministic fallback"
					: "verifying & reconciling"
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
	const selectedLenses = model.selection?.lenses ?? []
	const availableFollowUpRows = Math.max(0, 7 - selectedLenses.length)
	const summarizedFollowUpCount =
		followUps.length > availableFollowUpRows ? followUps.length - Math.max(0, availableFollowUpRows - 1) : 0
	const followUpSummary = summarizedFollowUpCount > 0 ? `${summarizedFollowUpCount} more follow-ups` : undefined
	const statusColumn = Math.max(
		20,
		...selectedLenses.map((lens) => lens.id.length + 7),
		...followUps.map((followUp) => followUp.id.length + 7),
		...(followUpSummary ? [followUpSummary.length + 7] : []),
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
	const progressById = new Map(model.progress?.lenses.map((lens) => [lens.id, lens]) ?? [])
	const lensRows = selectedLenses.map((lens) => {
		const current = progressById.get(lens.id)
		return workRow(theme, safeWidth, statusColumn, indicator, {
			id: lens.id,
			status: current?.status ?? "queued",
			candidateCount: current?.candidateCount ?? 0,
		})
	})
	const followUpRows = followUps.map((followUp) => workRow(theme, safeWidth, statusColumn, indicator, followUp))
	if (followUpRows.length <= availableFollowUpRows) {
		lines.push(...lensRows, ...followUpRows)
	} else {
		const individualCount = Math.max(0, availableFollowUpRows - 1)
		lines.push(...lensRows, ...followUpRows.slice(0, individualCount))
		const remaining = followUps.slice(individualCount)
		if (remaining.length > 0) lines.push(summaryWorkRow(theme, safeWidth, statusColumn, indicator, remaining))
	}
	lines.push(
		stageLine(theme, safeWidth, statusColumn, indicator, 3, "Final review", finalState, finalLabel),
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
	return lines.slice(0, 12)
}

export function createReviewProgressComponent(
	theme: Theme,
	model: () => ReviewProgressModel,
	indicator?: () => string,
) {
	return {
		render(width: number): string[] {
			return renderReviewProgress(model(), theme, width, indicator)
		},
		invalidate(): void {},
	}
}
