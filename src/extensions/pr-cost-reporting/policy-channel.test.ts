import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { COST_PER_PR_RESOURCE_ID } from "@getkimchi/kimchi-bridge/reconcile"
import { afterEach, describe, expect, it } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { prReportingConsentHeld } from "./policy.js"

describe("reporting channel activation under a consent conflict", () => {
	let directory: string

	afterEach(() => {
		resetOrgPolicyForTests()
		rmSync(directory, { recursive: true, force: true })
	})

	it("holds before activation but permits the channel after valid metadata is saved", async () => {
		directory = mkdtempSync(join(tmpdir(), "kimchi-pr-channel-"))
		const configPath = join(directory, "config.json")
		writeFileSync(
			configPath,
			JSON.stringify({
				prReporting: "on",
				prReportingSync: { protocol: 1, state: "conflict", config: "on", legacy: "on", legacyVersion: 0 },
			}),
		)
		mkdirSync(join(directory, "pr-cost-reporting"), { recursive: true })
		writeFileSync(
			join(directory, "pr-cost-reporting", "state.json"),
			JSON.stringify({ version: 1, enabled: false, producerId: "44444444-4444-4444-8444-444444444444", entries: {} }),
		)
		writeFileSync(join(directory, "pr-cost-reporting", "state.version"), "0")
		await setOrgPolicyForTests({ resources: { [COST_PER_PR_RESOURCE_ID]: "FORCE_ON" } })

		expect(prReportingConsentHeld(configPath, directory)).toBe(true)
		writePrReportingPolicy("on", "on", configPath)
		expect(prReportingConsentHeld(configPath, directory)).toBe(false)
	})
})

import { writePrReportingPolicy } from "../../config.js"
