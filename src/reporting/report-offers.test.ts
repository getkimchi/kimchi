import { afterEach, describe, expect, it, vi } from "vitest"
import { offerReport, onReportOffer } from "./report-offers.js"

let unsubscribe: (() => void) | undefined

afterEach(() => {
	unsubscribe?.()
	unsubscribe = undefined
})

describe("report offers", () => {
	it("keeps only the latest offer until the first listener", () => {
		offerReport({ kind: "bad_rating", sessionId: "one" })
		offerReport({ kind: "model_failure", sessionId: "two", reason: "bad_request", httpStatusCode: 400 })
		const listener = vi.fn()
		unsubscribe = onReportOffer(listener)
		expect(listener).toHaveBeenCalledOnce()
		expect(listener).toHaveBeenCalledWith({
			kind: "model_failure",
			sessionId: "two",
			reason: "bad_request",
			httpStatusCode: 400,
		})
	})

	it("delivers directly with a listener and stops after unsubscribe", () => {
		const listener = vi.fn()
		unsubscribe = onReportOffer(listener)
		offerReport({ kind: "bad_rating", sessionId: "one" })
		unsubscribe()
		unsubscribe = undefined
		offerReport({ kind: "bad_rating", sessionId: "two" })
		expect(listener).toHaveBeenCalledOnce()
	})

	it("ignores a throwing listener", () => {
		unsubscribe = onReportOffer(() => {
			throw new Error("broken card")
		})
		expect(() => offerReport({ kind: "crash", errorType: "TypeError" })).not.toThrow()
	})
})
