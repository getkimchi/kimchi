import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../cli-args.js"
import { createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import permissionsExtension from "../permissions/index.js"
import { clearPermissionModeEnv, getPermissionMode } from "../permissions/mode-controller.js"
import { hasActiveFerment } from "./state.js"

const isFermentLegacyEnabledMock = vi.hoisted(() => vi.fn<() => boolean>())
const markFermentLegacyLoadedSpy = vi.hoisted(() => vi.fn<() => void>())
vi.mock("./resource.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./resource.js")>()),
	isFermentLegacyEnabled: isFermentLegacyEnabledMock,
	markFermentLegacyLoaded: markFermentLegacyLoadedSpy,
}))

const acpHost = vi.hoisted(() => ({ value: false }))
vi.mock("../../modes/acp/state.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../modes/acp/state.js")>()),
	isAcpSessionHost: () => acpHost.value,
}))

import fermentExtension from "./index.js"
import { fermentLegacyOffExtension, selectFermentLegacyExtension } from "./legacy-select.js"

describe("selectFermentLegacyExtension", () => {
	beforeEach(() => {
		isFermentLegacyEnabledMock.mockReset()
	})

	it("picks V1 when legacy is on at startup", () => {
		isFermentLegacyEnabledMock.mockReturnValue(true)
		expect(selectFermentLegacyExtension()).toBe(fermentExtension)
	})

	it("picks the off extension when legacy is off at startup", () => {
		isFermentLegacyEnabledMock.mockReturnValue(false)
		expect(selectFermentLegacyExtension()).toBe(fermentLegacyOffExtension)
	})

	// With legacy off, /ferment-legacy is not a command, the same as any unknown name.
	it("the off extension registers no command and no tool", () => {
		const harness = createExtensionApi()
		fermentLegacyOffExtension(harness.api)
		expect(harness.registerCommand).not.toHaveBeenCalled()
		expect(harness.registerTool).not.toHaveBeenCalled()
	})
})

// Legacy Ferment is not supported over ACP.
describe("legacy Ferment over ACP", () => {
	beforeEach(() => {
		acpHost.value = true
	})

	afterEach(() => {
		acpHost.value = false
	})

	it("V1 registers nothing and is not marked loaded, even when legacy is on", () => {
		isFermentLegacyEnabledMock.mockReturnValue(true)
		const harness = createExtensionApi()
		fermentExtension(harness.api)
		expect(harness.registerCommand).not.toHaveBeenCalled()
		expect(harness.registerTool).not.toHaveBeenCalled()
		expect(markFermentLegacyLoadedSpy).not.toHaveBeenCalled()
	})
})

describe("stale KIMCHI_ACTIVE_FERMENT", () => {
	afterEach(() => {
		delete process.env.KIMCHI_ACTIVE_FERMENT
		acpHost.value = false
	})

	it("the off extension clears a stale active-ferment id, so permissions do not elevate", () => {
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
		fermentLegacyOffExtension(createExtensionApi().api)
		expect(hasActiveFerment()).toBe(false)
	})

	it("the off extension clears it over ACP too", () => {
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
		acpHost.value = true
		fermentLegacyOffExtension(createExtensionApi().api)
		expect(hasActiveFerment()).toBe(false)
	})

	it("V1 clears it when it does not load over ACP", () => {
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
		acpHost.value = true
		fermentExtension(createExtensionApi().api)
		expect(hasActiveFerment()).toBe(false)
		expect(markFermentLegacyLoadedSpy).not.toHaveBeenCalled()
	})
})

// Runs the real permissions session_start, because the bug was the mode
// switching to yolo, not only the env var staying set.
describe("stale KIMCHI_ACTIVE_FERMENT and the permissions mode", () => {
	const envKeys = ["KIMCHI_PERMISSIONS", "KIMCHI_ACTIVE_FERMENT", "KIMCHI_PARENT_SESSION_ID"] as const
	let savedEnv: Record<string, string | undefined>
	let sessionCounter = 0

	beforeEach(() => {
		savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
		// A parent session id changes where the initial mode is read from.
		delete process.env.KIMCHI_PARENT_SESSION_ID
		populateCliArgs([])
		process.env.KIMCHI_PERMISSIONS = "plan"
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
	})

	afterEach(() => {
		for (const key of envKeys) {
			if (savedEnv[key] === undefined) delete process.env[key]
			else process.env[key] = savedEnv[key]
		}
		populateCliArgs([])
	})

	async function startSession(withOffExtension: boolean) {
		// Mode controllers are global per session id, so each test needs its own.
		const sessionId = `legacy-off-perm-${++sessionCounter}`
		const harness = createExtensionApi()
		if (withOffExtension) fermentLegacyOffExtension(harness.api)
		permissionsExtension(harness.api)
		const ctx = createContext({ sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } })
		await harness.emit("session_start", { reason: "startup" }, ctx)
		const mode = getPermissionMode(sessionId)
		clearPermissionModeEnv(sessionId)
		return mode
	}

	it("keeps plan mode when the off extension loads before permissions", async () => {
		const mode = await startSession(true)
		expect(mode?.mode).toBe("plan")
		expect(mode?.initiatedBy).not.toBe("ferment")
	})

	// Control: proves the test above depends on the off extension, not on the setup.
	it("switches to yolo for Ferment when the off extension does not load", async () => {
		const mode = await startSession(false)
		expect(mode).toMatchObject({ mode: "yolo", initiatedBy: "ferment" })
	})
})
