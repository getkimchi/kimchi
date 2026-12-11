/**
 * Translations for permission domain events (permissions extension) into OTLP
 * records. The permissions extension publishes facts on the pi.events bus;
 * this module converts them into telemetry, keeping telemetry decoupled from
 * permissions internals (same pattern as bash-tool-guard / loop-guard).
 */

import type {
	PermissionDecisionSourceDetail,
	PermissionToolDecisionPayload,
} from "../../permissions/permissions-events.js"
import { MODE_CHANGE_REASON_VALUES } from "../../permissions/permissions-events.js"
import { nestedAttrsFor } from "../helpers.js"
import type { TelemetryContext } from "../session-context.js"

export const TOOL_DECISION_EVENT = "claude_code.tool_decision"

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
const CLASSIFIER_SOURCE_DETAILS = new Set<PermissionDecisionSourceDetail>([
	"classifier",
	"user_approval",
	"classifier_no_ui",
])
const CLASSIFIER_VERDICT_SET = new Set<string>(["safe", "requires-confirmation"])
const RISK_SCORE_SET = new Set<string>(["low", "medium", "high"])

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

	// Classifier answer behind a classifier-driven decision. Each value is
	// exported only when it is a known enum value; an accept whose verdict is
	// "requires-confirmation" ran on a low or medium risk score.
	let classifierAttrs: Record<string, string> = {}
	const classifier = payload.classifier
	if (
		classifier &&
		CLASSIFIER_SOURCE_DETAILS.has(payload.sourceDetail) &&
		typeof classifier.verdict === "string" &&
		CLASSIFIER_VERDICT_SET.has(classifier.verdict)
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
			...modeFlapAttrs,
			...classifierAttrs,
			...nestedAttrs,
		},
		undefined, // no ExtensionContext — this fires from the pi.events bus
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
