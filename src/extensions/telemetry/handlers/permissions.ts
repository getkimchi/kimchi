/**
 * Translations for permission domain events (permissions extension) into OTLP
 * records. The permissions extension publishes facts on the pi.events bus;
 * this module converts them into telemetry, keeping telemetry decoupled from
 * permissions internals (same pattern as bash-tool-guard / loop-guard).
 */

import type {
	ClassifierCallOutcome,
	PermissionClassifierCallCompletedPayload,
	PermissionDecisionSourceDetail,
	PermissionToolDecisionPayload,
} from "../../permissions/permissions-events.js"
import {
	CLASSIFIER_CALL_OUTCOME_VALUES,
	CLASSIFIER_INVOCATION_KIND_VALUES,
	CLASSIFIER_VERDICT_VALUES,
	MODE_CHANGE_REASON_VALUES,
	PERMISSION_MODE_VALUES,
} from "../../permissions/permissions-events.js"
import type { ClassifierFailureCode, ClassifierVerdict } from "../../permissions/types.js"
import { nestedAttrsFor } from "../helpers.js"
import type { TelemetryContext } from "../session-context.js"

export const TOOL_DECISION_EVENT = "claude_code.tool_decision"
export const CLASSIFIER_CALL_COMPLETED_EVENT = "permission_classifier_call.completed"

/**
 * Official Claude Code `claude_code.tool_decision` `source` vocabulary (see
 * https://code.claude.com/docs/en/monitoring-usage). It is a closed enum, so
 * kimchi's automated gates map onto it: `config` for mode/rule/builtin
 * decisions, `hook` for the auto-mode classifier. The mode itself is carried
 * by `permission_mode`.
 */
type DecisionSource = "config" | "hook" | "user_permanent" | "user_temporary" | "user_abort" | "user_reject"

const DECISION_SOURCE: Record<PermissionDecisionSourceDetail, DecisionSource> = {
	yolo_bypass: "config",
	yolo_hard_block: "config",
	plan_readonly: "config",
	plan_gate: "config",
	builtin_safe: "config",
	bundled_skill_cli: "config",
	bundled_skill_dir_deny: "config",
	bridge_bundle_dir_deny: "config",
	readonly: "config",
	mcp_gateway_readonly: "config",
	mcp_readonly_annotation: "config",
	preapproved: "config",
	ferment_internal: "config",
	compound_rule: "config",
	rule: "config",
	session_rule: "config",
	questionnaire_promotion: "config",
	// Like the classifier, a decision made outside this session's own user.
	another_session: "hook",
	no_ui: "config",
	mode_flap: "config",
	classifier: "hook",
	user_approval: "user_temporary",
	classifier_no_ui: "hook",
	allow_once: "user_temporary",
	allow_remember: "user_permanent",
	allow_remember_wildcard: "user_permanent",
	deny: "user_reject",
	deny_with_feedback: "user_reject",
	denied_by_client: "user_reject",
	abort: "user_abort",
}

const MODE_CHANGE_REASON_SET = new Set<string>(MODE_CHANGE_REASON_VALUES)
/** Source details that may carry classifier facts: the unprompted
 * classifier-driven decisions (classifier, user_approval, classifier_no_ui)
 * and the interactive prompt outcomes a requires-confirmation verdict opened
 * — a user allowing, denying or aborting a medium/high prompt keeps the
 * facts, as does a prompt settled by another session. Unrelated decisions
 * omit the attributes. */
const CLASSIFIER_FACT_SOURCE_DETAILS = new Set<PermissionDecisionSourceDetail>([
	"classifier",
	"user_approval",
	"classifier_no_ui",
	"another_session",
	"allow_once",
	"allow_remember",
	"allow_remember_wildcard",
	"deny",
	"deny_with_feedback",
	"denied_by_client",
	"abort",
])
const RISK_SCORE_SET = new Set<string>(["low", "medium", "high"])

/** Single exhaustive adapter from classifier taxonomy to analytics outcomes.
 * An added source code breaks compilation until semantics are considered.
 * Aborted is user cancellation, never provider failure; the remaining codes are
 * runtime-checkable analytic failure/exception causes. */
const CLASSIFIER_FAILURE_OUTCOMES: Record<ClassifierFailureCode, "failed" | "aborted"> = {
	no_candidates: "failed",
	no_api_key: "failed",
	auth_unavailable: "failed",
	auth_timeout: "failed",
	timeout: "failed",
	provider_error: "failed",
	invalid_output: "failed",
	budget_exhausted: "failed",
	aborted: "aborted",
}

const CLASSIFIER_OUTCOMES = new Set<ClassifierCallOutcome>(CLASSIFIER_CALL_OUTCOME_VALUES)
const INVOCATION_KINDS = new Set<PermissionClassifierCallCompletedPayload["invocationKind"]>(
	CLASSIFIER_INVOCATION_KIND_VALUES,
)
const VERDICTS = new Set<ClassifierVerdict>(CLASSIFIER_VERDICT_VALUES)
const PERMISSION_MODES = new Set(PERMISSION_MODE_VALUES)

function isKnownFailureCode(raw: unknown): raw is ClassifierFailureCode {
	return typeof raw === "string" && Object.hasOwn(CLASSIFIER_FAILURE_OUTCOMES, raw)
}

function decisionFailureCode(raw: unknown): Exclude<ClassifierFailureCode, "aborted"> | undefined {
	return isKnownFailureCode(raw) && raw !== "aborted" ? raw : undefined
}

function isClassifierOutcome(raw: unknown): raw is ClassifierCallOutcome {
	return typeof raw === "string" && CLASSIFIER_OUTCOMES.has(raw as ClassifierCallOutcome)
}

function isInvocationKind(raw: unknown): raw is PermissionClassifierCallCompletedPayload["invocationKind"] {
	return (
		typeof raw === "string" && INVOCATION_KINDS.has(raw as PermissionClassifierCallCompletedPayload["invocationKind"])
	)
}

/**
 * Emit one `claude_code.tool_decision` log record per permission decision.
 *
 * Naming note: the official Claude Code attribute for the decision origin is
 * `source`, but TelemetryContext.emit spreads the session-origin `source`
 * ("cli"/"acp") AFTER event attributes, so it would overwrite ours. The
 * decision origin therefore goes out as `decision_source`; downstream
 * consumers (PostHog mapping) must use that key. `source` on the record
 * remains the session origin, consistent with every other kimchi event.
 *
 * Privacy: only enums and the provider-issued tool-call id are exported.
 */
export function handleToolDecision(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<PermissionToolDecisionPayload> | undefined
	if (!payload?.toolCallId || !payload.toolName || !payload.sourceDetail || !payload.permissionMode) return
	if (payload.decision !== "accept" && payload.decision !== "reject") return
	// Drop out-of-contract values rather than exporting them.
	if (!Object.hasOwn(DECISION_SOURCE, payload.sourceDetail)) return
	const decisionSource = DECISION_SOURCE[payload.sourceDetail]

	// Mode-flap diagnostics (typed optional payload, explicitly forwarded):
	// count includes repeated sources; sources are serialized as a sorted,
	// deduplicated comma-separated set of enum-validated values, bounded by
	// the enum size. Correlates with the canonical `Permission mode flap` error
	// via tool_use_id.
	let modeFlapAttrs: Record<string, string | number> = {}
	if (payload.modeFlap && payload.sourceDetail === "mode_flap") {
		const sources = [...new Set(payload.modeFlap.modeChangeSources)]
			.filter((s): s is (typeof MODE_CHANGE_REASON_VALUES)[number] => MODE_CHANGE_REASON_SET.has(s))
			.sort()
		modeFlapAttrs = {
			mode_change_count: payload.modeFlap.modeChangeCount,
			mode_change_sources: sources.join(","),
		}
	}

	// Classifier answer behind a decision that followed a successful
	// classification — an unprompted approval/block or a prompt outcome the
	// verdict opened. Each value is exported only when it is a known enum
	// value; only an unprompted accept with verdict "requires-confirmation"
	// implies a low risk score — a user may accept a medium/high prompt.
	let classifierAttrs: Record<string, string> = {}
	const classifier = payload.classifier
	if (
		classifier &&
		CLASSIFIER_FACT_SOURCE_DETAILS.has(payload.sourceDetail) &&
		typeof classifier.verdict === "string" &&
		VERDICTS.has(classifier.verdict)
	) {
		classifierAttrs = {
			classifier_verdict: classifier.verdict,
			...(typeof classifier.riskScore === "string" && RISK_SCORE_SET.has(classifier.riskScore)
				? { classifier_risk_score: classifier.riskScore }
				: {}),
		}
	}

	// Nested-call attribution: present when the gated call was issued by another
	// tool (e.g. a codemode script) — the auto-mode permission-friction signal.
	const nestedAttrs = nestedAttrsFor(payload.parentToolCallId)

	tm.emit(
		TOOL_DECISION_EVENT,
		{
			tool_name: payload.toolName,
			tool_use_id: payload.toolCallId,
			decision: payload.decision,
			decision_source: decisionSource,
			source_detail: payload.sourceDetail,
			permission_mode: payload.permissionMode,
			...(decisionFailureCode(payload.classifierFailureCode)
				? { classifier_failure_code: decisionFailureCode(payload.classifierFailureCode) }
				: {}),
			...modeFlapAttrs,
			...classifierAttrs,
			...nestedAttrs,
		},
		undefined, // no ExtensionContext — this fires from the pi.events bus
		{ model: acceptRateModel(tm) },
	)
}

/** Convert one classifier invocation, including a breaker-suppressed failure.
 * This is observability only. The adapter allowlists every field and never
 * exports the classifier's reason, tool input, or provider diagnostics. */
export function handleClassifierCallCompleted(tm: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<PermissionClassifierCallCompletedPayload> | undefined
	if (!payload?.toolCallId || typeof payload.toolCallId !== "string") return
	if (!payload.toolName || typeof payload.toolName !== "string") return
	if (!payload.permissionMode || !PERMISSION_MODES.has(payload.permissionMode)) return
	if (!isInvocationKind(payload.invocationKind)) return
	if (typeof payload.durationMs !== "number" || !Number.isFinite(payload.durationMs) || payload.durationMs < 0) return
	if (typeof payload.success !== "boolean" || typeof payload.fromBreaker !== "boolean") return
	if (!isClassifierOutcome(payload.outcome)) return
	if (payload.success !== (payload.outcome === "success")) return
	if (payload.failureCode !== undefined && !isKnownFailureCode(payload.failureCode)) return
	if (payload.verdict !== undefined && !VERDICTS.has(payload.verdict)) return
	if (payload.classifierModelId !== undefined && typeof payload.classifierModelId !== "string") return
	if (payload.outcome === "success" && (!payload.verdict || !VERDICTS.has(payload.verdict))) return
	if (payload.outcome !== "success" && payload.verdict !== undefined) return
	if (payload.outcome === "aborted" && payload.failureCode !== "aborted") return
	if (payload.outcome === "failed" && payload.failureCode === "aborted") return
	if ((payload.outcome === "breaker_cached_failure") !== payload.fromBreaker) return
	if (payload.outcome === "exception" && payload.failureCode !== "provider_error") return

	tm.emit(
		CLASSIFIER_CALL_COMPLETED_EVENT,
		{
			schema_version: 1,
			tool_use_id: payload.toolCallId,
			tool_name: payload.toolName,
			permission_mode: payload.permissionMode,
			invocation_kind: payload.invocationKind,
			duration_ms: Math.round(payload.durationMs),
			success: payload.success,
			outcome: payload.outcome,
			from_breaker: payload.fromBreaker,
			...(payload.outcome === "success" && payload.verdict ? { verdict: payload.verdict } : {}),
			...(payload.outcome === "success" && payload.classifierModelId
				? { classifier_model: payload.classifierModelId.slice(0, 128) }
				: {}),
			...(payload.failureCode ? { failure_code: payload.failureCode } : {}),
		},
		undefined,
		{ model: acceptRateModel(tm) },
	)
}

/**
 * Model reported on the accept-rate record. `currentModel` tracks the
 * user-facing selection: under backend routing the assistant message keeps the
 * requested virtual id (`auto`/`auto-beta`) in `message.model` (the concrete
 * pick lives in `responseModel`), so no separate selection tracking is needed.
 */
function acceptRateModel(tm: TelemetryContext): string {
	return tm.currentModel
}
