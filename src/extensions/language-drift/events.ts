/**
 * Language-drift domain event channels published via pi.events.
 *
 * Privacy: payloads carry closed vocabularies, counts and a model id only,
 * never reply text, user text, file paths or the pinned value.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { DriftOutcome, UserScript } from "./check.js"

export const LANGUAGE_DRIFT_EVENTS = {
	/** One event per assistant message whose Chinese drift is drift or unsure. */
	DETECTED: "language_drift:detected",
} as const

/** customType of the session entry written next to each event. */
export const LANGUAGE_DRIFT_ENTRY_TYPE = "language_drift"

/** Kill switch for the check; unset means enabled. */
export const LANGUAGE_DRIFT_CHECK_DISABLE_FLAG = "KIMCHI_DISABLE_LANGUAGE_DRIFT_CHECK"

export const LANGUAGE_DRIFT_SCHEMA_VERSION = 1

export interface LanguageDriftEntry {
	schemaVersion: number
	outcome: Exclude<DriftOutcome, "ok">
	hanLetters: number
	userScript: UserScript
	pinned: boolean
	afterToolResult: boolean
	thinkingLevel: string
	/** The concrete model selected by routing, when it differs from the requested model. */
	routedModel?: string
}

export interface LanguageDriftDetectedPayload {
	outcome: Exclude<DriftOutcome, "ok">
	han_letters: number
	user_script: UserScript
	/** True when a reply language was pinned in the session. */
	pinned: boolean
	/** True when the message came right after a tool result (not right after the user's message). */
	after_tool_result: boolean
	/** The session's thinking level when the message was produced. */
	thinking_level: string
	/** The concrete model selected by routing, when it differs from the requested model. */
	routed_model?: string
	/** True when the check ran inside an agent worker (always false today). */
	is_subagent: boolean
	/** True in interactive sessions (UI present). */
	interactive: boolean
}

export function emitLanguageDriftDetected(pi: ExtensionAPI, payload: LanguageDriftDetectedPayload): void {
	try {
		pi.events.emit(LANGUAGE_DRIFT_EVENTS.DETECTED, payload)
	} catch {
		// Observation remains best-effort on hosts without a usable event bus.
	}
}
