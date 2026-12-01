import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// ---------------------------------------------------------------------------
// Mocks — declared before imports that consume them
// ---------------------------------------------------------------------------

// Mock config.js so readTelemetryConfig/writeTelemetryEnabled are no-ops.
vi.mock("../config.js", async (importOriginal) => ({
	// Keep the real pure helpers (normalizeLanguageSetting, LANGUAGE_AUTO) so the
	// language key's validation is exercised for real; stub only the writers/readers.
	...(await importOriginal<typeof import("../config.js")>()),
	readTelemetryConfig: vi.fn(),
	readWebFetchAllowPrivateNetworksSetting: vi.fn(),
	projectConfigHasWebFetchAllowPrivateNetworks: vi.fn(),
	writeTelemetryEnabled: vi.fn(),
	writeWebFetchAllowPrivateNetworks: vi.fn(),
	writeTuiWheelScrollLines: vi.fn(),
	writeTuiTimestamps: vi.fn(),
	writeTuiTimezone: vi.fn(),
	writeLanguage: vi.fn(),
	loadConfig: vi.fn(),
}))

// Mock sendPreSessionEvent — we assert the config command invokes it with the
// correct event name + key/value. The real no-op-when-disabled behaviour of
// sendPreSessionEvent is covered in pre-session.test.ts; this test isolates
// the config command's contract (it decides WHAT to emit).
vi.mock("../extensions/telemetry/pre-session.js", () => ({
	sendPreSessionEvent: vi.fn(),
}))

// Passthrough default (no org enforcement); policy tests steer with
// enforceTelemetryPolicyForTests. clearAllMocks does not reset
// implementations, so defaults are restored per test via resetTelemetryPolicyMock.
vi.mock("../telemetry-policy.js", () => telemetryPolicyMock)

import {
	loadConfig,
	projectConfigHasWebFetchAllowPrivateNetworks,
	readTelemetryConfig,
	readWebFetchAllowPrivateNetworksSetting,
	writeLanguage,
	writeTelemetryEnabled,
	writeTuiTimestamps,
	writeTuiTimezone,
	writeTuiWheelScrollLines,
	writeWebFetchAllowPrivateNetworks,
} from "../config.js"
import {
	enforceTelemetryPolicyForTests,
	resetTelemetryPolicyMock,
	telemetryPolicyMock,
} from "../extensions/__mocks__/telemetry-policy.js"
import { withExperimentalFeatures } from "../extensions/experimental.js"
import { sendPreSessionEvent } from "../extensions/telemetry/pre-session.js"
import { runConfig } from "./config.js"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTelemetryConfig(overrides?: Record<string, unknown>) {
	return {
		enabled: true,
		endpoint: "https://api.cast.ai/logs",
		metricsEndpoint: "https://api.cast.ai/metrics",
		headers: { Authorization: "Bearer test-key" },
		apiKey: "test-key",
		...overrides,
	}
}

/** Extract the (event, properties) args from the last sendPreSessionEvent call. */
function lastCall() {
	const calls = vi.mocked(sendPreSessionEvent).mock.calls
	expect(calls.length).toBeGreaterThan(0)
	// biome-ignore lint/style/noNonNullAssertion: test helper — length checked above
	const last = calls[calls.length - 1]!
	return { event: last[1], properties: last[2] }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("kimchi config telemetry — config_changed event", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("emits config_changed with telemetry.enabled=true when turning on", async () => {
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))

		const exit = await runConfig(["telemetry", "on"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).toHaveBeenCalledWith(true)
		// Re-reads config AFTER writing so the emitted config reflects new state.
		expect(readTelemetryConfig).toHaveBeenCalled()
		expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
		expect(lastCall()).toEqual({
			event: "config_changed",
			properties: { key: "telemetry.enabled", value: true },
		})
	})

	it("emits config_changed with telemetry.enabled=false when turning off", async () => {
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: false }))

		const exit = await runConfig(["telemetry", "off"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).toHaveBeenCalledWith(false)
		expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
		expect(lastCall()).toEqual({
			event: "config_changed",
			properties: { key: "telemetry.enabled", value: false },
		})
		// When turning telemetry OFF, the re-read config has enabled=false, which
		// would cause sendPreSessionEvent to no-op and drop the opt-out signal.
		// The config command forces enabled=true on the passed config so the
		// event reaches the backend, while `value` carries the actual new state.
		// biome-ignore lint/style/noNonNullAssertion: length asserted above
		const configArg = vi.mocked(sendPreSessionEvent).mock.calls[0]![0]
		expect(configArg.enabled).toBe(true)
	})

	it("accepts the common on/true/yes/1/enable spellings", async () => {
		for (const s of ["on", "true", "yes", "1", "enable", "enabled"]) {
			vi.clearAllMocks()
			vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))
			await runConfig(["telemetry", s])
			expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
			expect(lastCall().properties).toEqual({ key: "telemetry.enabled", value: true })
		}
	})

	it("accepts the common off/false/no/0/disable spellings", async () => {
		for (const s of ["off", "false", "no", "0", "disable", "disabled"]) {
			vi.clearAllMocks()
			vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: false }))
			await runConfig(["telemetry", s])
			expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
			expect(lastCall().properties).toEqual({ key: "telemetry.enabled", value: false })
		}
	})

	it("does not emit config_changed for an invalid switch value (exit 2)", async () => {
		const exit = await runConfig(["telemetry", "maybe"])
		expect(exit).toBe(2)
		expect(writeTelemetryEnabled).not.toHaveBeenCalled()
		expect(sendPreSessionEvent).not.toHaveBeenCalled()
	})

	it("prints status and does not emit when no value is given", async () => {
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})

		const exit = await runConfig(["telemetry"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).not.toHaveBeenCalled()
		expect(sendPreSessionEvent).not.toHaveBeenCalled()
		logSpy.mockRestore()
	})

	it("always passes the re-read config as the first sendPreSessionEvent arg", async () => {
		const cfg = makeTelemetryConfig({ enabled: true })
		vi.mocked(readTelemetryConfig).mockReturnValue(cfg)

		await runConfig(["telemetry", "on"])

		expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
		// biome-ignore lint/style/noNonNullAssertion: length asserted above
		const configArg = vi.mocked(sendPreSessionEvent).mock.calls[0]![0]
		expect(configArg).toBe(cfg)
	})
})

describe("kimchi config telemetry — org policy enforcement", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
		// Reset to passthrough defaults; per-test overrides follow.
		resetTelemetryPolicyMock()
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("status shows the effective state and the policy source under FORCE_OFF", async () => {
		enforceTelemetryPolicyForTests("FORCE_OFF")
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))

		const exit = await runConfig(["telemetry"])

		expect(exit).toBe(0)
		expect(console.log).toHaveBeenCalledWith("Telemetry: disabled (enforced off by your organization's policy)")
	})

	it("status shows the effective state and the policy source under FORCE_ON", async () => {
		enforceTelemetryPolicyForTests("FORCE_ON")
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: false }))

		const exit = await runConfig(["telemetry"])

		expect(exit).toBe(0)
		expect(console.log).toHaveBeenCalledWith("Telemetry: enabled (enforced on by your organization's policy)")
	})

	it("status under FORCE_ON composes the policy and env-var notes", async () => {
		enforceTelemetryPolicyForTests("FORCE_ON")
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "0")
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))

		const exit = await runConfig(["telemetry"])

		expect(exit).toBe(0)
		expect(console.log).toHaveBeenCalledWith(
			"Telemetry: enabled (enforced on by your organization's policy; from KIMCHI_TELEMETRY_ENABLED=0, overrides config)",
		)
	})

	it("FORCE_OFF: writes persist but emit no config_changed, and an opted-in write warns", async () => {
		enforceTelemetryPolicyForTests("FORCE_OFF")

		const exit = await runConfig(["telemetry", "on"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).toHaveBeenCalledWith(true)
		expect(sendPreSessionEvent).not.toHaveBeenCalled()
		expect(console.log).toHaveBeenCalledWith("Telemetry enabled")
		expect(console.log).toHaveBeenCalledWith(
			"Note: your organization's policy enforces telemetry off; effective state unchanged.",
		)
	})

	it("FORCE_OFF: an opted-out write is aligned and stays silent", async () => {
		enforceTelemetryPolicyForTests("FORCE_OFF")

		const exit = await runConfig(["telemetry", "off"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).toHaveBeenCalledWith(false)
		expect(sendPreSessionEvent).not.toHaveBeenCalled()
		expect(console.log).toHaveBeenCalledTimes(1)
		expect(console.log).toHaveBeenCalledWith("Telemetry disabled")
	})

	it("FORCE_ON: an opted-out write still emits config_changed and warns about enforcement", async () => {
		enforceTelemetryPolicyForTests("FORCE_ON")
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: false }))

		const exit = await runConfig(["telemetry", "off"])

		expect(exit).toBe(0)
		expect(writeTelemetryEnabled).toHaveBeenCalledWith(false)
		expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
		expect(lastCall().properties).toEqual({ key: "telemetry.enabled", value: false })
		// The force-enable hack still applies: reporting is permitted under FORCE_ON.
		// biome-ignore lint/style/noNonNullAssertion: length asserted above
		expect(vi.mocked(sendPreSessionEvent).mock.calls[0]![0].enabled).toBe(true)
		expect(console.log).toHaveBeenCalledWith(
			"Note: your organization's policy enforces telemetry on; effective state unchanged.",
		)
	})

	it("FORCE_ON: an opted-in write is aligned and stays silent", async () => {
		enforceTelemetryPolicyForTests("FORCE_ON")
		vi.mocked(readTelemetryConfig).mockReturnValue(makeTelemetryConfig({ enabled: true }))

		const exit = await runConfig(["telemetry", "on"])

		expect(exit).toBe(0)
		expect(sendPreSessionEvent).toHaveBeenCalledTimes(1)
		expect(console.log).toHaveBeenCalledTimes(1)
		expect(console.log).toHaveBeenCalledWith("Telemetry enabled")
	})
})

describe("kimchi config region", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "warn").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("prints the current region and the available regions", async () => {
		await withExperimentalFeatures(true, async () => {
			vi.mocked(loadConfig).mockReturnValue({ apiKey: "", region: "us" } as ReturnType<typeof loadConfig>)

			const exit = await runConfig(["region"])

			expect(exit).toBe(0)
			expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe("Region: us — United States")
			expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe(
				"Available regions: us (United States), eu (Europe), self-hosted (Self-hosted)",
			)
		})
	})

	it("lists us and eu without the flag; self-hosted stays experimental-gated", async () => {
		vi.mocked(loadConfig).mockReturnValue({ apiKey: "", region: "us" } as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["region"])

		expect(exit).toBe(0)
		expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe("Available regions: us (United States), eu (Europe)")
	})

	it("notes the KIMCHI_REGION env override when it is in effect", async () => {
		vi.stubEnv("KIMCHI_REGION", "eu")
		vi.mocked(loadConfig).mockReturnValue({
			apiKey: "",
			region: "eu",
		} as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["region"])

		expect(exit).toBe(0)
		expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe(
			"Region: eu — Europe (from KIMCHI_REGION=eu, overrides config)",
		)
	})

	it("prints the configured region", async () => {
		vi.mocked(loadConfig).mockReturnValue({
			apiKey: "",
			region: "eu",
		} as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["region"])

		expect(exit).toBe(0)
		expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe("Region: eu — Europe")
	})

	it("does not claim an invalid KIMCHI_REGION as an override", async () => {
		vi.stubEnv("KIMCHI_REGION", "moon")
		vi.mocked(loadConfig).mockReturnValue({
			apiKey: "",
			region: "eu",
		} as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["region"])

		expect(exit).toBe(0)
		expect(vi.mocked(console.warn).mock.calls[0]?.[0]).toBe(
			"Ignoring invalid KIMCHI_REGION=moon (expected us|eu|self-hosted)",
		)
		expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe("Region: eu — Europe")
	})

	it("prints the self-hosted region with its stored endpoints", async () => {
		await withExperimentalFeatures(true, async () => {
			vi.mocked(loadConfig).mockReturnValue({
				apiKey: "",
				region: "self-hosted",
				selfHostedEndpoints: {
					api: "https://kimchi.example.com/api",
					console: "https://kimchi.example.com",
					llm: "https://kimchi.example.com/llm",
				},
			} as ReturnType<typeof loadConfig>)

			const exit = await runConfig(["region"])

			expect(exit).toBe(0)
			expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe("Region: self-hosted — Self-hosted")
			expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe("Self-hosted console URL: https://kimchi.example.com")
			expect(vi.mocked(console.log).mock.calls[2]?.[0]).toBe(
				"Self-hosted endpoints: api https://kimchi.example.com/api, llm https://kimchi.example.com/llm",
			)
			expect(vi.mocked(console.log).mock.calls[3]?.[0]).toBe(
				"Available regions: us (United States), eu (Europe), self-hosted (Self-hosted)",
			)
		})
	})

	it("prints discovered self-hosted endpoints when stored", async () => {
		await withExperimentalFeatures(true, async () => {
			vi.mocked(loadConfig).mockReturnValue({
				apiKey: "",
				region: "self-hosted",
				selfHostedEndpoints: {
					api: "https://kimchi.example.com",
					console: "https://kimchi.example.com",
					llm: "https://llm.example.com",
				},
			} as ReturnType<typeof loadConfig>)

			const exit = await runConfig(["region"])

			expect(exit).toBe(0)
			expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe("Self-hosted console URL: https://kimchi.example.com")
			expect(vi.mocked(console.log).mock.calls[2]?.[0]).toBe(
				"Self-hosted endpoints: api https://kimchi.example.com, llm https://llm.example.com",
			)
			expect(vi.mocked(console.log).mock.calls[3]?.[0]).toBe(
				"Available regions: us (United States), eu (Europe), self-hosted (Self-hosted)",
			)
		})
	})

	it("prints a self-hosted region without endpoints as not configured", async () => {
		vi.mocked(loadConfig).mockReturnValue({
			apiKey: "",
			region: "self-hosted",
		} as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["region"])

		expect(exit).toBe(0)
		expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe("Region: self-hosted — Self-hosted")
		expect(vi.mocked(console.log).mock.calls[1]?.[0]).toBe(
			'Self-hosted console URL: not configured — run "kimchi login <console-url>"',
		)
	})

	it("refuses to set a region and directs the user to re-login (exit 2)", async () => {
		vi.mocked(loadConfig).mockReturnValue({ apiKey: "" } as ReturnType<typeof loadConfig>)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		const exit = await runConfig(["region", "eu"])

		expect(exit).toBe(2)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Run "kimchi login" again to switch regions'))
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("KIMCHI_REGION=us|eu"))
		// Nothing was printed except via console.error.
		expect(console.log).not.toHaveBeenCalled()
	})

	it("rejects an unknown region id the same way (exit 2, same guidance)", async () => {
		vi.mocked(loadConfig).mockReturnValue({ apiKey: "" } as ReturnType<typeof loadConfig>)
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

		const exit = await runConfig(["region", "moon"])

		expect(exit).toBe(2)
		expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Run "kimchi login" again to switch regions'))
	})
})

describe("kimchi config set tui.wheelScrollLines", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "warn").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("writes the value to global config", async () => {
		const exit = await runConfig(["set", "tui.wheelScrollLines", "3"])

		expect(exit).toBe(0)
		expect(writeTuiWheelScrollLines).toHaveBeenCalledWith(3)
	})

	it.each(["0", "-2", "abc", "2.7", ""])("rejects invalid value %j (exit 2, no write)", async (raw) => {
		vi.spyOn(console, "error").mockImplementation(() => {})

		const exit = await runConfig(["set", "tui.wheelScrollLines", raw])

		expect(exit).toBe(2)
		expect(writeTuiWheelScrollLines).not.toHaveBeenCalled()
	})

	it("refuses unknown keys and lists the writable ones (exit 2)", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {
			/* silence */
		})

		const exit = await runConfig(["set", "apiKey", "hunter2"])

		expect(exit).toBe(2)
		expect(writeTuiWheelScrollLines).not.toHaveBeenCalled()
		expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringContaining('unknown or read-only key "apiKey"'))
		expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringContaining("tui.wheelScrollLines"))
	})

	it("requires both key and value (exit 2)", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {
			/* silence */
		})

		expect(await runConfig(["set", "tui.wheelScrollLines"])).toBe(2)
		expect(await runConfig(["set"])).toBe(2)
		expect(writeTuiWheelScrollLines).not.toHaveBeenCalled()
	})
})

describe("kimchi config set/get tui timestamp preferences", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it.each(["on", "true", "yes", "1", "enable", "enabled"])("enables timestamps with %s", async (raw) => {
		expect(await runConfig(["set", "tui.timestamps", raw])).toBe(0)
		expect(writeTuiTimestamps).toHaveBeenCalledWith(true)
		expect(console.log).toHaveBeenCalledWith("tui.timestamps = on (written to global config)")
	})

	it.each(["off", "false", "no", "0", "disable", "disabled"])("disables timestamps with %s", async (raw) => {
		expect(await runConfig(["set", "tui.timestamps", raw])).toBe(0)
		expect(writeTuiTimestamps).toHaveBeenCalledWith(false)
		expect(console.log).toHaveBeenCalledWith("tui.timestamps = off (written to global config)")
	})

	it("rejects an invalid timestamp switch without writing", async () => {
		expect(await runConfig(["set", "tui.timestamps", "sometimes"])).toBe(2)
		expect(writeTuiTimestamps).not.toHaveBeenCalled()
	})

	it.each(["local", "LoCaL", "UTC", "Europe/Kyiv"])("accepts timezone %s", async (raw) => {
		expect(await runConfig(["set", "tui.timezone", raw])).toBe(0)
		expect(writeTuiTimezone).toHaveBeenCalledWith(raw.toLowerCase() === "local" ? "local" : raw)
	})

	it.each(["Not/AZone", "", "   "])("rejects invalid timezone %j without writing", async (raw) => {
		expect(await runConfig(["set", "tui.timezone", raw])).toBe(2)
		expect(writeTuiTimezone).not.toHaveBeenCalled()
	})

	it("shows configured values and their defaults", async () => {
		vi.mocked(loadConfig).mockReturnValue({ tui: { timestamps: true, timezone: "UTC" } } as ReturnType<
			typeof loadConfig
		>)
		expect(await runConfig(["get", "tui.timestamps"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("tui.timestamps: true (from config)")
		expect(await runConfig(["get", "tui.timezone"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("tui.timezone: UTC (from config)")

		vi.mocked(loadConfig).mockReturnValue({} as ReturnType<typeof loadConfig>)
		expect(await runConfig(["get", "tui.timestamps"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("tui.timestamps: off (default) (from config)")
		expect(await runConfig(["get", "tui.timezone"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("tui.timezone: local (system timezone) (from config)")
	})
})

describe("kimchi config set/get webFetch.allowPrivateNetworks", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.mocked(readWebFetchAllowPrivateNetworksSetting).mockReturnValue(undefined)
		vi.mocked(projectConfigHasWebFetchAllowPrivateNetworks).mockReturnValue(false)
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it.each(["on", "true", "yes", "1"])("enables webFetch.allowPrivateNetworks with %s", async (raw) => {
		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", raw])).toBe(0)
		expect(writeWebFetchAllowPrivateNetworks).toHaveBeenCalledWith(true)
		expect(console.log).toHaveBeenCalledWith(
			"webFetch.allowPrivateNetworks = on (written to global config). web_fetch can now reach loopback and private network addresses. Link-local and cloud metadata addresses stay blocked.",
		)
	})

	it.each(["off", "false", "no", "0"])("disables webFetch.allowPrivateNetworks with %s", async (raw) => {
		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", raw])).toBe(0)
		expect(writeWebFetchAllowPrivateNetworks).toHaveBeenCalledWith(false)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks = off (written to global config)")
	})

	it("rejects an invalid webFetch.allowPrivateNetworks value", async () => {
		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", "sometimes"])).toBe(2)
		expect(console.error).toHaveBeenCalledWith(
			'kimchi config set webFetch.allowPrivateNetworks: invalid value "sometimes" (expected a switch such as "on" or "off")',
		)
		expect(writeWebFetchAllowPrivateNetworks).not.toHaveBeenCalled()
	})

	it("get webFetch.allowPrivateNetworks shows the global value, not a project value", async () => {
		vi.mocked(loadConfig).mockReturnValue({
			webFetch: { allowPrivateNetworks: true },
		} as unknown as ReturnType<typeof loadConfig>)
		vi.mocked(readWebFetchAllowPrivateNetworksSetting).mockReturnValue(undefined)

		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks: off (default)")
	})

	it("get webFetch.allowPrivateNetworks shows off (default) when the global key is missing", async () => {
		vi.mocked(readWebFetchAllowPrivateNetworksSetting).mockReturnValue(undefined)

		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks: off (default)")
	})

	it("get webFetch.allowPrivateNetworks shows on from global config", async () => {
		vi.mocked(readWebFetchAllowPrivateNetworksSetting).mockReturnValue(true)

		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks: on (from global config)")
	})

	it("get webFetch.allowPrivateNetworks shows off from global config for an explicit false", async () => {
		vi.mocked(readWebFetchAllowPrivateNetworksSetting).mockReturnValue(false)

		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks: off (from global config)")
	})

	const ignoredProjectWarning =
		"warning: this project's .kimchi/config.json sets webFetch.allowPrivateNetworks, which is ignored. Only the global config is read, so a project cannot change this setting."
	const ignoredProjectWarningOnGet = `${ignoredProjectWarning} Use \`kimchi config set webFetch.allowPrivateNetworks <on|off>\` instead.`

	it("get warns when the project config sets the ignored key", async () => {
		vi.mocked(projectConfigHasWebFetchAllowPrivateNetworks).mockReturnValue(true)

		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("webFetch.allowPrivateNetworks: off (default)")
		expect(console.error).toHaveBeenCalledWith(ignoredProjectWarningOnGet)
		expect(projectConfigHasWebFetchAllowPrivateNetworks).toHaveBeenCalledWith(process.cwd())
	})

	it("get prints no warning when the project config does not set the key", async () => {
		expect(await runConfig(["get", "webFetch.allowPrivateNetworks"])).toBe(0)
		expect(console.error).not.toHaveBeenCalled()
	})

	it("set warns after the write when the project config sets the ignored key", async () => {
		vi.mocked(projectConfigHasWebFetchAllowPrivateNetworks).mockReturnValue(true)

		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", "on"])).toBe(0)
		expect(writeWebFetchAllowPrivateNetworks).toHaveBeenCalledWith(true)
		expect(console.error).toHaveBeenCalledWith(ignoredProjectWarning)
	})

	it("set prints no warning when the project config does not set the key", async () => {
		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", "off"])).toBe(0)
		expect(console.error).not.toHaveBeenCalled()
	})

	it("an invalid set value does not check the project config", async () => {
		vi.mocked(projectConfigHasWebFetchAllowPrivateNetworks).mockReturnValue(true)

		expect(await runConfig(["set", "webFetch.allowPrivateNetworks", "sometimes"])).toBe(2)
		expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining(ignoredProjectWarning))
	})
})

describe("kimchi config set/get language", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
		vi.spyOn(console, "error").mockImplementation(() => {})
		// Default: no project override — the effective value is whatever was written.
		vi.mocked(loadConfig).mockImplementation((() => ({
			language: vi.mocked(writeLanguage).mock.calls.at(-1)?.[0],
		})) as unknown as typeof loadConfig)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it("pins a normalized language in the global config", async () => {
		const exit = await runConfig(["set", "language", " Korean "])

		expect(exit).toBe(0)
		expect(writeLanguage).toHaveBeenCalledWith("Korean")
		expect(console.log).toHaveBeenCalledWith("language = Korean (written to global config)")
		expect(console.error).not.toHaveBeenCalled()
	})

	it("unpins with auto and says the key was unset, not written", async () => {
		const exit = await runConfig(["set", "language", "Auto"])

		expect(exit).toBe(0)
		expect(writeLanguage).toHaveBeenCalledWith(undefined)
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("language unset in global config"))
		expect(console.error).not.toHaveBeenCalled()
	})

	it("warns when a trusted project config shadows the value just written", async () => {
		vi.mocked(loadConfig).mockReturnValue({ language: "fr" } as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["set", "language", "ko"])

		expect(exit).toBe(0)
		expect(writeLanguage).toHaveBeenCalledWith("ko")
		expect(console.log).toHaveBeenCalledWith("language = ko (written to global config)")
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pins language "fr"'))
		expect(loadConfig).toHaveBeenCalledWith({ cwd: process.cwd() })
	})

	it("warns when unpinning while a trusted project config still pins", async () => {
		vi.mocked(loadConfig).mockReturnValue({ language: "fr" } as ReturnType<typeof loadConfig>)

		expect(await runConfig(["set", "language", "auto"])).toBe(0)
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pins language "fr"'))
	})

	it('names the project value "auto" when a trusted project config unpins over the global write', async () => {
		// Project sets "auto" → loadConfig resolves to unset; the warning must not say "undefined".
		vi.mocked(loadConfig).mockReturnValue({} as ReturnType<typeof loadConfig>)

		expect(await runConfig(["set", "language", "ko"])).toBe(0)
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('pins language "auto"'))
		expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("undefined"))
	})

	it.each(["", "   ", "x".repeat(41)])("rejects invalid value %j (exit 2, no write)", async (raw) => {
		const exit = await runConfig(["set", "language", raw])

		expect(exit).toBe(2)
		expect(writeLanguage).not.toHaveBeenCalled()
	})

	it("get shows the effective value or the unset note", async () => {
		vi.mocked(loadConfig).mockReturnValue({ language: "ko" } as ReturnType<typeof loadConfig>)
		expect(await runConfig(["get", "language"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("language: ko (from config)")

		vi.mocked(loadConfig).mockReturnValue({} as ReturnType<typeof loadConfig>)
		expect(await runConfig(["get", "language"])).toBe(0)
		expect(console.log).toHaveBeenCalledWith("language: unset (replies in the language you write in) (from config)")
	})
})

describe("kimchi config get tui.wheelScrollLines", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		vi.spyOn(console, "log").mockImplementation(() => {})
	})

	afterEach(() => {
		vi.restoreAllMocks()
		vi.unstubAllEnvs()
	})

	it("shows the configured value from the merged config", async () => {
		vi.mocked(loadConfig).mockReturnValue({ tui: { wheelScrollLines: 4 } } as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["get", "tui.wheelScrollLines"])

		expect(exit).toBe(0)
		expect(console.log).toHaveBeenCalledWith("tui.wheelScrollLines: 4 (from config)")
	})

	it("shows the default note when unset", async () => {
		vi.mocked(loadConfig).mockReturnValue({} as ReturnType<typeof loadConfig>)

		const exit = await runConfig(["get", "tui.wheelScrollLines"])

		expect(exit).toBe(0)
		expect(console.log).toHaveBeenCalledWith('tui.wheelScrollLines: unset (default "auto") (from config)')
	})

	it("refuses unknown keys (exit 2)", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {
			/* silence */
		})

		const exit = await runConfig(["get", "nope.nope"])

		expect(exit).toBe(2)
	})
})
