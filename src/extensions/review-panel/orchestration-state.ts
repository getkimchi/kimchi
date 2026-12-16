import { readFile } from "node:fs/promises"
import { isNormalizedReviewSetupCwd, type ReviewSetupDeclaration } from "../review-runner/setup.js"
import type { EnvironmentGap, ReviewCoverage } from "../review-submit/store.js"
import { reviewPanelPaths, writeReviewJson } from "./output.js"

export const REVIEW_SETUP_STATE_VERSION = "review-setup/v2"
export const LEGACY_REVIEW_SETUP_STATE_VERSION = "review-setup/v1"
export const REVIEW_ORCHESTRATION_STATE_VERSION = "review-orchestration/v1"

const REVIEW_SETUP_STATUSES = [
	"prepared",
	"not_needed",
	"unavailable",
	"ready",
	"failed",
	"skipped",
	"not_finished",
	"not_reported",
	"static",
] as const
export type ReviewSetupStatus = (typeof REVIEW_SETUP_STATUSES)[number]

export interface ReviewSetupNote {
	worktree: string
	path: string
	status: ReviewSetupStatus
	/** Legacy/additional orchestrator context; never determines the tool profile. */
	note: string
	/** Coordinator-owned factual outcome. Optional only for pre-option-C state. */
	reason?: string
	logPath?: string
}

export interface ReviewSharedSetup {
	artifacts: string[]
	paths: string[]
	commands: string[]
}

export interface ReviewSetupState {
	schema_version: typeof REVIEW_SETUP_STATE_VERSION | typeof LEGACY_REVIEW_SETUP_STATE_VERSION
	startedAt: number
	cutoffAt?: number
	cutoffFired: boolean
	/** Optional for state written before coordinator-owned setup replay. */
	setup?: ReviewSetupDeclaration
	worktrees: ReviewSetupNote[]
}

const REVIEW_SUITE_OUTCOME_STATUSES = ["full", "partial", "not_run", "unknown"] as const
type ReviewSuiteOutcomeStatus = (typeof REVIEW_SUITE_OUTCOME_STATUSES)[number]

export interface ReviewSuiteOutcome {
	status: ReviewSuiteOutcomeStatus
	note: string
	/** Structured change/scoped-area test failure; absent in older submissions. */
	relevant_failures?: boolean
	/** Existing or change-added committed tests/commands that failed because of the change. */
	failing_commands?: string[]
}

export interface ReviewEncounteredEnvironmentGap extends EnvironmentGap {
	sources: Array<{ id: string; writer: string }>
	resolved: boolean
}

const REVIEW_AGENT_SESSION_STATUSES = ["running", "submitted", "failed", "cancelled"] as const
type ReviewAgentSessionStatus = (typeof REVIEW_AGENT_SESSION_STATUSES)[number]

export interface ReviewAgentSessionState {
	id: string
	status: ReviewAgentSessionStatus
	worktreePath: string
	sessionId?: string
	sessionFile?: string
	error?: string
}

const REVIEW_FOLLOW_UP_REVISIONS = ["head", "base"] as const
type ReviewFollowUpRevision = (typeof REVIEW_FOLLOW_UP_REVISIONS)[number]

export interface ReviewFollowUpState extends Omit<ReviewAgentSessionState, "status"> {
	/** Queued work belongs to the slot queue; pending older resumes may say running. */
	status: ReviewAgentSessionStatus | "queued"
	prompt: string
	revision: ReviewFollowUpRevision
}

const REVIEW_ORCHESTRATION_PHASES = ["setup", "lenses", "follow-ups", "submitting", "complete", "failed"] as const
type ReviewOrchestrationPhase = (typeof REVIEW_ORCHESTRATION_PHASES)[number]

export interface ReviewOrchestrationState {
	schema_version: typeof REVIEW_ORCHESTRATION_STATE_VERSION
	phase: ReviewOrchestrationPhase
	execute: boolean
	lensesStarted: boolean
	orchestrator: ReviewAgentSessionState
	followUps: ReviewFollowUpState[]
	/** Optional for compatibility with state written before shared setup. */
	shared?: ReviewSharedSetup
	/** Optional for compatibility with state written before change briefs. */
	changeBrief?: string
	suiteOutcome: ReviewSuiteOutcome
	/** True when a deadline reserve/cutoff cancelled unfinished lenses. */
	timeLimitReached?: boolean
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

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return values.some((option) => option === value)
}

function parseReviewStateJson(contents: string, path: string): unknown {
	try {
		return JSON.parse(contents)
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(`Could not parse review state ${path}: ${message}`, { cause: error })
	}
}

function validAgentSession(value: unknown, allowQueued = false): value is ReviewAgentSessionState {
	if (!object(value)) return false
	return (
		typeof value.id === "string" &&
		(isOneOf(REVIEW_AGENT_SESSION_STATUSES, value.status) || (allowQueued && value.status === "queued")) &&
		typeof value.worktreePath === "string" &&
		(value.sessionId === undefined || typeof value.sessionId === "string") &&
		(value.sessionFile === undefined || typeof value.sessionFile === "string") &&
		(value.error === undefined || typeof value.error === "string")
	)
}

function validSharedSetup(value: unknown): value is ReviewSharedSetup {
	return object(value) && ["artifacts", "paths", "commands"].every((field) => stringArray(value[field]))
}

function validSetupDeclaration(value: unknown): value is ReviewSetupDeclaration {
	if (!object(value) || typeof value.kind !== "string") return false
	if (value.kind === "not_needed" || value.kind === "unavailable") {
		return typeof value.reason === "string" && value.reason.length > 0 && value.reason.length <= 2000
	}
	return (
		value.kind === "recipe" &&
		Array.isArray(value.commands) &&
		value.commands.length >= 1 &&
		value.commands.length <= 20 &&
		value.commands.every(
			(command) =>
				object(command) &&
				typeof command.command === "string" &&
				command.command.length > 0 &&
				command.command.length <= 16_000 &&
				isNormalizedReviewSetupCwd(command.cwd),
		)
	)
}

function validFollowUp(value: unknown): value is ReviewFollowUpState {
	return (
		validAgentSession(value, true) &&
		"prompt" in value &&
		typeof value.prompt === "string" &&
		"revision" in value &&
		isOneOf(REVIEW_FOLLOW_UP_REVISIONS, value.revision)
	)
}

function assertSetupState(value: unknown, path: string): asserts value is ReviewSetupState {
	if (
		!object(value) ||
		(value.schema_version !== REVIEW_SETUP_STATE_VERSION && value.schema_version !== LEGACY_REVIEW_SETUP_STATE_VERSION)
	) {
		throw new Error(
			`Review setup state ${path} has unsupported schema version ${String(object(value) ? value.schema_version : value)}; supported versions are ${REVIEW_SETUP_STATE_VERSION} and ${LEGACY_REVIEW_SETUP_STATE_VERSION}.`,
		)
	}
	if (
		typeof value.startedAt !== "number" ||
		!Number.isFinite(value.startedAt) ||
		(value.cutoffAt !== undefined && (typeof value.cutoffAt !== "number" || !Number.isFinite(value.cutoffAt))) ||
		typeof value.cutoffFired !== "boolean" ||
		(value.setup !== undefined && !validSetupDeclaration(value.setup)) ||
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
			(note.reason !== undefined && typeof note.reason !== "string") ||
			(note.logPath !== undefined && typeof note.logPath !== "string") ||
			!isOneOf(REVIEW_SETUP_STATUSES, note.status)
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
		!isOneOf(REVIEW_ORCHESTRATION_PHASES, value.phase) ||
		typeof value.execute !== "boolean" ||
		typeof value.lensesStarted !== "boolean" ||
		!validAgentSession(value.orchestrator) ||
		!Array.isArray(value.followUps) ||
		!value.followUps.every(validFollowUp) ||
		(value.shared !== undefined && !validSharedSetup(value.shared)) ||
		(value.changeBrief !== undefined &&
			(typeof value.changeBrief !== "string" ||
				!value.changeBrief.trim() ||
				Buffer.byteLength(value.changeBrief, "utf8") > 8192))
	) {
		throw new Error(`Review orchestration state ${path} has invalid phase, execution, or agent metadata.`)
	}
	if (
		!object(value.suiteOutcome) ||
		!isOneOf(REVIEW_SUITE_OUTCOME_STATUSES, value.suiteOutcome.status) ||
		typeof value.suiteOutcome.note !== "string" ||
		(value.suiteOutcome.relevant_failures !== undefined && typeof value.suiteOutcome.relevant_failures !== "boolean") ||
		(value.suiteOutcome.failing_commands !== undefined && !stringArray(value.suiteOutcome.failing_commands))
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

const REVIEW_SETUP_FAILURE_STATUSES: readonly ReviewSetupStatus[] = ["failed", "not_finished", "unavailable"]
const DECIDED_REVIEW_SETUP_STATUSES: readonly ReviewSetupStatus[] = [
	"prepared",
	"not_needed",
	"unavailable",
	"failed",
	"static",
]

export function isDecidedReviewSetupStatus(status: ReviewSetupStatus): boolean {
	return DECIDED_REVIEW_SETUP_STATUSES.includes(status)
}

export function reviewSetupFailures(worktrees: readonly ReviewSetupNote[]): ReviewSetupNote[] {
	return worktrees.filter(
		(entry) => entry.worktree !== "orchestrator" && REVIEW_SETUP_FAILURE_STATUSES.includes(entry.status),
	)
}

export async function readReviewOrchestrationState(outputDir: string): Promise<ReviewOrchestrationState | undefined> {
	const path = reviewPanelPaths(outputDir).orchestrationPath
	try {
		const value = parseReviewStateJson(await readFile(path, "utf8"), path)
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
		const value = parseReviewStateJson(await readFile(path, "utf8"), path)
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
			suiteOutcome: { status: "unknown", note: "No relevant-test outcome was recovered after a crash." },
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
		setup_failures: reviewSetupFailures(setup.worktrees),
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
