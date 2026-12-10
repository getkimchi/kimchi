import { afterEach, describe, expect, it, vi } from "vitest"
import { getCollapseWorkMode, invalidateCollapseWorkModeCache, setCollapseWorkSessionCwd } from "./mode.js"

// Keep the mode controllable per test instead of touching the user's real settings file.
const settings = vi.hoisted(() => ({ mode: "tools" as "all" | "tools" | "off", reads: 0 }))

import type * as WorkCollapseSettings from "../work-collapse-settings.js"

vi.mock("../work-collapse-settings.js", async (importOriginal) => ({
	...(await importOriginal<typeof WorkCollapseSettings>()),
	readCollapseWorkMode: () => {
		settings.reads += 1
		return settings.mode
	},
	resolveCollapseWorkProjectTrust: () => false,
}))

afterEach(() => {
	vi.useRealTimers()
	settings.mode = "tools"
	settings.reads = 0
	setCollapseWorkSessionCwd(undefined)
})

describe("getCollapseWorkMode caching", () => {
	it("reads the settings file at most once within the TTL window", () => {
		setCollapseWorkSessionCwd(undefined)
		settings.reads = 0
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))

		expect(getCollapseWorkMode()).toBe("tools")
		expect(getCollapseWorkMode()).toBe("tools")
		expect(getCollapseWorkMode()).toBe("tools")
		expect(settings.reads).toBe(1)

		// After the TTL elapses the next read re-consults the file.
		vi.advanceTimersByTime(5_001)
		expect(getCollapseWorkMode()).toBe("tools")
		expect(settings.reads).toBe(2)
	})

	it("invalidateCollapseWorkModeCache forces the next read to observe a change", () => {
		setCollapseWorkSessionCwd(undefined)
		settings.reads = 0
		expect(getCollapseWorkMode()).toBe("tools")
		settings.mode = "off"
		// Without invalidation the cached value is still served.
		expect(getCollapseWorkMode()).toBe("tools")
		invalidateCollapseWorkModeCache()
		expect(getCollapseWorkMode()).toBe("off")
	})

	it("setCollapseWorkSessionCwd drops the cached mode", () => {
		const cwd = "/tmp/quiet-work-session"
		setCollapseWorkSessionCwd(cwd)
		settings.mode = "tools"
		expect(getCollapseWorkMode()).toBe("tools")
		settings.mode = "all"
		setCollapseWorkSessionCwd(cwd)
		expect(getCollapseWorkMode()).toBe("all")
	})
})
