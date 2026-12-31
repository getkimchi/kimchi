/**
 * Permission domain event channels published via pi.events.
 *
 * The permissions extension emits these events; any extension (including
 * external `-e` loaded ones) can subscribe via `pi.events.on(channel, handler)`.
 * This keeps permission lifecycle observations decoupled from the permissions
 * extension internals.
 *
 * Privacy: payloads carry structured fields only (tool name, mode, decision
 * type). Raw command text, file paths, and user feedback strings are intentionally
 * NOT emitted — mirroring the bash-tool-guard and loop-guard stance.
 *
 * Interception: these channels are notification-only (fire-and-forget).
 * The EventBus.emit() returns void. For interception/blocking, extensions
 * should use the upstream `pi.on("tool_call", ...)` event which supports
 * returning `{ block: true, reason }`.
 */

import type {
	ClassifierFailureCode,
	ClassifierVerdict,
	ModeChangeReason,
	PermissionMode,
	PermissionModeState,
	RiskScore,
	RuleSource,
} from "./types.js"

export const PERMISSION_EVENTS = {
	MODE_CHANGED: "permissions:mode_changed",
	BEFORE_PROMPT: "permissions:before_prompt",
	AFTER_DECISION: "permissions:after_decision",
	TOOL_DECISION: "permissions:tool_decision",
	CONFIG_LOADED: "permissions:config_loaded",
	PLAN_APPROVED: "permissions:plan_approved",
	CLASSIFIER_UNAVAILABLE: "permissions:classifier_unavailable",
	CLASSIFIER_DEGRADED: "permissions:classifier_degraded",
	CLASSIFIER_CALL_COMPLETED: "permissions:classifier_call_completed",
} as const

export type ClassifierCallOutcome = "success" | "failed" | "aborted" | "breaker_cached_failure" | "exception"
export type ClassifierInvocationKind = "primary" | "second_check"

/** Runtime vocabularies the analytics adapter accepts. The satisfies annotation
 * and Exclude guards stop future type additions from being silently filtered
 * out of telemetry. */
export const CLASSIFIER_CALL_OUTCOME_VALUES = [
	"success",
	"failed",
	"aborted",
	"breaker_cached_failure",
	"exception",
] as const satisfies readonly ClassifierCallOutcome[]
export const CLASSIFIER_INVOCATION_KIND_VALUES = [
	"primary",
	"second_check",
] as const satisfies readonly ClassifierInvocationKind[]
export const CLASSIFIER_VERDICT_VALUES = [
	"safe",
	"requires-confirmation",
] as const satisfies readonly ClassifierVerdict[]
export const PERMISSION_MODE_VALUES = ["default", "plan", "auto", "yolo"] as const satisfies readonly PermissionMode[]

const _ALL_CLASSIFIER_CALL_OUTCOMES_LISTED: Exclude<
	ClassifierCallOutcome,
	(typeof CLASSIFIER_CALL_OUTCOME_VALUES)[number]
> extends never
	? true
	: never = true
const _ALL_CLASSIFIER_INVOCATION_KINDS_LISTED: Exclude<
	ClassifierInvocationKind,
	(typeof CLASSIFIER_INVOCATION_KIND_VALUES)[number]
> extends never
	? true
	: never = true
const _ALL_CLASSIFIER_VERDICTS_LISTED: Exclude<
	ClassifierVerdict,
	(typeof CLASSIFIER_VERDICT_VALUES)[number]
> extends never
	? true
	: never = true
const _ALL_PERMISSION_MODES_LISTED: Exclude<PermissionMode, (typeof PERMISSION_MODE_VALUES)[number]> extends never
	? true
	: never = true

/** One invocation of the standalone permission classifier, not a session
 * model request. Counts records for LLM-call volume, never distinct tool ids:
 * a gate can legitimately invoke primary and second-check classifiers on the
 * same tool id. Provenance and timings only — no tool-input or model text. */
export interface PermissionClassifierCallCompletedPayload {
	toolCallId: string
	toolName: string
	permissionMode: PermissionMode
	invocationKind: ClassifierInvocationKind
	durationMs: number
	success: boolean
	outcome: ClassifierCallOutcome
	fromBreaker: boolean
	verdict?: ClassifierVerdict
	classifierModelId?: string
	failureCode?: ClassifierFailureCode
}

export interface ClassifierUnavailablePayload {
	failureCode: Exclude<ClassifierFailureCode, "aborted">
	missingRefs: string[]
}

export interface ClassifierDegradedPayload {
	usedModelId: string
	missingRefs: string[]
}

export type PermissionEventChannel = (typeof PERMISSION_EVENTS)[keyof typeof PERMISSION_EVENTS]

// ---------------------------------------------------------------------------
// Mode change
// ---------------------------------------------------------------------------

export interface PermissionModeChangedPayload {
	from: PermissionModeState
	to: PermissionModeState
	reason: ModeChangeReason
}

// ---------------------------------------------------------------------------
// Before / after prompt
// ---------------------------------------------------------------------------

export interface PermissionBeforePromptPayload {
	toolCallId: string
	toolName: string
	mode?: PermissionMode
	compound: boolean
	riskScore?: RiskScore
	classifierReason?: string
}

export type PermissionDecision =
	| "allow_once"
	| "allow_remember"
	| "allow_remember_wildcard"
	| "deny"
	| "deny_with_feedback"
	| "denied_by_client"
	| "aborted"
	| "pick_per_subcommand"

export interface PermissionAfterDecisionPayload {
	toolCallId: string
	toolName: string
	decision: PermissionDecision
	ruleAdded?: {
		toolName: string
		behavior: "allow" | "deny"
		source: RuleSource
	}
}

// ---------------------------------------------------------------------------
// Tool decision (every gated permission decision, not just prompts)
// ---------------------------------------------------------------------------

/**
 * Why the gate decided (kept deliberately enum-bounded — never per-rule or
 * free-form strings). Telemetry maps each value onto the official Claude Code
 * `claude_code.tool_decision` `source` vocabulary.
 */
export type PermissionDecisionSourceDetail =
	| "yolo_bypass"
	| "yolo_hard_block"
	| "plan_readonly"
	| "plan_gate"
	| "builtin_safe"
	| "bundled_skill_cli"
	| "bundled_skill_dir_deny"
	| "bridge_bundle_dir_deny"
	| "readonly"
	| "mcp_gateway_readonly"
	| "mcp_readonly_annotation"
	/** A host-spawned agent's pre-approved, narrowly scoped operation (see PermissionsExtensionOptions). */
	| "preapproved"
	| "ferment_internal"
	| "compound_rule"
	| "rule"
	| "session_rule"
	| "questionnaire_promotion"
	/** Decided by another session's agent or user (session messages), not by this session's user. */
	| "another_session"
	| "classifier"
	/** A classifier accept backed by a scoped, previously granted user approval. */
	| "user_approval"
	| "classifier_no_ui"
	| "no_ui"
	| "allow_once"
	| "allow_remember"
	| "allow_remember_wildcard"
	| "deny"
	| "deny_with_feedback"
	| "denied_by_client"
	| "abort"
	| "mode_flap"

/**
 * Emitted for EVERY permission decision the tool_call gate makes — prompts and
 * automatic allows/denies alike. Usually once per tool call, with two
 * exceptions that share the parent `toolCallId`:
 *  - a prompt abort followed by re-evaluation under a new mode emits the abort
 *    and the re-evaluated outcome;
 *  - a compound bash command settled per subcommand emits one decision per
 *    evaluated segment.
 *
 * Not emitted for the IDE diff-viewer deferral (default mode + IDE connected):
 * the decision is made inside the IDE.
 *
 * Privacy: structured enums + ids only. No command text, file paths, rule
 * contents, or user feedback strings.
 */
export interface PermissionToolDecisionPayload {
	toolCallId: string
	toolName: string
	decision: "accept" | "reject"
	sourceDetail: PermissionDecisionSourceDetail
	/** Permission mode the decision was made under (for prompts: when the prompt opened). */
	permissionMode: PermissionMode
	/** Set only when a failed classifier caused this prompt's decision.
	 * Ordinary prompts, valid safe/confirmation verdicts, and no-UI blocks
	 * intentionally omit it. An abort after the failure prompt was shown keeps
	 * the cause; a classifier abort itself carries no failure code. */
	classifierFailureCode?: Exclude<ClassifierFailureCode, "aborted">
	/** Present when the gated call was issued by another tool (e.g. a codemode
	 *  script); the call id is `<parent>/<n>`. */
	parentToolCallId?: string
	/** Present only on `mode_flap` rejections: which mode changes dismissed the
	 *  prompts of THIS tool call before the re-evaluation loop exhausted. Sources
	 *  are recorded per dismissal (repeats included); telemetry serializes them
	 *  as a sorted, deduplicated set. */
	modeFlap?: {
		/** Dismissal count, including repeated sources. */
		modeChangeCount: number
		/** Reason of each dismissal, in order. */
		modeChangeSources: ModeChangeReason[]
	}
	/** Present on decisions that follow a successful classification: what the
	 *  classifier answered. Enums only. Carried by the unprompted classifier
	 *  approvals/blocks (where an accept with verdict "requires-confirmation"
	 *  ran because its risk score was low) and by the prompt outcomes that a
	 *  requires-confirmation verdict opened — a user accepting or rejecting a
	 *  medium/high prompt keeps the facts. Never set on classifier-failure
	 *  prompts, which carry only classifierFailureCode. */
	classifier?: {
		verdict: ClassifierVerdict
		/** Absent when the classifier returned no valid score. */
		riskScore?: RiskScore
	}
}

/** Compile-time exhaustiveness guard: a ModeChangeReason union member that is
 *  not listed in MODE_CHANGE_REASON_VALUES fails this assignment — the
 *  telemetry filter can never silently drop a new reason. */
const _ALL_MODE_CHANGE_REASONS_LISTED: Exclude<
	ModeChangeReason,
	(typeof MODE_CHANGE_REASON_VALUES)[number]
> extends never
	? true
	: never = true

/** Runtime-validated ModeChangeReason vocabulary — consumers (telemetry)
 *  use it to drop out-of-contract values before export. The `satisfies` (not
 *  a `: readonly ModeChangeReason[]` annotation) keeps the literal union —
 *  an annotation widens it and silently disarms the exhaustiveness guard
 *  below. */
export const MODE_CHANGE_REASON_VALUES = [
	"user_shift_tab",
	"ferment_elevation",
	"ferment_restore",
	"plan_approval",
	"questionnaire_promotion",
	"cloud_spawn_failed",
	"command",
	"session_start",
	"foreign_session_downgrade",
	"org_policy",
	"controller",
] as const satisfies readonly ModeChangeReason[]

// ---------------------------------------------------------------------------
// Plan approved
// ---------------------------------------------------------------------------

/** Emitted when the user approves a plan-mode plan (the "Execute the plan locally"
 *  path). Subscribers use this to gate plan-progress reporting: pre-approval
 *  planning todos are the agent's scratchpad, not the plan itself. */
export interface PermissionPlanApprovedPayload {
	planPath?: string
}

// ---------------------------------------------------------------------------
// Config loaded
// ---------------------------------------------------------------------------

export interface PermissionConfigLoadedPayload {
	cwd: string
	ruleCount: number
	errors: string[]
}
