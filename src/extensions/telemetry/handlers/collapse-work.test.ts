import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryConfig } from "../../../config.js"
import { logEvents } from "./../otlp-test-utils.js"
import { TelemetryContext } from "./../session-context.js"
import { COLLAPSE_WORK_SETTING_CHANGED_EVENT, handleCollapseWorkSettingChanged } from "./collapse-work.js"

function makeConfig(): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "http://localhost:4318/v1/logs",
		metricsEndpoint: "http://localhost:4318/v1/metrics",
		headers: {},
		apiKey: "",
	}
}

describe("collapse work telemetry handler", () => {
	let originalFetch: typeof globalThis.fetch

	beforeEach(() => {
		originalFetch = globalThis.fetch
		globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 })
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
	})

	const events = () =>
		logEvents(globalThis.fetch as ReturnType<typeof vi.fn>).filter(
			(e) => e.eventName === COLLAPSE_WORK_SETTING_CHANGED_EVENT,
		)

	it("emits one record with the four attributes", async () => {
		const ctx = new TelemetryContext(makeConfig())
		handleCollapseWorkSettingChanged(ctx, { oldMode: "off", newMode: "tools", scope: "global", source: "settings-ui" })
		ctx.flushLogBuffer()
		await vi.waitFor(() => expect(events()).toHaveLength(1))
		expect(events()[0]?.attrs).toMatchObject({
			old_mode: "off",
			new_mode: "tools",
			scope: "global",
			change_source: "settings-ui",
		})
	})

	it.each([
		["a string", "tools"],
		["null", null],
		["an unknown mode", { oldMode: "off", newMode: "some", scope: "global", source: "settings-ui" }],
		["an unknown old mode", { oldMode: 1, newMode: "all", scope: "global", source: "settings-ui" }],
		["an unknown scope", { oldMode: "off", newMode: "all", scope: "user", source: "settings-ui" }],
		["an unknown source", { oldMode: "off", newMode: "all", scope: "global", source: "cli" }],
		["the removed migration source", { oldMode: "off", newMode: "all", scope: "global", source: "migration" }],
	])("drops %s", async (_name, payload) => {
		const ctx = new TelemetryContext(makeConfig())
		handleCollapseWorkSettingChanged(ctx, payload)
		ctx.flushLogBuffer()
		await new Promise((resolve) => setTimeout(resolve, 10))
		expect(events()).toHaveLength(0)
	})
})
