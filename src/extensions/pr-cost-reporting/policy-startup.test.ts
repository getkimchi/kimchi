import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import * as bridge from "@getkimchi/kimchi-bridge/reconcile"
import { COST_PER_PR_RESOURCE_ID, readReportingConsentSnapshot } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readPrReportingPolicy } from "../../config.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { policyManagedExtensionFactories } from "../../resources/filter.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { writeLegacyReportingConsent } from "../__mocks__/legacy-reporting-consent.js"
import { nameExtensions } from "../extension-names.js"
import { installKimchiHostPorts } from "../work-attribution/host-ports.js"
import { choosePrReportingConsent, reconcilePrReportingConsent } from "./consent-migration.js"
import { prReportingPolicyStartupExtension } from "./startup.js"

installKimchiHostPorts()

const agentDir = join(homedir(), ".config", "kimchi", "harness")
const configPath = join(homedir(), ".config", "kimchi", "config.json")

beforeEach(() => {
	mkdirSync(agentDir, { recursive: true })
	writeFileSync(configPath, "{}\n")
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	vi.stubEnv("KIMCHI_CODING_AGENT_DIR_DERIVED", agentDir)
	vi.stubEnv("KIMCHI_TELEMETRY_ENABLED", "true")
	vi.spyOn(bridge, "setReportingConsent").mockImplementation(writeLegacyReportingConsent)
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
	resetOrgPolicyForTests()
	rmSync(agentDir, { recursive: true, force: true })
})

async function startSession(policy: "ON" | "OFF" | "FORCE_ON" | "FORCE_OFF") {
	await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: policy } })
	const api = createExtensionApi()
	let loaded = false
	const factory = () => {
		loaded = true
	}
	for (const entry of policyManagedExtensionFactories([{ id: COST_PER_PR_RESOURCE_ID, factory }])) {
		await entry.factory(api.api)
	}
	const [startup] = nameExtensions([prReportingPolicyStartupExtension])
	if (typeof startup === "function") throw new Error("expected a named startup extension")
	await startup.factory(api.api)
	await api.emit("session_start", { type: "session_start", reason: "new" }, createContext())
	return { loaded }
}

describe("PR reporting policy startup when Cost to PR is gated off", { timeout: 30_000 }, () => {
	it.each([
		"OFF",
		"FORCE_OFF",
	] as const)("restores the saved opt-out after FORCE_ON when startup runs with %s", async (next) => {
		await setOrgPolicyForTests({})
		await choosePrReportingConsent(agentDir, "off", configPath)
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })
		await expect(reconcilePrReportingConsent(agentDir, configPath)).resolves.toBe("unchanged")
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("on")

		const { loaded } = await startSession(next)

		expect(loaded).toBe(false)
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		if (next === "OFF") expect(readPrReportingPolicy(configPath).policy).toBeUndefined()
		else expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "off", previous: "off" })
	})

	it("applies FORCE_OFF to the legacy mirror when the resource is gated off at startup", async () => {
		await setOrgPolicyForTests({})
		await choosePrReportingConsent(agentDir, "on", configPath)

		const { loaded } = await startSession("FORCE_OFF")

		expect(loaded).toBe(false)
		expect((await readReportingConsentSnapshot(agentDir)).choice).toBe("off")
		expect(readPrReportingPolicy(configPath).policy).toMatchObject({ enforcement: "off", previous: "on" })
	})
})
