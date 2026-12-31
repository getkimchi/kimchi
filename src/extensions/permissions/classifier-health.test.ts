import { describe, expect, it } from "vitest"
import { createModel } from "../__mocks__/model-registry.js"
import {
	CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON,
	CLASSIFIER_SUBAGENT_GUIDANCE,
	CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE,
	CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE,
	classifierBlockedNotice,
	classifierBlockReason,
	classifierHealth,
	classifierPromptSubtitle,
} from "./classifier-health.js"
import { DEFAULT_CLASSIFIER_CANDIDATE_REFS } from "./classifier-models.js"
import { PERMISSION_EVENTS } from "./permissions-events.js"
import type { ClassifierFailureCode, ClassifierResult } from "./types.js"

const primary = createModel("minimax-m3.1-flash")
const fallback = createModel("glm-5.3-flash")
const healthy: ClassifierResult = { verdict: "safe", ok: true, reason: "fine", usedModelId: primary.id }

function unavailableHealth(failureCode: ClassifierFailureCode) {
	const health = classifierHealth({ ...healthy, ok: false, reason: "SENTINEL_SECRET", failureCode }, [], [])
	if (health?.channel !== PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE) throw new Error("Expected unavailable health")
	return health
}

describe("classifierHealth", () => {
	it.each(["safe", "requires-confirmation"] as const)("treats primary %s as healthy", (verdict) => {
		expect(classifierHealth({ ...healthy, verdict }, [primary, fallback], [])).toBeUndefined()
	})

	it.each([
		{ candidates: [primary, fallback], missingRefs: [], usedModelId: fallback.id },
		{ candidates: [fallback], missingRefs: [DEFAULT_CLASSIFIER_CANDIDATE_REFS[0]], usedModelId: fallback.id },
		{ candidates: [primary], missingRefs: [DEFAULT_CLASSIFIER_CANDIDATE_REFS[1]], usedModelId: primary.id },
	])("reports successful fallback or reduced availability: $usedModelId", ({
		candidates,
		missingRefs,
		usedModelId,
	}) => {
		const health = classifierHealth({ ...healthy, usedModelId }, candidates, missingRefs)
		expect(health).toMatchObject({
			channel: PERMISSION_EVENTS.CLASSIFIER_DEGRADED,
			payload: { usedModelId, missingRefs },
		})
		expect(health).not.toHaveProperty("message")
		expect(health).not.toHaveProperty("notifyKey")
	})

	it("reports only unavailable when all models are missing", () => {
		expect(
			classifierHealth(
				{ ...healthy, ok: false, usedModelId: undefined, failureCode: "no_candidates" },
				[],
				[...DEFAULT_CLASSIFIER_CANDIDATE_REFS],
			),
		).toMatchObject({
			channel: PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE,
			payload: { failureCode: "no_candidates", missingRefs: [...DEFAULT_CLASSIFIER_CANDIDATE_REFS] },
		})
	})

	it("does not label cancellation as an outage", () => {
		expect(classifierHealth({ ...healthy, ok: false, failureCode: "aborted" }, [], [])).toBeUndefined()
		const controller = new AbortController()
		controller.abort()
		expect(classifierHealth({ ...healthy, ok: false }, [], [], controller.signal)).toBeUndefined()
	})

	it.each<ClassifierFailureCode>([
		"no_candidates",
		"no_api_key",
		"provider_error",
		"invalid_output",
		"auth_unavailable",
		"auth_timeout",
		"timeout",
		"budget_exhausted",
	])("never emits diagnostics containing secrets for %s", (failureCode) => {
		const health = classifierHealth(
			{ ...healthy, ok: false, reason: "SENTINEL_SECRET", failureCode },
			[primary],
			[DEFAULT_CLASSIFIER_CANDIDATE_REFS[1]],
		)
		expect(health?.payload).toEqual({ failureCode, missingRefs: [DEFAULT_CLASSIFIER_CANDIDATE_REFS[1]] })
		expect(JSON.stringify(health)).not.toContain("SENTINEL_SECRET")
	})

	it("selects actionable copy for no_api_key and generic copy otherwise", () => {
		const noKey = classifierHealth({ ...healthy, ok: false, failureCode: "no_api_key" }, [primary], [])
		if (noKey?.channel !== PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE) {
			throw new Error("Expected no_api_key health to be unavailable")
		}
		expect(noKey.message).toContain("KIMCHI_API_KEY")
		expect(noKey.notifyKey).toBe(`${PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE}:no_api_key`)
		const other = classifierHealth({ ...healthy, ok: false, failureCode: "provider_error" }, [primary], [])
		if (other?.channel !== PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE) {
			throw new Error("Expected provider_error health to be unavailable")
		}
		expect(other.message).not.toContain("KIMCHI_API_KEY")
		expect(other.notifyKey).toBe(PERMISSION_EVENTS.CLASSIFIER_UNAVAILABLE)
		expect(other.message).toBe(
			"Permissions classifier unavailable. Calls requiring classification need confirmation or are blocked without a UI.",
		)
	})

	it("explains a missing model with all supported names and no outage wording", () => {
		const { message } = unavailableHealth("no_candidates")
		expect(message).toBe(
			"Auto mode cannot check tool calls. None of the models it needs is available to your account: " +
				"minimax-m3.1-flash, ergo-1.0, glm-5.3-flash. Kimchi will ask you before it runs these calls. " +
				"To fix this, ask your Kimchi admin to enable one of them. For fewer prompts now, add an allow rule with /permissions.",
		)
		expect(message).not.toMatch(/unavailable|temporarily/i)
	})

	it("uses different notify keys for a missing model, a missing key and an outage", () => {
		const keys = (["no_candidates", "no_api_key", "timeout"] as const).map((code) => unavailableHealth(code).notifyKey)
		expect(new Set(keys).size).toBe(3)
	})

	it("keeps the outage and no_api_key notices unchanged", () => {
		expect(unavailableHealth("timeout").message).toBe(
			"Permissions classifier unavailable. Calls requiring classification need confirmation or are blocked without a UI.",
		)
		expect(unavailableHealth("no_api_key").message).toBe(
			"Permissions classifier has no Kimchi API key configured. Set KIMCHI_API_KEY to enable auto-approval; calls requiring classification will keep asking for confirmation (or are blocked without a UI).",
		)
		expect(classifierBlockedNotice("bash", "no_api_key")).toBe(
			"Permission classifier has no Kimchi API key — bash was blocked. To continue now, set KIMCHI_API_KEY or add an allow rule (/permissions).",
		)
		expect(classifierBlockedNotice("bash", "timeout")).toBe(
			"Permission classifier unavailable — bash was blocked. Calls that need classification are blocked until it recovers. To continue now, run the step in the main session or add an allow rule (/permissions).",
		)
	})
})

describe("classifier failure copy", () => {
	it("words the blocked-call notice and block reason for a missing model", () => {
		expect(classifierBlockedNotice("bash", "no_candidates")).toBe(
			"bash was blocked. Auto mode has no model to check it. Ask your Kimchi admin to enable one of: minimax-m3.1-flash, ergo-1.0, glm-5.3-flash. To continue now, add an allow rule to permissions.json.",
		)
		const reason =
			"Blocked: no model is available to check this call. The call did not run. Do not retry it. Tell the user that a Kimchi admin must enable a supported model, or that they can add an allow rule."
		expect(classifierBlockReason("no_candidates", false)).toBe(reason)
		expect(classifierBlockReason("no_candidates", true)).toBe(reason + CLASSIFIER_SUBAGENT_GUIDANCE)
	})

	it("names only the missing key in the no_api_key block reason", () => {
		const reason = classifierBlockReason("no_api_key", false)
		expect(reason).toBe(CLASSIFIER_NOT_CONFIGURED_BLOCK_REASON)
		expect(reason).toContain("no Kimchi API key")
		expect(reason).not.toMatch(/model/i)
	})

	it.each([
		["no_candidates", false, "Auto mode has no model to check this call, so your confirmation is needed."],
		["no_candidates", true, "Auto mode has no model to check this subagent's call, so it needs your approval."],
		["no_api_key", false, CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE],
		["timeout", false, CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE],
		["timeout", true, CLASSIFIER_UNAVAILABLE_SUBAGENT_PROMPT_SUBTITLE],
		[undefined, false, CLASSIFIER_UNAVAILABLE_PROMPT_SUBTITLE],
	] as const)("picks the prompt line for %s (subagent: %s)", (failureCode, forSubagent, line) => {
		expect(classifierPromptSubtitle(failureCode, forSubagent)).toBe(line)
	})
})
