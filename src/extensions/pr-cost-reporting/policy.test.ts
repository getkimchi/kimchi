import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as bridge from "@getkimchi/kimchi-bridge/reconcile"
import { COST_PER_PR_RESOURCE_ID, setDefaultHostPorts } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { readPrReportingPolicy, writePrReportingPolicy } from "../../config.js"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { writeLegacyReportingConsent } from "../__mocks__/legacy-reporting-consent.js"
import { kimchiHostPorts } from "../work-attribution/host-ports.js"
import { reconcilePrReportingConsent } from "./consent-migration.js"
import { effectivePrReportingConsent, prReportingEnforcement } from "./policy.js"

describe("Cost to PR reporting policy", () => {
	let directory: string
	let configPath: string

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "kimchi-pr-reporting-policy-"))
		configPath = join(directory, "config.json")
		writeFileSync(configPath, "{}")
		setDefaultHostPorts({
			...kimchiHostPorts(),
			reportingConsent: () => effectivePrReportingConsent(configPath, directory),
		})
		vi.spyOn(bridge, "setReportingConsent").mockImplementation(writeLegacyReportingConsent)
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		rmSync(directory, { recursive: true, force: true })
		resetOrgPolicyForTests()
	})

	it.each([
		[undefined, undefined],
		["ON", undefined],
		["OFF", undefined],
		["FORCE_ON", "on"],
		["FORCE_OFF", "off"],
	] as const)("maps resource policy %s to PR enforcement %s", async (resource, expected) => {
		await setOrgPolicyForTests({ resources: resource ? { [COST_PER_PR_RESOURCE_ID]: resource } : undefined })
		expect(prReportingEnforcement()).toBe(expected)
	})

	it("overrides saved off independently of telemetry while leaving soft policy unchanged", async () => {
		writeFileSync(configPath, JSON.stringify({ prReporting: "off" }))
		await setOrgPolicyForTests({
			usageReporting: "FORCE_OFF",
			resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" },
		})
		expect(effectivePrReportingConsent(configPath)).toBe("off")
		await reconcilePrReportingConsent(directory, configPath)
		expect(effectivePrReportingConsent(configPath)).toBe("on")
		await setOrgPolicyForTests({
			usageReporting: "FORCE_OFF",
			resources: { [COST_PER_PR_RESOURCE_ID]: "ON" },
		})
		expect(effectivePrReportingConsent(configPath)).toBe("off")
	})

	it("records the pre-enforcement choice and retains it when the forced value changes", () => {
		writePrReportingPolicy("on", "off", configPath)
		expect(readPrReportingPolicy(configPath)).toEqual({
			policy: { protocol: 1, enforcement: "on", previous: "off" },
			invalid: false,
		})
		writePrReportingPolicy("off", readPrReportingPolicy(configPath).policy?.previous ?? "follow-telemetry", configPath)
		const file = JSON.parse(readFileSync(configPath, "utf8"))
		expect(file.prReportingPolicy).toEqual({ protocol: 1, enforcement: "off", previous: "off" })
	})

	it("flags invalid enforcement metadata rather than guessing its provenance", () => {
		writeFileSync(configPath, JSON.stringify({ prReportingPolicy: { protocol: 1, enforcement: "on" } }))
		expect(readPrReportingPolicy(configPath).invalid).toBe(true)
	})
})
