import { describe, expect, it } from "vitest"
import { statusText } from "./status.js"

const baseState = {
	version: 1 as const,
	enabled: false,
	producerId: "44444444-4444-4444-8444-444444444444",
	entries: {},
}

describe("organization-enforced PR reporting status", () => {
	it("reports forced on instead of the saved opt-out and retains local totals", () => {
		const result = statusText(baseState, undefined, Date.UTC(2026, 11, 15), [], {
			value: "off",
			telemetryEnabled: false,
			enforcement: "on",
		})
		expect(result).toEqual({
			warning: false,
			text: "PR reporting   Enabled (enforced by organization)\nRepositories   0 queued · 0 acknowledged",
		})
	})

	it("reports forced off without attributing it to the user's opt-in", () => {
		const result = statusText({ ...baseState, enabled: true }, undefined, Date.UTC(2026, 11, 15), [], {
			value: "on",
			telemetryEnabled: true,
			enforcement: "off",
		})
		expect(result.text).toContain("PR reporting   Disabled (enforced by organization)")
		expect(result.text).not.toContain("Enabled (from config)")
	})

	it("shows a warning instead of claiming forced delivery when activation is withheld", () => {
		const result = statusText(baseState, undefined, Date.UTC(2026, 11, 15), [], {
			value: "off",
			telemetryEnabled: false,
			enforcementError:
				"PR reporting activation is waiting for valid local enforcement state. Existing pending events are being held.",
		})
		expect(result.warning).toBe(true)
		expect(result.text).toContain("Delivery problems")
		expect(result.text).toContain("PR reporting   Blocked (enforcement state invalid)")
		expect(result.text).not.toContain("Enabled (enforced by organization)")
	})
})
