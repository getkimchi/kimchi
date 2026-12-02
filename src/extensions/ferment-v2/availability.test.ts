import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { setResourceOverride } from "../../resources/store.js"
import { isFermentV2Loaded, markFermentV2Loaded, resetFermentV2LoadedForTests } from "./availability.js"
import { FERMENT_V2_RESOURCE_ID } from "./constants.js"

describe("isFermentV2Loaded", () => {
	let agentDir: string
	const savedAgentDir = process.env.KIMCHI_CODING_AGENT_DIR

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "ferment-v2-loaded-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
		if (savedAgentDir === undefined) Reflect.deleteProperty(process.env, "KIMCHI_CODING_AGENT_DIR")
		else process.env.KIMCHI_CODING_AGENT_DIR = savedAgentDir
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("is false before the extension loads, even when the resource is on", () => {
		expect(isFermentV2Loaded()).toBe(false)
	})

	it("is true after load", () => {
		markFermentV2Loaded()
		expect(isFermentV2Loaded()).toBe(true)
	})

	// The setting applies after restart, and the loaded command still works until then.
	it("stays true after load when the user turns Ferment off", () => {
		markFermentV2Loaded()
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		expect(isFermentV2Loaded()).toBe(true)
	})

	it("stays true after load when an org policy refresh locks Ferment off", async () => {
		markFermentV2Loaded()
		await setOrgPolicyForTests({ resources: { [FERMENT_V2_RESOURCE_ID]: "FORCE_OFF" } })
		expect(isFermentV2Loaded()).toBe(true)
	})

	it("is reset by resetFermentV2LoadedForTests", () => {
		markFermentV2Loaded()
		resetFermentV2LoadedForTests()
		expect(isFermentV2Loaded()).toBe(false)
	})
})
