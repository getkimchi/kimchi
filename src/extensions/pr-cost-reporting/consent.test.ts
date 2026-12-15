import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { __resetPrReportingConflictFallbacksForTest } from "../../config.js"
import { seedLegacyReportingEnabled } from "../__mocks__/legacy-reporting-consent.js"
import { installKimchiHostPorts } from "../work-attribution/host-ports.js"
import { prUrlTelemetryAllowed } from "./consent.js"

installKimchiHostPorts()

let directory: string
let agentDir: string
/** The config file the live consent read uses: the per-test-file isolated home's global config. */
const configPath = () => join(homedir(), ".config", "kimchi", "config.json")

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "kimchi-pr-url-consent-"))
	agentDir = join(directory, "agent")
	mkdirSync(join(agentDir, "pr-cost-reporting"), { recursive: true })
	mkdirSync(join(homedir(), ".config", "kimchi"), { recursive: true })
	writeConfig({})
	__resetPrReportingConflictFallbacksForTest()
	// A derived agent directory, the way entry.ts leaves the environment: consent is judged in it.
	// pi's getAgentDir() reads PI_CODING_AGENT_DIR; kimchi's consent judgement reads the KIMCHI_ pair.
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", agentDir)
	vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
})

afterEach(() => {
	vi.unstubAllEnvs()
	__resetPrReportingConflictFallbacksForTest()
	rmSync(directory, { recursive: true, force: true })
})

function writeConfig(value: Record<string, unknown>): void {
	writeFileSync(configPath(), `${JSON.stringify(value)}\n`)
}

describe("prUrlTelemetryAllowed", () => {
	it("allows the URL for an explicit on choice", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		writeConfig({ prReporting: "on" })
		await expect(prUrlTelemetryAllowed()).resolves.toBe(true)
	})

	it("never allows the URL for an explicit off choice", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		writeConfig({ prReporting: "off" })
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("follows telemetry consent for a follow-telemetry choice", async () => {
		writeConfig({ prReporting: "follow-telemetry" })
		await expect(prUrlTelemetryAllowed()).resolves.toBe(true)
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("leaves an unset choice to the legacy mirror's explicit on", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		writeConfig({})
		await expect(prUrlTelemetryAllowed()).resolves.toBe(true)
	})

	it("leaves an unset choice to the legacy mirror's explicit off", async () => {
		await seedLegacyReportingEnabled(agentDir, false)
		writeConfig({})
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("follows telemetry consent for an unset choice without a legacy mirror", async () => {
		writeConfig({})
		await expect(prUrlTelemetryAllowed()).resolves.toBe(true)
		vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "false")
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("does not allow the URL when the config is unreadable", async () => {
		writeFileSync(configPath(), "{not valid json")
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("does not allow the URL when the legacy state cannot be read", async () => {
		// Readable as a follow-telemetry mirror (so the choice is unset) but invalid for the bridge.
		writeFileSync(join(agentDir, "pr-cost-reporting", "state.json"), JSON.stringify({ followsTelemetry: true }))
		writeConfig({})
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})

	it("applies a changed choice to the next read", async () => {
		await seedLegacyReportingEnabled(agentDir, true)
		writeConfig({ prReporting: "on" })
		await expect(prUrlTelemetryAllowed()).resolves.toBe(true)
		await seedLegacyReportingEnabled(agentDir, false)
		writeConfig({ prReporting: "off" })
		await expect(prUrlTelemetryAllowed()).resolves.toBe(false)
	})
})
