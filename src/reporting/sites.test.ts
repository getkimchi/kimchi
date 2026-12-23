import { describe, expect, it } from "vitest"
import type { LLMGatewayErrorReason } from "../llm-gateway-error.js"
import { isReason, isSite, type ReasonOf, SITES, type SiteId, sanitizeValues, type ValuesOf } from "./sites.js"

function assertNoMissingReason<_T extends never>(): void {}
assertNoMissingReason<Exclude<LLMGatewayErrorReason, ReasonOf<"model_request">>>()

const validReason: ReasonOf<"model_request"> = "bad_request"
const validExtensionValues: ValuesOf<"extension_error"> = { extension: "third_party", event: "message_end" }
// @ts-expect-error extension names are strings, not arbitrary primitives
const invalidExtensionValue: ValuesOf<"extension_load"> = { extension: 42 }
const validValues: ValuesOf<"model_request"> = {
	httpStatusCode: 400,
	retryable: false,
	attempts: 1,
	subagent: false,
	thirdPartyProvider: false,
	provider: "kimchi",
	model: "kimi-k3.1-pro",
	routedModel: "kimi-k3.1-pro:fast",
}
// @ts-expect-error undeclared sites are rejected at compile time
const invalidSite: SiteId = "other_site"
// @ts-expect-error undeclared reasons are rejected at compile time
const invalidReason: ReasonOf<"model_request"> = "other_reason"
// @ts-expect-error undeclared value keys are rejected at compile time
const invalidValueKey: ValuesOf<"model_request"> = { userProvider: "custom" }
// @ts-expect-error declared values retain their primitive type
const invalidValueType: ValuesOf<"model_request"> = { attempts: "1" }
void [
	validReason,
	validValues,
	validExtensionValues,
	invalidExtensionValue,
	invalidSite,
	invalidReason,
	invalidValueKey,
	invalidValueType,
]

describe("report site registry", () => {
	it("contains every gateway reason, the reporting-only validation reason, and the fallback", () => {
		expect(SITES.model_request.reasons).toHaveLength(15)
		expect(SITES.model_request.reasons).toContain("request_validation_failed")
		expect(SITES.model_request.reasons.at(-1)).toBe("unclassified")
	})

	it("declares the crash, startup, and extension sites with their distinct keys", () => {
		expect(SITES.crash).toEqual({
			reasons: ["uncaught_exception", "unhandled_rejection", "session_start_failed"],
			values: {},
			distinctBy: [],
			unhandled: true,
		})
		expect(SITES.startup).toEqual({ reasons: ["failed"], values: {}, distinctBy: [] })
		expect(SITES.extension_load.distinctBy).toEqual(["extension"])
		expect(SITES.extension_error.distinctBy).toEqual(["extension", "event"])
		expect(isReason("extension_error", "handler_failed")).toBe(true)
	})

	it("validates sites and reasons without using inherited properties", () => {
		expect(isSite("model_request")).toBe(true)
		expect(isSite("toString")).toBe(false)
		expect(isSite("__proto__")).toBe(false)
		expect(isReason("model_request", "bad_request")).toBe(true)
		expect(isReason("model_request", "request_validation_failed")).toBe(true)
		expect(isReason("model_request", "unclassified")).toBe(true)
		expect(isReason("model_request", "toString")).toBe(false)
		expect(isReason("model_request", "__proto__")).toBe(false)
		expect(isReason("model_request", 400)).toBe(false)
	})
})

describe("sanitizeValues", () => {
	it("keeps only declared values that fit their specification", () => {
		expect(
			sanitizeValues("model_request", {
				...validValues,
				attempts: 2,
				unknown: "discard",
			}),
		).toEqual({ values: { ...validValues, attempts: 2 }, dropped: 1 })
	})

	it("drops invalid values and skips undefined without counting it", () => {
		expect(
			sanitizeValues("model_request", {
				httpStatusCode: Number.POSITIVE_INFINITY,
				attempts: Number.NaN,
				retryable: "false",
				subagent: undefined,
				provider: "../user-chosen",
			}),
		).toEqual({ values: {}, dropped: 4 })
	})

	it("uses own properties only", () => {
		const inherited = Object.create({ attempts: 3 }) as { attempts?: number }
		expect(sanitizeValues("model_request", inherited)).toEqual({ values: {}, dropped: 0 })
		expect(sanitizeValues("model_request", null)).toEqual({ values: {}, dropped: 0 })
		expect(sanitizeValues("model_request", "400")).toEqual({ values: {}, dropped: 0 })
	})

	it("rejects catalogue ids that change under scrubbing or contain path traversal", () => {
		expect(sanitizeValues("model_request", { provider: "catalog/model:1.0" }).values.provider).toBe("catalog/model:1.0")
		for (const provider of ["has..dots", "has//slashes", "https://example.com", "/Users/a/model", "a".repeat(81)]) {
			expect(sanitizeValues("model_request", { provider }).values.provider).toBeUndefined()
		}
	})

	it("accepts only bounded extension and event names that survive scrubbing", () => {
		expect(sanitizeValues("extension_error", { extension: "third_party", event: "message_end" })).toEqual({
			values: { extension: "third_party", event: "message_end" },
			dropped: 0,
		})
		for (const extension of [
			"Third_party",
			"third party",
			"/tmp/extension",
			"a".repeat(61),
			"extensionname1234567890abc",
		]) {
			expect(sanitizeValues("extension_load", { extension })).toEqual({ values: {}, dropped: 1 })
		}
		for (const event of ["message-end", "Message_end", "event bus", "a".repeat(41), "eventname1234567890abcdef"]) {
			expect(sanitizeValues("extension_error", { extension: "third_party", event })).toEqual({
				values: { extension: "third_party" },
				dropped: 1,
			})
		}
	})

	it("does not expose throwing property getters", () => {
		const input = Object.defineProperty({}, "model", {
			enumerable: true,
			get() {
				throw new Error("hostile")
			},
		})
		expect(() => sanitizeValues("model_request", input)).not.toThrow()
		expect(sanitizeValues("model_request", input).dropped).toBe(1)
	})
})
