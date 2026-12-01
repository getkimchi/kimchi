import { readFile } from "node:fs/promises"
import type { EnvironmentGap, ReviewCoverage } from "../review-submit/store.js"
import { reviewPanelPaths, writeReviewJson } from "./output.js"

export const REVIEW_SETUP_STATE_VERSION = "review-setup/v1"
export const REVIEW_ORCHESTRATION_STATE_VERSION = "review-orchestration/v1"

export type ReviewSetupStatus = "ready" | "failed" | "skipped" | "not_finished" | "not_reported" | "static"

export interface ReviewSetupNote {
	worktree: string
	path: string
	status: ReviewSetupStatus
	note: string
}

export interface ReviewSetupState {
	schema_version: typeof REVIEW_SETUP_STATE_VERSION
	startedAt: number
	cutoffAt?: number
	cutoffFired: boolean
	worktrees: ReviewSetupNote[]
}

export interface ReviewSuiteOutcome {
	status: "full" | "partial" | "not_run"
	note: string
}

export interface ReviewEncounteredEnvironmentGap extends EnvironmentGap {
	sources: Array<{ id: string; writer: string }>
	resolved: boolean
}

export interface ReviewAgentSessionState {
	id: string
	status: "running" | "submitted" | "failed" | "cancelled"
	worktreePath: string
	sessionId?: string
	sessionFile?: string
	error?: string
}

export interface ReviewFollowUpState extends ReviewAgentSessionState {
	prompt: string
	revision: "head" | "base"
}

export interface ReviewOrchestrationState {
	schema_version: typeof REVIEW_ORCHESTRATION_STATE_VERSION
	phase: "setup" | "lenses" | "follow-ups" | "submitting" | "complete" | "failed"
	execute: boolean
	lensesStarted: boolean
	orchestrator: ReviewAgentSessionState
	followUps: ReviewFollowUpState[]
	suiteOutcome: ReviewSuiteOutcome
	unresolvedQuestions: string[]
	/** Optional for compatibility with state written before gap resolution reporting. */
	resolvedEnvironmentGaps?: string[]
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function stringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

function validAgentSession(value: unknown): value is ReviewAgentSessionState {
	if (!object(value)) return false
	return (
		typeof value.id === "string" &&
		["running", "submitted", "failed", "cancelled"].includes(String(value.status)) &&
		typeof value.worktreePath === "string" &&
		(value.sessionId === undefined || typeof value.sessionId === "string") &&
		(value.sessionFile === undefined || typeof value.sessionFile === "string") &&
		(value.error === undefined || typeof value.error === "string")
	)
}

function validFollowUp(value: unknown): value is ReviewFollowUpState {
	return (
		validAgentSession(value) &&
		"prompt" in value &&
		typeof value.prompt === "string" &&
		"revision" in value &&
		(value.revision === "head" || value.revision === "base")
	)
}

function assertSetupState(value: unknown, path: string): asserts value is ReviewSetupState {
	if (!object(value) || value.schema_version !== REVIEW_SETUP_STATE_VERSION) {
		throw new Error(`Review setup state ${path} must use ${REVIEW_SETUP_STATE_VERSION}.`)
	}
	if (
		typeof value.startedAt !== "number" ||
		!Number.isFinite(value.startedAt) ||
		(value.cutoffAt !== undefined && (typeof value.cutoffAt !== "number" || !Number.isFinite(value.cutoffAt))) ||
		typeof value.cutoffFired !== "boolean" ||
		!Array.isArray(value.worktrees)
	) {
		throw new Error(`Review setup state ${path} has invalid timing or worktree metadata.`)
	}
	for (const note of value.worktrees) {
		if (
			!object(note) ||
			typeof note.worktree !== "string" ||
			typeof note.path !== "string" ||
			typeof note.note !== "string" ||
			!["ready", "failed", "skipped", "not_finished", "not_reported", "static"].includes(String(note.status))
		) {
			throw new Error(`Review setup state ${path} has an invalid worktree entry.`)
		}
	}
}

function assertOrchestrationState(value: unknown, path: string): asserts value is ReviewOrchestrationState {
	if (!object(value) || value.schema_version !== REVIEW_ORCHESTRATION_STATE_VERSION) {
		throw new Error(`Review orchestration state ${path} must use ${REVIEW_ORCHESTRATION_STATE_VERSION}.`)
	}
	if (
		!["setup", "lenses", "follow-ups", "submitting", "complete", "failed"].includes(String(value.phase)) ||
		typeof value.execute !== "boolean" ||
		typeof value.lensesStarted !== "boolean" ||
		!validAgentSession(value.orchestrator) ||
		!Array.isArray(value.followUps) ||
		!value.followUps.every(validFollowUp)
	) {
		throw new Error(`Review orchestration state ${path} has invalid phase, execution, or agent metadata.`)
	}
	if (
		!object(value.suiteOutcome) ||
		!["full", "partial", "not_run"].includes(String(value.suiteOutcome.status)) ||
		typeof value.suiteOutcome.note !== "string"
	) {
		throw new Error(`Review orchestration state ${path} has an invalid suite outcome.`)
	}
	if (
		!stringArray(value.unresolvedQuestions) ||
		(value.resolvedEnvironmentGaps !== undefined && !stringArray(value.resolvedEnvironmentGaps))
	) {
		throw new Error(`Review orchestration state ${path} has invalid question or environment-gap metadata.`)
	}
}

export async function readReviewOrchestrationState(outputDir: string): Promise<ReviewOrchestrationState | undefined> {
	const path = reviewPanelPaths(outputDir).orchestrationPath
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"))
		assertOrchestrationState(value, path)
		return value
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

export async function readReviewSetupState(outputDir: string): Promise<ReviewSetupState | undefined> {
	const path = reviewPanelPaths(outputDir).setupPath
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"))
		assertSetupState(value, path)
		return value
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

/** Small serialized sidecar writer. panel.json remains the source of truth for
 * lenses, candidates, reconciliation, and public coverage. */
export class ReviewOrchestrationStore {
	private setupTail: Promise<void> = Promise.resolve()
	private orchestrationTail: Promise<void> = Promise.resolve()

	private constructor(
		readonly outputDir: string,
		private setup: ReviewSetupState,
		private orchestration: ReviewOrchestrationState,
	) {}

	static async create(
		outputDir: string,
		state: { setup: ReviewSetupState; orchestration: ReviewOrchestrationState },
	): Promise<ReviewOrchestrationStore> {
		await Promise.all([
			writeReviewJson(reviewPanelPaths(outputDir).setupPath, state.setup),
			writeReviewJson(reviewPanelPaths(outputDir).orchestrationPath, state.orchestration),
		])
		return new ReviewOrchestrationStore(outputDir, state.setup, state.orchestration)
	}

	static async load(outputDir: string): Promise<ReviewOrchestrationStore> {
		const [setup, orchestration] = await Promise.all([
			readReviewSetupState(outputDir),
			readReviewOrchestrationState(outputDir),
		])
		if (!setup || !orchestration) throw new Error("Review orchestration state is incomplete.")
		return new ReviewOrchestrationStore(outputDir, setup, orchestration)
	}

	/** Recover the small crash window between panel.json and durable worktree metadata. */
	static async recover(
		outputDir: string,
		options: { execute: boolean; lensesStarted: boolean },
	): Promise<ReviewOrchestrationStore> {
		const [setup, savedOrchestration] = await Promise.all([
			readReviewSetupState(outputDir),
			readReviewOrchestrationState(outputDir),
		])
		if (setup && savedOrchestration) return ReviewOrchestrationStore.load(outputDir)
		const recoveredSetup: ReviewSetupState = setup ?? {
			schema_version: REVIEW_SETUP_STATE_VERSION,
			startedAt: 0,
			cutoffFired: false,
			worktrees: [],
		}
		const recoveredOrchestration: ReviewOrchestrationState = savedOrchestration ?? {
			schema_version: REVIEW_ORCHESTRATION_STATE_VERSION,
			phase: "failed",
			execute: options.execute,
			lensesStarted: options.lensesStarted,
			orchestrator: { id: "orchestrator", status: "cancelled", worktreePath: "" },
			followUps: [],
			suiteOutcome: { status: "not_run", note: "No orchestrator test outcome was recovered after a crash." },
			unresolvedQuestions: [],
			resolvedEnvironmentGaps: [],
		}
		await Promise.all([
			...(setup ? [] : [writeReviewJson(reviewPanelPaths(outputDir).setupPath, recoveredSetup)]),
			...(savedOrchestration
				? []
				: [writeReviewJson(reviewPanelPaths(outputDir).orchestrationPath, recoveredOrchestration)]),
		])
		return new ReviewOrchestrationStore(outputDir, recoveredSetup, recoveredOrchestration)
	}

	get setupState(): ReviewSetupState {
		return this.setup
	}

	get orchestrationState(): ReviewOrchestrationState {
		return this.orchestration
	}

	updateSetup(mutator: (state: ReviewSetupState) => void): Promise<void> {
		const operation = this.setupTail
			.catch(() => {})
			.then(async () => {
				const next = structuredClone(this.setup)
				mutator(next)
				await writeReviewJson(reviewPanelPaths(this.outputDir).setupPath, next)
				this.setup = next
			})
		this.setupTail = operation
		return operation
	}

	updateOrchestration(mutator: (state: ReviewOrchestrationState) => void): Promise<void> {
		const operation = this.orchestrationTail
			.catch(() => {})
			.then(async () => {
				const next = structuredClone(this.orchestration)
				mutator(next)
				await writeReviewJson(reviewPanelPaths(this.outputDir).orchestrationPath, next)
				this.orchestration = next
			})
		this.orchestrationTail = operation
		return operation
	}

	async idle(): Promise<void> {
		await Promise.all([this.setupTail, this.orchestrationTail])
	}
}

export async function writeReviewCoverageArtifact(
	outputDir: string,
	coverage: ReviewCoverage,
	environmentGaps: readonly EnvironmentGap[],
	encounteredEnvironmentGaps: readonly ReviewEncounteredEnvironmentGap[] = [],
): Promise<void> {
	const [setup, orchestration] = await Promise.all([
		readReviewSetupState(outputDir),
		readReviewOrchestrationState(outputDir),
	])
	if (!setup || !orchestration) return
	await writeReviewJson(reviewPanelPaths(outputDir).coveragePath, {
		schema_version: "review-orchestration-coverage/v1",
		coverage,
		static: !orchestration.execute,
		setup_failures: setup.worktrees.filter(
			(entry) => entry.worktree !== "orchestrator" && ["failed", "not_finished"].includes(entry.status),
		),
		setup_status_unknown: setup.worktrees.filter(
			(entry) => entry.worktree !== "orchestrator" && entry.status === "not_reported",
		),
		environment_gaps: environmentGaps,
		environment_gaps_encountered: encounteredEnvironmentGaps,
		follow_ups: orchestration.followUps,
		suite_outcome: orchestration.suiteOutcome,
		unresolved_questions: orchestration.unresolvedQuestions,
	})
}
