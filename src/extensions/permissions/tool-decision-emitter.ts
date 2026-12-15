/**
 * Emits the `permissions:tool_decision` bus event: one per gated permission
 * decision, prompted or automatic.
 */

import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import {
	PERMISSION_EVENTS,
	type PermissionDecisionSourceDetail,
	type PermissionToolDecisionPayload,
} from "./permissions-events.js"
import type { ApprovalOutcome, CompoundApprovalOutcome } from "./prompts.js"
import type { PermissionMode, Rule } from "./types.js"

/** Config vs remembered-session rule for rule-driven decisions. */
export function ruleSourceDetail(rule: Rule | undefined): PermissionDecisionSourceDetail {
	return rule?.source === "session" ? "session_rule" : "rule"
}

type PermissionDecisionContext = Pick<
	PermissionToolDecisionPayload,
	"modeFlap" | "classifierFailureCode" | "classifier"
>

/** Attach optional per-call provenance, never mutable cross-call state. */
export function emitToolDecision(
	pi: ExtensionAPI,
	event: ToolCallEvent,
	permissionMode: PermissionMode,
	decision: "accept" | "reject",
	sourceDetail: PermissionDecisionSourceDetail,
	context: PermissionDecisionContext = {},
): void {
	const payload: PermissionToolDecisionPayload = {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		decision,
		sourceDetail,
		permissionMode,
		...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
		...(context.modeFlap ? { modeFlap: context.modeFlap } : {}),
		...(context.classifierFailureCode ? { classifierFailureCode: context.classifierFailureCode } : {}),
		...(context.classifier ? { classifier: context.classifier } : {}),
	}
	pi.events.emit(PERMISSION_EVENTS.TOOL_DECISION, payload)
}

/**
 * Map a prompt outcome to a tool_decision emission. "pick-per-subcommand" emits
 * nothing here — each segment's outcome is emitted individually in the loop.
 */
export function emitOutcomeDecision(
	pi: ExtensionAPI,
	event: ToolCallEvent,
	permissionMode: PermissionMode,
	kind: ApprovalOutcome["kind"] | CompoundApprovalOutcome["kind"],
	context: PermissionDecisionContext = {},
): void {
	switch (kind) {
		case "allow-once":
		case "allow-all-once":
			emitToolDecision(pi, event, permissionMode, "accept", "allow_once", context)
			return
		case "allow-remember":
		case "allow-all-remember":
			emitToolDecision(pi, event, permissionMode, "accept", "allow_remember", context)
			return
		case "allow-remember-wildcard":
			emitToolDecision(pi, event, permissionMode, "accept", "allow_remember_wildcard", context)
			return
		case "deny":
			emitToolDecision(pi, event, permissionMode, "reject", "deny", context)
			return
		case "denied-by-client":
			emitToolDecision(pi, event, permissionMode, "reject", "denied_by_client", context)
			return
		case "deny-with-feedback":
			emitToolDecision(pi, event, permissionMode, "reject", "deny_with_feedback", context)
			return
		case "aborted":
			emitToolDecision(pi, event, permissionMode, "reject", "abort", context)
			return
		case "pick-per-subcommand":
			return
	}
}
