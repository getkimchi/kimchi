import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setOrgPolicyForTests } from "../../org-policy.test-utils.js"
import { setResourceOverride } from "../../resources/store.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { isFermentV2LoadedAndEnabled, markFermentV2Loaded, resetFermentV2LoadedForTests } from "./availability.js"
import { FERMENT_V2_RESOURCE_ID } from "./constants.js"
import { fermentStubExtension } from "./stub.js"

// Runs against the real resource store so org policy is covered end to end.
describe("isFermentV2LoadedAndEnabled", () => {
	let agentDir: string
	const savedAgentDir = process.env.KIMCHI_CODING_AGENT_DIR
	const savedEnableResources = process.env.KIMCHI_ENABLE_RESOURCES

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "ferment-v2-loaded-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		Reflect.deleteProperty(process.env, "KIMCHI_ENABLE_RESOURCES")
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
	})

	afterEach(() => {
		resetFermentV2LoadedForTests()
		resetOrgPolicyForTests()
		if (savedAgentDir === undefined) Reflect.deleteProperty(process.env, "KIMCHI_CODING_AGENT_DIR")
		else process.env.KIMCHI_CODING_AGENT_DIR = savedAgentDir
		if (savedEnableResources !== undefined) process.env.KIMCHI_ENABLE_RESOURCES = savedEnableResources
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("is false before the extension loads, even when the resource is on", () => {
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
	})

	it("is true after load with the default setting", () => {
		markFermentV2Loaded()
		expect(isFermentV2LoadedAndEnabled()).toBe(true)
	})

	it("is false after load when the user turns Ferment off", () => {
		markFermentV2Loaded()
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
	})

	it("is false after load when the org locks Ferment off", async () => {
		markFermentV2Loaded()
		await setOrgPolicyForTests({ resources: { [FERMENT_V2_RESOURCE_ID]: "FORCE_OFF" } })
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
	})

	it("is true when the org forces extensions.ferment on, even when disabled locally", async () => {
		markFermentV2Loaded()
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		await setOrgPolicyForTests({ resources: { [FERMENT_V2_RESOURCE_ID]: "FORCE_ON" } })
		expect(isFermentV2LoadedAndEnabled()).toBe(true)
	})

	it("reads the setting on every call, so a mid-session disable hides it at once", () => {
		markFermentV2Loaded()
		expect(isFermentV2LoadedAndEnabled()).toBe(true)
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
		setResourceOverride(FERMENT_V2_RESOURCE_ID, true)
		expect(isFermentV2LoadedAndEnabled()).toBe(true)
	})

	// Pins that the stub must not call markFermentV2Loaded.
	// When Ferment is enabled mid-session, only the stub is loaded; the logo must not advertise /ferment.
	it("stays false with only the stub loaded, even after Ferment is turned on", () => {
		setResourceOverride(FERMENT_V2_RESOURCE_ID, false)
		fermentStubExtension(createExtensionApi().api)
		setResourceOverride(FERMENT_V2_RESOURCE_ID, true)
		expect(isFermentV2LoadedAndEnabled()).toBe(false)
	})
})
