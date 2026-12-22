import type { Api, Model } from "@earendil-works/pi-ai"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { ReviewAgentOptions, ReviewAgentSpawner } from "../review-runner/index.js"
import type {
	EnvironmentGap,
	FindingInput,
	ReviewCoverage,
	ReviewFindingRecord,
	ReviewReplyVerdict,
	ReviewSummaryRecord,
} from "../review-submit/store.js"
import type { ResolvedReviewScope, ResolvedReviewTarget } from "../review-targets/types.js"
import type { CustomReviewLensSource } from "./custom-lenses.js"
import type { ReviewLensId, ReviewPanelArguments, ReviewPanelSelectionInput } from "./lenses.js"

export const REVIEW_PANEL_STATE_VERSION = "review-panel/v1"
export const REVIEW_RECONCILIATION_REQUEST_VERSION = "review-reconciliation-request/v1"
export const REVIEW_RECONCILIATION_VERSION = "review-reconciliation/v1"

export const REVIEW_FINDING_ADMISSIONS = [
	"demonstrated_current_defect",
	"supported_path_failure",
	"critical_path_test_risk",
	"low_impact_discrepancy",
] as const

export const RECONCILIATION_TRIAGE_LIMITS = {
	originEvidenceCharacters: 2000,
	deliberateEvidenceCharacters: 2000,
	safetyBoundaryHarmCharacters: 2000,
	triggerNoteCharacters: 1000,
	contraryEvidenceCharacters: 2000,
	testSearchCharacters: 1000,
	discrepancyCharacters: 500,
	failingCommands: 50,
	failingCommandCharacters: 2000,
	summaryItems: 20,
	summaryTitleCharacters: 80,
	summaryPathCharacters: 512,
	summaryTextCharacters: 500,
	statedScopeEvidenceCharacters: 2000,
} as const

export type ReviewLensStatus = "queued" | "running" | "submitted" | "failed" | "cancelled"
export type ReviewPanelPhase = "setup" | "reviewing" | "reserve" | "reconciling" | "complete"

export interface ReviewPanelCandidate {
	id: string
	/** Fixed lens ID or bounded follow-up writer ID. */
	lens: string
	finding: ReviewFindingRecord
}

export interface ReviewLensRunState {
	id: ReviewLensId
	/** Custom display name; built-ins use their ID. */
	name?: string
	/** Config tier recorded with a custom lens at panel creation. */
	source?: CustomReviewLensSource
	writer: string
	status: ReviewLensStatus
	reasons: string[]
	candidateIds: string[]
	error?: string
	worktreePath?: string
}

export interface ReconciliationDecision {
	candidate_id: string
	disposition: "retained" | "merged" | "rejected"
	/** Identity of the semantic finding for retained/merged candidates. */
	finding?: string
	reason: string
}

export interface ReconciliationFindingVerification {
	/** Structured reason this finding is eligible for its submitted priority. */
	admission: (typeof REVIEW_FINDING_ADMISSIONS)[number]
	/** Short contrary-evidence check, including the supported caller or entry point examined. */
	contrary_evidence: string
	/** Outside-diff test search, or an explicit statement that this is not a missing-test claim. */
	test_search: string
	/** Concrete discrepancy required for a low-impact P4 observation; empty means drop. */
	discrepancy: string
}

export interface ReconciliationFindingTriage {
	origin: "introduced" | "pre_existing" | "unknown"
	origin_evidence: string
	trigger: "common" | "occasional" | "rare" | "contrived" | "attacker_controlled"
	trigger_note: string
	deliberate: boolean
	deliberate_evidence: string
	safety_boundary: boolean
	safety_boundary_harm: string
	/** Internal scope triage; absent in legacy submissions and never emitted in review-finding/v1. */
	stated_scope?: "within" | "non_goal" | "known_limit" | "done_when"
	stated_scope_evidence?: string
	/** Coordinator-derived non-blocking publication marker emitted as the optional deferred field. */
	deferred?: boolean
}

export interface ReconciliationPreExisting {
	title: string
	path: string
	/** Structured output requires a real anchor; unanchored items remain body-only. */
	line?: number
	note: string
}

export interface ReconciliationFinding
	extends Omit<
		FindingInput,
		"derived_from" | "origin" | "deferred" | "path" | "line" | "description" | "explanation" | "suggestion" | "type"
	> {
	id: string
	candidate_ids: string[]
	path?: FindingInput["path"]
	line?: FindingInput["line"]
	description?: FindingInput["description"]
	explanation?: FindingInput["explanation"]
	suggestion?: FindingInput["suggestion"]
	type?: FindingInput["type"]
	/** Evidence-based rationale required for retained single-candidate body corrections. */
	correction_reason?: string
	/** Required for P0–P3 and for a P4 that promotes to P3; optional for low-impact P4 and legacy records. */
	triage?: ReconciliationFindingTriage
	/** Required on every fresh finding; absent only in legacy cached records. Never published in review-finding/v1. */
	verification?: ReconciliationFindingVerification
}

export interface ReconciliationThread {
	thread_id: string
	body: string
	action: "resolve" | "reopen" | "none"
	verdict?: ReviewReplyVerdict
	evidence_kind?: "code_reference" | "existing_test" | "new_test" | "none"
	evidence?: string
	/** Current candidates equivalent to the earlier finding. They must be rejected in decisions. */
	equivalent_candidate_ids?: string[]
}

export interface SemanticReconciliation {
	schema_version: typeof REVIEW_RECONCILIATION_VERSION
	findings: ReconciliationFinding[]
	decisions: ReconciliationDecision[]
	threads: ReconciliationThread[]
	/** Additional base issues excluded from findings and verdict. */
	pre_existing?: ReconciliationPreExisting[]
	/** Bounded one-line notes for checked but deliberately unactioned rare cases. */
	edge_cases_considered?: string[]
	orchestration?: {
		summary: string
		/** Optional 1–2 sentence reader-facing account of areas reviewed and checks executed. */
		reviewed?: string
		suite_outcome: {
			status: "full" | "partial" | "not_run"
			note: string
			relevant_failures?: boolean
			failing_commands?: string[]
		}
		unresolved_questions: string[]
		/** Stable writer-local environment gap IDs resolved by orchestrator verification. */
		resolved_environment_gaps?: string[]
	}
}

export interface ReviewReconciliationState {
	status: "pending" | "fallback" | "reconciled"
	reason: string
	/** Digest of the ordered accepted candidates used for the current final checkpoint. */
	inputDigest?: string
	/** Digest of comments.json evaluated by this reconciliation, when present. */
	threadHistoryDigest?: string
	/** Digest of exact pr.md, intent.md, and the persisted brief used for scope decisions. */
	contextHistoryDigest?: string
	/** Complete source IDs per final finding; derived_from is capped only in the published file. */
	provenance?: Record<string, string[]>
	provenanceTruncatedCount?: number
	/** Semantic finding IDs with fully validated established-pattern evidence; absent in legacy state. */
	validatedRootCausePatternIds?: string[]
	semantic?: SemanticReconciliation
}

export interface ReviewPanelRunState {
	schema_version: typeof REVIEW_PANEL_STATE_VERSION
	scope: ResolvedReviewScope
	contextDir: string
	outputDir: string
	/** Review-scoped worker override captured at panel creation; absent means inherited/caller-owned. */
	permissionMode?: "auto" | "default"
	/** Normalized install consent from the original panel run. Optional for pre-existing v1 state. */
	allowInstall?: boolean
	panel: ReviewPanelArguments & {
		resolved: Array<{
			id: ReviewLensId
			name?: string
			source?: CustomReviewLensSource
			writer: string
			focus: string
			reasons: string[]
		}>
		requestedConcurrency: number
		slotCount: number
		/** Why this run selected its effective worker count. */
		concurrencyReason?: string
	}
	lenses: ReviewLensRunState[]
	candidates: ReviewPanelCandidate[]
	reconciliation: ReviewReconciliationState
	coverage: ReviewCoverage
}

export interface ReviewPanelLensProgress {
	id: ReviewLensId
	/** Custom display name; omitted for built-ins and when only an ID is carried on the wire. */
	name?: string
	source?: CustomReviewLensSource
	writer: string
	status: ReviewLensStatus
	reasons: string[]
	candidateCount: number
	error?: string
}

export interface ReviewPanelProgress {
	phase: ReviewPanelPhase
	lenses: ReviewPanelLensProgress[]
	counts: Record<ReviewLensStatus, number> & { candidates: number }
	coverage: ReviewCoverage
	reconciliation: Pick<ReviewReconciliationState, "status" | "reason">
}

export interface ReviewFollowUpProgress {
	id: string
	status: "queued" | "running" | "submitted" | "failed" | "cancelled"
	candidateCount: number
}

export type ReviewOrchestratorActivity =
	| "reading files"
	| "running commands"
	| "starting follow-up"
	| "follow-up running"
	| "waiting for reviewers"
	| "submitting findings"
	| "checking findings"
	| "reviewing findings"

/** Presentation-only orchestration detail shared by the TUI and JSON progress
 * projection. It stays separate from onProgress so ACP payloads remain unchanged. */
export interface ReviewOrchestrationProgress {
	phase: ReviewPanelPhase | "finalizing"
	followUps: ReviewFollowUpProgress[]
	fallback: boolean
	/** Latest bounded orchestrator activity hint, derived from existing tool events. */
	activity?: ReviewOrchestratorActivity
}

export interface ReviewPanelChildUsage {
	writer: string
	provider: string
	model: string
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number }
	parentToolCallId?: string
}

export interface ReviewPanelDroppedUsage extends ReviewPanelChildUsage {
	reason: "deadline"
}

export interface ReviewPanelModelOptions extends ReviewAgentOptions {
	model?: Model<Api>
}

export interface RunReviewPanelOptions extends ReviewPanelSelectionInput {
	ctx: ExtensionContext
	pi: ExtensionAPI
	target: ResolvedReviewTarget
	outputDir: string
	/** False selects a read-only tool profile and never registers Bash. */
	execute?: boolean
	/** Implicit executing mode scoped to this panel's workers only. */
	permissionMode?: "auto" | "default"
	/** Explicit review-scoped consent for dependency installation. */
	allowInstall?: boolean
	environmentGaps?: EnvironmentGap[]
	/** Absolute epoch-millisecond deadline, parsed by stage 5 from the manifest's RFC 3339 timestamp. */
	deadline?: number
	signal?: AbortSignal
	onProgress?: (progress: ReviewPanelProgress) => void
	onOrchestrationProgress?: (progress: ReviewOrchestrationProgress) => void
	/** TUI publication hook: called with the completed result before store/worktree cleanup. */
	onResultReady?: (result: ReviewPanelResult) => void
	/** Buffered per child/provider/model; the supplied signal aborts on delivery timeout and closure. */
	onChildUsage?: (usage: ReviewPanelChildUsage, signal: AbortSignal) => void | Promise<void>
	/** Deltas not delivered by the final deadline margin; a pending callback is never awaited past it. */
	onUsageDropped?: (dropped: ReviewPanelDroppedUsage) => void
	parentToolCallId?: string
	agent?: ReviewPanelModelOptions
	/** Override only for a test-owned worktree parent. */
	rootDir?: string
	/** @internal Real ReviewRunner with a deterministic child-script seam used by offline tests. */
	spawnAgent?: ReviewAgentSpawner
	/** @internal Test timing override; production reserves two minutes. */
	reconciliationReserveMs?: number
	/** @internal Test timing override; production grants 30 seconds for submissions. */
	submitGraceMs?: number
	/** @internal Test timing override; production allows one second for post-cancel settlement. */
	cancellationGraceMs?: number
	/** Scheduling margin reserved for final artifacts and closure before deadline; default 5000 ms, non-negative. */
	finalWriteHeadroomMs?: number
}

export interface ReviewPanelIdentity {
	baseSha: string
	headSha: string
	checkoutPath: string
	contextDir: string
	outputDir: string
}

export interface ReviewPanelRestoredProgress {
	progress: ReviewPanelProgress
	orchestration: ReviewOrchestrationProgress
}

export interface WrapUpReviewPanelOptions {
	ctx: ExtensionContext
	pi: ExtensionAPI
	outputDir: string
	/** Stage 5 passes the new manifest identity. Deadline intentionally is not part of identity. */
	expected?: ReviewPanelIdentity
	execute?: boolean
	environmentGaps?: EnvironmentGap[]
	deadline?: number
	signal?: AbortSignal
	onProgress?: (progress: ReviewPanelProgress) => void
	onOrchestrationProgress?: (progress: ReviewOrchestrationProgress) => void
	/** Atomically restored durable state, before any live wrap-up progress. */
	onRestore?: (progress: ReviewPanelRestoredProgress) => void
	onChildUsage?: (usage: ReviewPanelChildUsage, signal: AbortSignal) => void | Promise<void>
	onUsageDropped?: (dropped: ReviewPanelDroppedUsage) => void
	parentToolCallId?: string
	agent?: ReviewPanelModelOptions
	rootDir?: string
	/** @internal */ spawnAgent?: ReviewAgentSpawner
	/** @internal Test-only bound used while cancelling same-process abandoned children; production allows one second. */
	cancellationGraceMs?: number
	/** Scheduling margin reserved for final artifacts and closure before deadline; default 5000 ms, non-negative. */
	finalWriteHeadroomMs?: number
}

/** Runtime-only path identities for transcript redaction. Never persisted as final report fields. */
export interface ReviewPresentationPaths {
	checkoutPaths: string[]
	scratchPaths: string[]
	reviewRoot?: string
}

export interface ReviewPanelResult {
	state: ReviewPanelRunState
	progress: ReviewPanelProgress
	findings: ReviewFindingRecord[]
	summary: ReviewSummaryRecord
	findingsPath: string
	summaryPath: string
	repliesPath?: string
	reviewPaths?: ReviewPresentationPaths
}

export type { ReviewCoverage, ReviewFindingRecord, ReviewPanelArguments, ReviewPanelSelectionInput }
