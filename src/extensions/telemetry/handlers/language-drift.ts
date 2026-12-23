/**
 * Translates language-drift domain events into OTLP log records. Only the
 * closed vocabulary, counts and model ids listed below are forwarded.
 */

import { USER_SCRIPTS } from "../../language-drift/check.js"
import type { LanguageDriftDetectedPayload } from "../../language-drift/events.js"
import type { TelemetryContext } from "../session-context.js"

export const LANGUAGE_DRIFT_RECORD_NAME = "language_drift.detected"

export const LANGUAGE_DRIFT_TELEMETRY_ATTR_ALLOWLIST = [
	"outcome",
	"pinned",
	"user_script",
	"han_letters",
	"routed_model",
	"turn_index",
	"model",
	"after_tool_result",
	"thinking_level",
	"is_subagent",
	"interactive",
] as const

const USER_SCRIPT_SET = new Set<string>(USER_SCRIPTS)
const MODEL_ID = /^[A-Za-z0-9._:/-]{1,100}$/
const THINKING_LEVEL = /^[a-z]{1,16}$/

export function handleLanguageDriftDetected(ctx: TelemetryContext, raw: unknown): void {
	const payload = raw as Partial<LanguageDriftDetectedPayload> | null | undefined
	if (payload?.outcome !== "drift" && payload?.outcome !== "unsure") return
	const hanLetters = payload.han_letters
	if (typeof hanLetters !== "number" || !Number.isInteger(hanLetters) || hanLetters < 0) return
	const routedModel =
		typeof payload.routed_model === "string" && MODEL_ID.test(payload.routed_model) ? payload.routed_model : undefined
	const thinkingLevel =
		typeof payload.thinking_level === "string" && THINKING_LEVEL.test(payload.thinking_level)
			? payload.thinking_level
			: undefined
	ctx.emit(LANGUAGE_DRIFT_RECORD_NAME, {
		outcome: payload.outcome,
		pinned: payload.pinned === true,
		user_script:
			typeof payload.user_script === "string" && USER_SCRIPT_SET.has(payload.user_script)
				? payload.user_script
				: "other",
		han_letters: hanLetters,
		...(routedModel !== undefined ? { routed_model: routedModel } : {}),
		turn_index: ctx.turnIndex,
		...(ctx.currentModel !== "unknown" ? { model: ctx.currentModel } : {}),
		after_tool_result: payload.after_tool_result === true,
		...(thinkingLevel !== undefined ? { thinking_level: thinkingLevel } : {}),
		is_subagent: payload.is_subagent === true,
		interactive: payload.interactive === true,
	})
}
