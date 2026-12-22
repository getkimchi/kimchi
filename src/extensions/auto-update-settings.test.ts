// Tests for src/extensions/auto-update-settings.ts.
//
// Strategy: focus on `runManualUpdate()` + the re-exports. The TUI menu
// handler is thin glue over `ctx.ui.select` / `ctx.ui.notify` from
// @earendil-works/pi-coding-agent and is exercised manually in the
// harness itself — booting the TUI in vitest is out of scope.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommandContext } from "./__mocks__/context.js"
import { createExtensionApi } from "./__mocks__/extension-api.js"

const mockCheckForUpdate = vi.fn()
const mockApplyUpdate = vi.fn()
const mockLoadAutoUpdateSetting = vi.fn(() => true)
const mockLoadAutoUpdateNoticeShown = vi.fn(() => false)
const mockMarkAutoUpdateNoticeShown = vi.fn()
const mockSaveAutoUpdateSetting = vi.fn()
const mockIsHomebrewInstall = vi.fn(() => false)
const mockGetVersion = vi.fn(() => "1.0.0")

const mockParseCanarySha7 = vi.fn(() => null as string | null)
const mockAcquireUpdaterLock = vi.fn()
const mockSaveLastInstalled = vi.fn()
const mockLoadLastInstalled = vi.fn(() => null as { tag: string } | null)
const mockReadInstalledVersion = vi.fn(() => null as string | null)

vi.mock("../update/paths.js", () => ({
	isHomebrewInstall: mockIsHomebrewInstall,
}))
vi.mock("../update/lock.js", () => ({
	acquireUpdaterLock: (...args: unknown[]) => mockAcquireUpdaterLock(...args),
}))
vi.mock("../update/settings.js", () => ({
	loadAutoUpdateSetting: mockLoadAutoUpdateSetting,
	saveAutoUpdateSetting: mockSaveAutoUpdateSetting,
	loadAutoUpdateNoticeShown: mockLoadAutoUpdateNoticeShown,
	markAutoUpdateNoticeShown: mockMarkAutoUpdateNoticeShown,
}))
vi.mock("../update/workflow.js", () => ({
	checkForUpdate: mockCheckForUpdate,
	applyUpdate: mockApplyUpdate,
	parseCanarySha7: mockParseCanarySha7,
	readInstalledVersion: mockReadInstalledVersion,
}))
vi.mock("../update/state.js", () => ({
	saveLastInstalled: mockSaveLastInstalled,
	loadLastInstalled: mockLoadLastInstalled,
}))
vi.mock("../utils.js", () => ({
	getVersion: mockGetVersion,
}))

// Imports must come AFTER the vi.mock calls.
const extension = await import("./auto-update-settings.js")
const {
	runManualUpdate,
	loadAutoUpdateSetting,
	saveAutoUpdateSetting,
	loadAutoUpdateNoticeShown,
	markAutoUpdateNoticeShown,
	default: defaultExport,
} = extension

function resetMocks(): void {
	mockCheckForUpdate.mockReset()
	mockApplyUpdate.mockReset()
	mockLoadAutoUpdateSetting.mockReset()
	mockLoadAutoUpdateNoticeShown.mockReset()
	mockMarkAutoUpdateNoticeShown.mockReset()
	mockSaveAutoUpdateSetting.mockReset()
	mockIsHomebrewInstall.mockReset()
	mockGetVersion.mockReset()
	mockParseCanarySha7.mockReset()
	mockLoadAutoUpdateSetting.mockReturnValue(true)
	mockLoadAutoUpdateNoticeShown.mockReturnValue(false)
	mockIsHomebrewInstall.mockReturnValue(false)
	mockGetVersion.mockReturnValue("1.0.0")
	mockParseCanarySha7.mockReturnValue(null)
	mockAcquireUpdaterLock.mockReset()
	mockAcquireUpdaterLock.mockReturnValue({ release: vi.fn() })
	mockSaveLastInstalled.mockReset()
	mockLoadLastInstalled.mockReset()
	mockLoadLastInstalled.mockReturnValue(null)
	mockReadInstalledVersion.mockReset()
	mockReadInstalledVersion.mockReturnValue(null)
	mockCheckForUpdate.mockResolvedValue({
		currentVersion: "1.0.0",
		latestVersion: "1.0.0",
		tag: "v1.0.0",
		releaseUrl: "",
		hasUpdate: false,
		cached: false,
	})
}

beforeEach(() => {
	resetMocks()
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("re-exports delegate to the underlying modules", () => {
	it("loadAutoUpdateSetting delegates to settings.loadAutoUpdateSetting", () => {
		mockLoadAutoUpdateSetting.mockReturnValue(true)
		expect(loadAutoUpdateSetting()).toBe(true)
		expect(mockLoadAutoUpdateSetting).toHaveBeenCalledOnce()
	})

	it("saveAutoUpdateSetting delegates to settings.saveAutoUpdateSetting", () => {
		saveAutoUpdateSetting(false)
		expect(mockSaveAutoUpdateSetting).toHaveBeenCalledWith(false)
	})

	it("loadAutoUpdateNoticeShown delegates to settings.loadAutoUpdateNoticeShown", () => {
		mockLoadAutoUpdateNoticeShown.mockReturnValue(true)
		expect(loadAutoUpdateNoticeShown()).toBe(true)
		expect(mockLoadAutoUpdateNoticeShown).toHaveBeenCalledOnce()
	})

	it("markAutoUpdateNoticeShown delegates to settings.markAutoUpdateNoticeShown", () => {
		markAutoUpdateNoticeShown()
		expect(mockMarkAutoUpdateNoticeShown).toHaveBeenCalledOnce()
	})
})

describe("auto-update setting reflects in the toggle label state", () => {
	// The menu label ("Auto-update: ON" / "OFF") is built inline in
	// autoUpdateLabel() from loadAutoUpdateSetting(). We assert the
	// underlying state the label consumes — which is the same guarantee
	// the menu handler relies on. Booting the TUI select list in vitest
	// is out of scope.

	it("returns true when the toggle is on — label would read 'Auto-update: ON'", () => {
		mockLoadAutoUpdateSetting.mockReturnValue(true)
		expect(loadAutoUpdateSetting()).toBe(true)
	})

	it("returns false after saveAutoUpdateSetting(false) — label would read 'Auto-update: OFF'", () => {
		mockLoadAutoUpdateSetting.mockReturnValueOnce(false)
		// Simulate the toggle handler calling save then re-reading:
		saveAutoUpdateSetting(false)
		expect(mockSaveAutoUpdateSetting).toHaveBeenCalledWith(false)
		expect(loadAutoUpdateSetting()).toBe(false)
	})
})

describe("runManualUpdate — happy path", () => {
	it("calls checkForUpdate with skipCache: true and canary: false on stable", async () => {
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "1.0.0",
			latestVersion: "1.0.0",
			tag: "v1.0.0",
			releaseUrl: "",
			hasUpdate: false,
			cached: false,
		})
		await runManualUpdate()
		expect(mockCheckForUpdate).toHaveBeenCalledWith({
			currentVersion: "1.0.0",
			skipCache: true,
			canary: false,
		})
	})

	it("checks canary channel when running a canary build", async () => {
		mockGetVersion.mockReturnValue("0.0.0-canary.20260509.abc1234")
		mockParseCanarySha7.mockReturnValue("abc1234")
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "0.0.0-canary.20260509.abc1234",
			latestVersion: "0.0.0-canary.20260510.def5678",
			tag: "canary",
			releaseUrl: "",
			hasUpdate: false,
			cached: false,
		})
		await runManualUpdate()
		expect(mockCheckForUpdate).toHaveBeenCalledWith({
			currentVersion: "0.0.0-canary.20260509.abc1234",
			skipCache: true,
			canary: true,
		})
	})

	it("returns {ok: true, message: 'Already up to date ...'} when hasUpdate is false", async () => {
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "1.0.0",
			latestVersion: "1.0.0",
			tag: "v1.0.0",
			releaseUrl: "",
			hasUpdate: false,
			cached: false,
		})
		const result = await runManualUpdate()
		expect(result).toEqual({ ok: true, message: "Already up to date (1.0.0)" })
		expect(mockApplyUpdate).not.toHaveBeenCalled()
	})

	it("calls applyUpdate({tag}) when an update is available and returns success", async () => {
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "1.0.0",
			latestVersion: "1.1.0",
			tag: "v1.1.0",
			releaseUrl: "https://example/v1.1.0",
			hasUpdate: true,
			cached: false,
		})
		mockApplyUpdate.mockResolvedValue({ from: "1.0.0", to: "1.1.0" })

		const result = await runManualUpdate()
		expect(mockApplyUpdate).toHaveBeenCalledWith({ tag: "v1.1.0" })
		expect(result.ok).toBe(true)
		expect(result.message).toContain("1.1.0")
		expect(result.message).toContain("Restart your terminal")
	})

	it("records the installed tag so background ticks dedup the same release", async () => {
		// Without this record the session's next tick would reinstall what the
		// user just installed: its own version check stays stale for the whole
		// process lifetime (the install applies to the NEXT launch).
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "1.0.0",
			latestVersion: "1.1.0",
			tag: "v1.1.0",
			releaseUrl: "",
			hasUpdate: true,
			cached: false,
		})
		mockApplyUpdate.mockResolvedValue({ from: "1.0.0", to: "1.1.0" })

		const result = await runManualUpdate()
		expect(result.ok).toBe(true)
		expect(mockSaveLastInstalled).toHaveBeenCalledWith("v1.1.0")
	})
})

describe("runManualUpdate — release already installed by a background tick", () => {
	const available = {
		currentVersion: "1.0.0",
		latestVersion: "2.0.0",
		tag: "v2.0.0",
		releaseUrl: "",
		hasUpdate: true,
		cached: false,
	}

	beforeEach(() => {
		mockCheckForUpdate.mockResolvedValue(available)
		mockApplyUpdate.mockResolvedValue(undefined)
	})

	it("skips the install when the record and the files both name the release", async () => {
		mockLoadLastInstalled.mockReturnValue({ tag: "v2.0.0" })
		mockReadInstalledVersion.mockReturnValue("2.0.0")

		const result = await runManualUpdate()

		expect(mockApplyUpdate).not.toHaveBeenCalled()
		expect(result).toEqual({ ok: true, message: "2.0.0 is already installed. Restart your terminal." })
	})

	it.each([
		{ name: "no record exists", record: null, onDisk: "2.0.0" },
		{ name: "the record names another release", record: { tag: "v1.5.0" }, onDisk: "2.0.0" },
		{ name: "an older version was put back on disk", record: { tag: "v2.0.0" }, onDisk: "1.0.0" },
		{ name: "the installed version cannot be read", record: { tag: "v2.0.0" }, onDisk: null },
	])("installs when $name", async ({ record, onDisk }) => {
		mockLoadLastInstalled.mockReturnValue(record)
		mockReadInstalledVersion.mockReturnValue(onDisk)

		await runManualUpdate()

		expect(mockApplyUpdate).toHaveBeenCalledWith({ tag: "v2.0.0" })
	})
})

describe("runManualUpdate — failure paths", () => {
	it("returns {ok: false, ...} when applyUpdate throws and does not rethrow", async () => {
		mockCheckForUpdate.mockResolvedValue({
			currentVersion: "1.0.0",
			latestVersion: "1.1.0",
			tag: "v1.1.0",
			releaseUrl: "",
			hasUpdate: true,
			cached: false,
		})
		mockApplyUpdate.mockRejectedValue(new Error("smoke test failed"))
		const warnSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

		const result = await runManualUpdate()
		expect(result.ok).toBe(false)
		expect(result.message).toBe("Update failed: smoke test failed")
		expect(mockSaveLastInstalled).not.toHaveBeenCalled()
		// We should have written a log line so the failure is visible.
		expect(warnSpy).toHaveBeenCalled()
		const written = warnSpy.mock.calls.map((c) => String(c[0])).join("")
		expect(written).toContain("manual update failed")
	})

	it("returns {ok: false, ...} when checkForUpdate throws and does not rethrow", async () => {
		mockCheckForUpdate.mockRejectedValue(new Error("network down"))
		const warnSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

		const result = await runManualUpdate()
		expect(result.ok).toBe(false)
		expect(result.message).toBe("Update check failed: network down")
		expect(mockApplyUpdate).not.toHaveBeenCalled()
		expect(warnSpy).toHaveBeenCalled()
		const written = warnSpy.mock.calls.map((c) => String(c[0])).join("")
		expect(written).toContain("update check failed")
	})
})

describe("runManualUpdate — updater lock", () => {
	it("refuses to start when another session holds the lock", async () => {
		mockAcquireUpdaterLock.mockReturnValue(null)
		const result = await runManualUpdate()
		expect(result.ok).toBe(false)
		expect(result.message).toContain("already in progress")
		expect(mockCheckForUpdate).not.toHaveBeenCalled()
	})

	it("does not let an unwritable lock file block a manual update", async () => {
		await runManualUpdate()
		expect(mockAcquireUpdaterLock).toHaveBeenCalledWith({ allowUnavailable: true })
	})

	it("releases the lock on the success path", async () => {
		const release = vi.fn()
		mockAcquireUpdaterLock.mockReturnValue({ release })
		const result = await runManualUpdate()
		expect(result.ok).toBe(true)
		expect(release).toHaveBeenCalledOnce()
	})

	it("releases the lock when the check throws", async () => {
		const release = vi.fn()
		mockAcquireUpdaterLock.mockReturnValue({ release })
		mockCheckForUpdate.mockRejectedValue(new Error("boom"))
		vi.spyOn(process.stderr, "write").mockImplementation(() => true)
		await runManualUpdate()
		expect(release).toHaveBeenCalledOnce()
	})
})

describe("update menu notices", () => {
	it("keeps only the update result after a successful manual update", async () => {
		mockLoadAutoUpdateSetting.mockReturnValue(false)
		const harness = createExtensionApi()
		defaultExport(harness.api)
		const ctx = createCommandContext({ ui: { select: vi.fn(async () => "Update kimchi now") } })

		await harness.getRegisteredCommand("update").handler("", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith("Already up to date (1.0.0)", "info")
	})

	it("saves an auto-update toggle without a confirmation notice", async () => {
		const harness = createExtensionApi()
		defaultExport(harness.api)
		const ctx = createCommandContext({
			ui: { select: vi.fn().mockResolvedValueOnce("Auto-update: ON (toggle off)").mockResolvedValueOnce("Back") },
		})

		await harness.getRegisteredCommand("update").handler("", ctx)

		expect(mockSaveAutoUpdateSetting).toHaveBeenCalledExactlyOnceWith(false)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
	})
})

describe("default export — extension factory", () => {
	it("is a function that accepts a pi-shaped object and registers an `update` command", () => {
		expect(typeof defaultExport).toBe("function")
		const commands: Array<{ name: string; options: { description: string; handler: unknown } }> = []
		const fakePi = {
			registerCommand: (name: string, options: { description: string; handler: (...args: unknown[]) => unknown }) => {
				commands.push({ name, options })
			},
			on: () => {},
		}
		// biome-ignore lint/suspicious/noExplicitAny: fake pi satisfies the structural surface used by this extension
		defaultExport(fakePi as any)
		expect(commands).toHaveLength(1)
		expect(commands[0]?.name).toBe("update")
		expect(commands[0]?.options.description).toBe("Manage kimchi auto-update")
		expect(typeof commands[0]?.options.handler).toBe("function")
	})
})
