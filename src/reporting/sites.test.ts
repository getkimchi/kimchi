import { describe, expect, it } from "vitest"
import type { LLMGatewayErrorReason } from "../llm-gateway-error.js"
import { isReason, isSite, type ReasonOf, SITES, type SiteId, sanitizeValues, type ValuesOf } from "./sites.js"

function assertNoMissingReason<_T extends never>(): void {}
assertNoMissingReason<Exclude<LLMGatewayErrorReason, ReasonOf<"model_request">>>()

const validReason: ReasonOf<"model_request"> = "bad_request"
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
void [validReason, validValues, invalidSite, invalidReason, invalidValueKey, invalidValueType]

describe("report site registry", () => {
	it("contains every gateway reason, the reporting-only validation reason, and the fallback", () => {
		expect(SITES.model_request.reasons).toHaveLength(15)
		expect(SITES.model_request.reasons).toContain("request_validation_failed")
		expect(SITES.model_request.reasons.at(-1)).toBe("unclassified")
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
