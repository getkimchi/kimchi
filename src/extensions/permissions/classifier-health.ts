import type { Api, Model } from "@earendil-works/pi-ai"
import { CLASSIFIER_MODEL_IDS } from "./classifier-models.js"
import {
	type ClassifierDegradedPayload,
	type ClassifierUnavailablePayload,
	PERMISSION_EVENTS,
} from "./permissions-events.js"
import type { ClassifierFailureCode, ClassifierResult } from "./types.js"

type ClassifierHealth =
	| {
			channel: typeof PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE
			payload: ClassifierUnavailablePayload
			message: string
			/** Dedup key for once-per-session warnings: one per distinct notification copy. */
			notifyKey: string
	  }
	| {
			// A fallback model answered or a model ref is missing. The call was
			// still classified, so this is an event only: nothing is shown.
			channel: typeof PERMISSION_EVENTS.CLASSIFIER_DEGRADED
			payload: ClassifierDegradedPayload
	  }

// Fixed outage copy. Never interpolate provider/model text into these —
// the failure reason from the ladder is diagnostic-only and must not reach
// the model, the prompt, or the user (guarded by SENTINEL_SECRET tests).

/** Prompt subtitle shown when the classifier failed and the user is asked instead. */
export const CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE =
	"Permission classifier unavailable — your confirmation is needed for this call."

/** Prompt subtitle when a subagent's call is escalated to the parent session
 *  because its classifier failed. */
export const CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE =
	"The permission classifier is unavailable, so this subagent's call needs your approval."

/** Prompt subtitle when no supported classifier model is available. */
export const CLASSIFIER_NO_MODEL_PROMPT_SUBTITLE =
	"Auto mode has no model to check this call, so your confirmation is needed."

/** Subagent variant, shown in the parent session. */
export const CLASSIFIER_NO_MODEL_SUBAGENT_PROMPT_SUBTITLE =
	"Auto mode has no model to check this subagent's call, so it needs your approval."

/** Pick the prompt subtitle for a failed classification. */
export function classifierPromptSubtitle(failureCode: ClassifierFailureCode | undefined, forSubagent: boolean): string {
	if (failureCode === "no_candidates") {
		return forSubagent ? CLASSIFIER_NO_MODEL_SUBAGENT_PROMPT_SUBTITLE : CLASSIFIER_NO_MODEL_PROMPT_SUBTITLE
	}
	return forSubagent ? CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE : CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE
}

/** Block reason handed to the model when the classifier failed and nobody can confirm the call. */
export const CLASSIFIER_UNAVAILABLE_BLOCK_REASON =
	"Blocked: the permission classifier is temporarily unavailable and nobody can confirm this call here. " +
	"The call did not run. Do not retry it in a loop — continue with work that needs no approval, or stop " +
	"and report to the user that the classifier is unavailable."

/** Subagent guidance appended to a block reason when the blocked session is a worker. */
export const CLASSIFIER_SUBAGENT_GUIDANCE =
	" Report this to the main agent so it can run the step itself with the user's confirmation."

/** Subagent variant of the outage reason: the child cannot prompt anyone, but the main agent can. */
export const CLASSIFIER_UNAVAILABLE_BLOCK_REASON_SUBAGENT =
	CLASSIFIER_UNAVAILABLE_BLOCK_REASON + CLASSIFIER_SUBAGENT_GUIDANCE

/** No API key (no_api_key): a setup problem, not an outage. */
export const CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON =
	"Blocked: the permission classifier is not configured in this environment (no Kimchi API key " +
	"is available). The call did not run. Do not retry it in a loop — fix the classifier " +
	"configuration, add an allow rule (/permissions), or stop and report to the user that permission " +
	"checking cannot run."

/** No supported model in the catalog (no_candidates): only an admin or an allow rule can help. */
export const CLASSIFIER_NO_MODEL_BLOCK_REASON =
	"Blocked: no model is available to check this call. The call did not run. Do not retry it. Tell the user " +
	"that a Kimchi admin must enable a supported model, or that they can add an allow rule."

/** Per-input class (invalid_output): the backend answered, so one retry is acceptable. */
export const CLASSIFIER_INVALID_OUTPUT_BLOCK_REASON =
	"Blocked: the permission classifier returned an unparseable answer for this call. The call did not run. " +
	"One retry is acceptable; if it fails again, stop and report to the user that the classifier is " +
	"misbehaving, and continue with work that needs no approval."

/**
 * Pick the block reason for a failed classification. Transport-class codes
 * get the outage copy, static setup problems get actionable configuration
 * copy, and a per-input parse failure allows one retry. The subagent guidance
 * is appended when the blocked session is a worker.
 */
export function classifierBlockReason(failureCode: ClassifierFailureCode | undefined, isWorker: boolean): string {
	const base =
		failureCode === "no_api_key"
			? CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON
			: failureCode === "no_candidates"
				? CLASSIFIER_NO_MODEL_BLOCK_REASON
				: failureCode === "invalid_output"
					? CLASSIFIER_INVALID_OUTPUT_BLOCK_REASON
					: CLASSIFIER_UNAVAILABLE_BLOCK_REASON
	return isWorker ? base + CLASSIFIER_SUBAGENT_GUIDANCE : base
}

/**
 * Bounded code tail appended to outage block reasons so downstream tool-error
 * telemetry can recover the failure code. Enum values only — never provider text.
 */
export function classifierBlockReasonCodeTail(failureCode: ClassifierFailureCode | undefined): string {
	return failureCode ? ` (code=${failureCode})` : ""
}

/** How to carry on while the classifier cannot decide: the same two routes in every notice. */
const CLASSIFIER_BLOCKED_WAYS_OUT = "run the step in the main session or add an allow rule (/permissions)"

/**
 * Per-blocked-call user notice, worded for the cause. Tool name only — no
 * command text or path (same privacy stance as the health events above).
 */
export function classifierBlockedNotice(toolName: string, failureCode: ClassifierFailureCode | undefined): string {
	if (failureCode === "no_api_key") {
		return (
			`Permission classifier has no Kimchi API key — ${toolName} was blocked. To continue now, set ` +
			"KIMCHI_API_KEY or add an allow rule (/permissions)."
		)
	}
	if (failureCode === "no_candidates") {
		return (
			`${toolName} was blocked. Auto mode has no model to check it. Ask your Kimchi admin to enable one of: ` +
			`${CLASSIFIER_MODEL_IDS.join(", ")}. To continue now, add an allow rule to permissions.json.`
		)
	}
	if (failureCode === "invalid_output") {
		return (
			`Permission classifier returned an unusable answer — ${toolName} was blocked. To continue now, ` +
			`${CLASSIFIER_BLOCKED_WAYS_OUT}.`
		)
	}
	return (
		`Permission classifier unavailable — ${toolName} was blocked. Calls that need classification are blocked ` +
		`until it recovers. To continue now, ${CLASSIFIER_BLOCKED_WAYS_OUT}.`
	)
}

const CLASSIFIER_UNAVAILABLE_NOTICE =
	"Permissions classifier unavailable. Calls requiring classification need confirmation or are blocked without a UI."

/** Codes with their own notice. All other codes share the outage notice. */
const CLASSIFIER_SETUP_NOTICES: Partial<Record<ClassifierFailureCode, string>> = {
	no_api_key:
		"Permissions classifier has no Kimchi API key configured. Set KIMCHI_API_KEY to enable auto-approval; calls requiring classification will keep asking for confirmation (or are blocked without a UI).",
	no_candidates:
		"Auto mode cannot check tool calls. None of the models it needs is available to your account: " +
		`${CLASSIFIER_MODEL_IDS.join(", ")}. Kimchi will ask you before it runs these calls. To fix this, ask your ` +
		"Kimchi admin to enable one of them. For fewer prompts now, add an allow rule with /permissions.",
}

/** Info notice shown once when a breaker probe succeeds and the classifier recovers. */
export const CLASSIFIER_RECOVERED_NOTICE = "Permission classifier is back."

/** Keep free-form model/provider diagnostics out of health events and notifications. */
export function classifierHealth(
	result: ClassifierResult,
	candidates: readonly Model<Api>[],
	missingRefs: string[],
	signal?: AbortSignal,
): ClassifierHealth | undefined {
	if (signal?.aborted || result.failureCode === "aborted") return undefined
	if (!result.ok) {
		const failureCode = result.failureCode ?? (candidates.length ? "provider_error" : "no_candidates")
		// Fixed copy per failure code; never interpolate free-form diagnostics.
		const setupNotice = CLASSIFIER_SETUP_NOTICES[failureCode]
		return {
			channel: PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE,
			payload: { failureCode, missingRefs },
			// A code with its own notice needs its own key, or an earlier outage would hide it.
			notifyKey: setupNotice
				? `${PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE}:${failureCode}`
				: PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE,
			message: setupNotice ?? CLASSIFIER_UNAVAILABLE_NOTICE,
		}
	}
	if (result.usedModelId && (missingRefs.length > 0 || result.usedModelId !== candidates[0]?.id)) {
		return {
			channel: PERMISSION_EVENTS.CLASSIFIER_DEGRADED,
			payload: { usedModelId: result.usedModelId, missingRefs },
		}
	}
	return undefined
}
