export type PermissionMode = "default" | "plan" | "auto" | "yolo"

export interface PermissionModeMeta {
	label: string
	tuiLabel: string
	description: string
	color: "success" | "warning" | "error"
}

/** Where the effective permission mode came from in the resolution precedence. */
export type PermissionModeSource = "runtime" | "flag" | "env" | "config"

/** Who or what set the runtime permission mode. */
export type PermissionModeInitiatedBy = "user" | "ferment" | "system"

/** Named workspace scopes supplied by a trusted host to a worker. */
export interface WorkerWorkspaceRoots {
	/** Checkout that scopes command execution and consent-backed install paths. */
	checkoutRoot: string
	/**
	 * Additional project-local roots, such as scratch, for ordinary classifier decisions.
	 * Consent-backed install execution stays checkout-scoped and may use these roots
	 * only for output redirects.
	 */
	outputRoots: readonly string[]
}

export type RuleBehavior = "allow" | "deny"

export type RuleSource = "session" | "cli" | "local" | "project" | "user" | "builtin"

export interface Rule {
	toolName: string
	content?: string
	behavior: RuleBehavior
	source: RuleSource
}

export type ToolCategory = "readOnly" | "write" | "execute" | "network" | "unknown"

export type ClassifierVerdict = "safe" | "requires-confirmation"

/**
 * Risk score returned by the LLM classifier. It is shown in the permission
 * prompt, and a low score lets a "requires-confirmation" answer run where a
 * "safe" verdict would.
 */
export type RiskScore = "low" | "medium" | "high"

export type ClassifierFailureCode =
	| "no_candidates"
	/** No credentials configured for the candidate's provider; user-fixable (set the provider API key). */
	| "no_api_key"
	| "auth_unavailable"
	| "auth_timeout"
	| "timeout"
	| "provider_error"
	| "invalid_output"
	| "budget_exhausted"
	| "aborted"

export interface ClassifierResult {
	verdict: ClassifierVerdict
	reason: string
	/** True when the classifier LLM returned a parseable, well-formed verdict. */
	ok: boolean
	/** Risk score from the classifier LLM. Undefined when the classifier was not called or failed. */
	riskScore?: RiskScore
	/** True only when a host-supplied explicit user approval covers this call. */
	userApproved?: boolean
	/** Bare model ID that produced a valid verdict; absent on classifier failure. */
	usedModelId?: string
	/** Bounded diagnostic category suitable for health events; never provider/model text. */
	failureCode?: ClassifierFailureCode
}

export interface PermissionsConfig {
	defaultMode: PermissionMode
	allow: string[]
	deny: string[]
	classifierTimeoutMs: number
	classifierMaxTotalMs: number
}

/** Controller for session-scoped permission flags with subscription support. */
export interface SessionPermissionFlagController {
	getMode(): PermissionModeState
	setMode(mode: PermissionModeState, skipNotify?: boolean): void
	subscribe(listener: (changes: SessionPermissionFlagChanges) => void): () => void
}

export interface SessionPermissionFlagChanges {
	mode?: PermissionModeState
}

/** Why the permission mode changed. Persisted on permission_mode session
 * entries so exports/forensics can tell `user_shift_tab` apart from
 * programmatic transitions (ferment elevation, plan approval, …). The
 * in-process event bus already carries this on MODE_CHANGED; session log
 * entries historically dropped it, making accidental flips look
 * indistinguishable from deliberate ones. */
export type ModeChangeReason =
	| "user_shift_tab"
	| "ferment_elevation"
	| "ferment_restore"
	| "plan_approval"
	| "questionnaire_promotion"
	| "cloud_spawn_failed" // revert to plan mode when a cloud-agent spawn fails
	| "command"
	| "session_start"
	| "foreign_session_downgrade"
	| "org_policy"
	| "controller" // ACP/IDE SessionPermissionFlagController setMode callback

export interface PermissionModeState {
	mode: PermissionMode
	source: PermissionModeSource
	initiatedBy: PermissionModeInitiatedBy
	/** Set only on persisted session entries; runtime state may omit it. */
	reason?: ModeChangeReason
}
