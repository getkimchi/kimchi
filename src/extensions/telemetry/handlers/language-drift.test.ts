import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"
import type { TelemetryConfig } from "../../../config.js"
import { logEvents, type RecordedEvent } from "../otlp-test-utils.js"
import { _resetSharedAccumulators, TelemetryContext } from "../session-context.js"
import {
	handleLanguageDriftDetected,
	LANGUAGE_DRIFT_RECORD_NAME,
	LANGUAGE_DRIFT_TELEMETRY_ATTR_ALLOWLIST,
} from "./language-drift.js"

vi.mock("../../../api/me.js", () => ({
	getMe: vi.fn().mockResolvedValue({ id: "test-user", email: "test@example.com" }),
}))

function makeConfig(): TelemetryConfig {
	return {
		enabled: true,
		endpoint: "https://test.example.com/logs",
		metricsEndpoint: "https://test.example.com/metrics",
		headers: { Authorization: "Bearer test" },
		apiKey: "",
	}
}

function validPayload() {
	return {
		outcome: "drift",
		pinned: true,
		user_script: "latin",
		han_letters: 42,
		routed_model: "provider/routed-v1",
		after_tool_result: true,
		thinking_level: "medium",
		is_subagent: false,
		interactive: true,
	}
}

function attrsOf(events: RecordedEvent[]): Record<string, unknown> | undefined {
	return events.find((record) => record.eventName === LANGUAGE_DRIFT_RECORD_NAME)?.attrs
}

const AMBIENT_BARE_KEYS = new Set([
	"client",
	"source",
	"session_type",
	"session_location",
	"session_type_changed",
	"previous_session_type",
	"ferment_id",
	"phase_id",
	"step_id",
	"run_id",
	"model",
])

describe("handlers/language-drift", () => {
	let originalFetch: typeof globalThis.fetch
	let fetchMock: Mock

	beforeEach(() => {
		originalFetch = globalThis.fetch
		fetchMock = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			text: vi.fn().mockResolvedValue(""),
		} as unknown as Response)
		globalThis.fetch = fetchMock
	})

	afterEach(() => {
		globalThis.fetch = originalFetch
		_resetSharedAccumulators()
		vi.restoreAllMocks()
	})

	async function emitted(raw: unknown, model = "auto"): Promise<RecordedEvent[]> {
		const ctx = new TelemetryContext(makeConfig())
		ctx.turnIndex = 7
		ctx.currentModel = model
		handleLanguageDriftDetected(ctx, raw)
		ctx.flushLogBuffer()
		await Promise.allSettled([...ctx.inFlight])
		return logEvents(fetchMock)
	}

	it("emits one drift record with exactly the allowlisted keys plus ambient attributes", async () => {
		const attrs = attrsOf(await emitted(validPayload()))
		expect(attrs).toMatchObject({
			outcome: "drift",
			pinned: "true",
			user_script: "latin",
			han_letters: "42",
			routed_model: "provider/routed-v1",
			turn_index: "7",
			model: "auto",
			after_tool_result: "true",
			thinking_level: "medium",
			is_subagent: "false",
			interactive: "true",
		})
		const allowlist: ReadonlySet<string> = new Set(LANGUAGE_DRIFT_TELEMETRY_ATTR_ALLOWLIST)
		const bareKeys = Object.keys(attrs ?? {}).filter((key) => !key.includes("."))
		for (const key of bareKeys) {
			expect(allowlist.has(key) || AMBIENT_BARE_KEYS.has(key), `unexpected attr ${key}`).toBe(true)
		}
		for (const key of LANGUAGE_DRIFT_TELEMETRY_ATTR_ALLOWLIST) expect(attrs).toHaveProperty(key)
	})

	it("emits an unsure record", async () => {
		const attrs = attrsOf(await emitted({ ...validPayload(), outcome: "unsure" }))
		expect(attrs).toMatchObject({ outcome: "unsure", han_letters: "42" })
	})

	it.each([
		["unknown outcome", { ...validPayload(), outcome: "other" }],
		["negative Han count", { ...validPayload(), han_letters: -1 }],
		["fractional Han count", { ...validPayload(), han_letters: 20.5 }],
	])("drops a record with an %s", async (_name, payload) => {
		expect(await emitted(payload)).toHaveLength(0)
	})

	it("never forwards an extra free-text payload field", async () => {
		const attrs = attrsOf(await emitted({ ...validPayload(), text: "private reply text" }))
		expect(attrs).not.toHaveProperty("text")
		for (const value of Object.values(attrs ?? {})) expect(String(value)).not.toContain("private reply text")
	})

	it("omits a routed_model containing a space", async () => {
		const attrs = attrsOf(await emitted({ ...validPayload(), routed_model: "invalid model" }))
		expect(attrs).not.toHaveProperty("routed_model")
	})

	it("omits the handler's model attribute when the context model is unknown", () => {
		const ctx = new TelemetryContext(makeConfig())
		ctx.currentModel = "unknown"
		const emit = vi.spyOn(ctx, "emit").mockImplementation(() => {})

		handleLanguageDriftDetected(ctx, validPayload())

		expect(emit).toHaveBeenCalledOnce()
		expect(emit.mock.calls[0]?.[1]).not.toHaveProperty("model")
	})

	it("normalizes an unknown user script to other", async () => {
		const attrs = attrsOf(await emitted({ ...validPayload(), user_script: "unexpected" }))
		expect(attrs).toMatchObject({ user_script: "other" })
	})
})
