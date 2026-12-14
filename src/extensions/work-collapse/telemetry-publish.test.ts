import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import registerToolGrouping, {
	maybeInjectCollapseWorkSetting,
	resetToolGroupingSessionState,
} from "../tool-grouping.js"
import { WORK_COLLAPSE_EVENTS } from "./events.js"

describe("collapse work setting change publishing", () => {
	let agentDir: string
	let previousAgentDir: string | undefined
	let harness: ReturnType<typeof createExtensionApi>

	beforeEach(() => {
		previousAgentDir = process.env.KIMCHI_CODING_AGENT_DIR
		agentDir = mkdtempSync(join(tmpdir(), "collapse-publish-"))
		process.env.KIMCHI_CODING_AGENT_DIR = agentDir
		resetToolGroupingSessionState(agentDir)
		harness = createExtensionApi()
		registerToolGrouping(harness.api)
	})

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.KIMCHI_CODING_AGENT_DIR
		else process.env.KIMCHI_CODING_AGENT_DIR = previousAgentDir
		rmSync(agentDir, { recursive: true, force: true })
		resetToolGroupingSessionState()
	})

	function settingsList() {
		const list = { items: [] as Array<{ id: string; currentValue: string }>, onChange: vi.fn() }
		maybeInjectCollapseWorkSetting(list)
		return list as unknown as { items: typeof list.items; onChange: (id: string, value: string) => void }
	}

	function writeGlobal(settings: Record<string, unknown>): void {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings))
		resetToolGroupingSessionState(agentDir)
	}

	const published = () =>
		harness.emitEvent.mock.calls.filter(([channel]) => channel === WORK_COLLAPSE_EVENTS.SETTING_CHANGED)

	it("publishes one fact for an accepted change", () => {
		// The starting value is "off" here, not the default, so the old mode is explicit.
		writeGlobal({ collapseWork: "off" })
		settingsList().onChange("collapse-work", "tools")
		expect(published()).toEqual([
			[
				WORK_COLLAPSE_EVENTS.SETTING_CHANGED,
				{ oldMode: "off", newMode: "tools", scope: "global", source: "settings-ui" },
			],
		])
	})

	it("publishes one fact from the all default", () => {
		settingsList().onChange("collapse-work", "tools")
		expect(published()).toEqual([
			[
				WORK_COLLAPSE_EVENTS.SETTING_CHANGED,
				{ oldMode: "all", newMode: "tools", scope: "global", source: "settings-ui" },
			],
		])
	})

	it("shows all in the settings row when nothing is set", () => {
		expect(settingsList().items.find((item) => item.id === "collapse-work")?.currentValue).toBe("all")
	})

	it("shows off in the settings row when the global file says off", () => {
		writeGlobal({ collapseWork: "off" })
		expect(settingsList().items.find((item) => item.id === "collapse-work")?.currentValue).toBe("off")
	})

	it("publishes nothing when the value does not change", () => {
		writeGlobal({ collapseWork: "off" })
		settingsList().onChange("collapse-work", "off")
		expect(published()).toEqual([])
	})

	it("publishes nothing when the write fails", () => {
		writeFileSync(join(agentDir, "settings.json"), "{ not json")
		settingsList().onChange("collapse-work", "all")
		expect(published()).toEqual([])
	})

	it("keeps the write when publishing throws", () => {
		harness.emitEvent.mockImplementationOnce(() => {
			throw new Error("bus down")
		})
		const list = settingsList()
		expect(() => list.onChange("collapse-work", "all")).not.toThrow()
		resetToolGroupingSessionState(agentDir)
		const fresh = settingsList()
		expect(fresh.items.find((item) => item.id === "collapse-work")?.currentValue).toBe("all")
	})

	it("publishes nothing for other settings rows", () => {
		settingsList().onChange("theme", "dark")
		expect(published()).toEqual([])
	})
})
