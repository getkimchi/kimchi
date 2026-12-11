import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetOrgPolicyForTests } from "../../org-policy.js"
import { setResourceOverride } from "../../resources/store.js"
import { resetCollapseWorkCache } from "../work-collapse-settings.js"
import { invalidateCollapseWorkModeCache, setCollapseWorkSessionCwd } from "./mode.js"
import { invalidateQuietWorkCache, isQuietWorkActive } from "./quiet-work.js"
import { QUIET_WORK_RESOURCE_ID } from "./quiet-work-resource.js"

// quiet-work.test.ts mocks the mode reader for the whole file, so the real default is checked here.
describe("isQuietWorkActive default", () => {
	let agentDir: string
	const previousAgentDir = process.env.KIMCHI_CODING_AGENT_DIR

	function clearCaches(): void {
		resetCollapseWorkCache()
		invalidateCollapseWorkModeCache()
		invalidateQuietWorkCache()
	}

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "kimchi-quiet-default-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		setCollapseWorkSessionCwd(agentDir)
		clearCaches()
	})

	afterEach(() => {
		setCollapseWorkSessionCwd(undefined)
		resetOrgPolicyForTests()
		clearCaches()
		rmSync(agentDir, { recursive: true, force: true })
		if (previousAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
		else process.env.KIMCHI_CODING_AGENT_DIR = previousAgentDir
	})

	it("is active when no settings file exists", () => {
		expect(isQuietWorkActive()).toBe(true)
	})

	it("is inactive when the quiet work resource is switched off", () => {
		setResourceOverride(QUIET_WORK_RESOURCE_ID, false)
		expect(isQuietWorkActive()).toBe(false)
	})
})
