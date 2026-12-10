import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resetCollapseWorkCache } from "../work-collapse-settings.js"
import { getCollapseWorkMode, invalidateCollapseWorkModeCache, setCollapseWorkSessionCwd } from "./mode.js"

// mode.test.ts mocks the reader for the whole file, so the real default is checked here.
describe("getCollapseWorkMode default", () => {
	let agentDir: string
	const previousAgentDir = process.env.KIMCHI_CODING_AGENT_DIR

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "kimchi-mode-default-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		setCollapseWorkSessionCwd(agentDir)
		resetCollapseWorkCache()
		invalidateCollapseWorkModeCache()
	})

	afterEach(() => {
		setCollapseWorkSessionCwd(undefined)
		resetCollapseWorkCache()
		invalidateCollapseWorkModeCache()
		rmSync(agentDir, { recursive: true, force: true })
		if (previousAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
		else process.env.KIMCHI_CODING_AGENT_DIR = previousAgentDir
	})

	it("is all when no settings file exists", () => {
		expect(getCollapseWorkMode()).toBe("all")
	})
})
