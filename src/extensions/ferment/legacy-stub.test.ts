import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { populateCliArgs } from "../../cli-args.js"
import { createCommandContext, createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import permissionsExtension from "../permissions/index.js"
import { clearPermissionModeEnv, getPermissionMode } from "../permissions/mode-controller.js"
import { hasActiveFerment } from "./state.js"

const isFermentLegacyEnabledMock = vi.hoisted(() => vi.fn<() => boolean>())
const fermentLegacyNotLoadedMessageMock = vi.hoisted(() => vi.fn<(subject: string) => string>())
const markFermentLegacyLoadedSpy = vi.hoisted(() => vi.fn<() => void>())
vi.mock("./resource.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./resource.js")>()),
	isFermentLegacyEnabled: isFermentLegacyEnabledMock,
	fermentLegacyNotLoadedMessage: fermentLegacyNotLoadedMessageMock,
	markFermentLegacyLoaded: markFermentLegacyLoadedSpy,
}))

const acpHost = vi.hoisted(() => ({ value: false }))
vi.mock("../../modes/acp/state.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../modes/acp/state.js")>()),
	isAcpSessionHost: () => acpHost.value,
}))

import fermentExtension from "./index.js"
import { fermentLegacyStubExtension, selectFermentLegacyExtension } from "./legacy-stub.js"

describe("selectFermentLegacyExtension", () => {
	beforeEach(() => {
		isFermentLegacyEnabledMock.mockReset()
	})

	it("picks V1 when legacy is on at startup, so the stub does not take its name", () => {
		isFermentLegacyEnabledMock.mockReturnValue(true)
		expect(selectFermentLegacyExtension()).toBe(fermentExtension)
	})

	// Regression: with legacy off nothing owned /ferment-legacy, so the text
	// went to the model as a prompt.
	it("picks the stub when legacy is off at startup", () => {
		isFermentLegacyEnabledMock.mockReturnValue(false)
		expect(selectFermentLegacyExtension()).toBe(fermentLegacyStubExtension)
	})
})

describe("fermentLegacyStubExtension", () => {
	let consoleWarn: ReturnType<typeof vi.spyOn>

	beforeEach(() => {
		fermentLegacyNotLoadedMessageMock.mockReset()
		fermentLegacyNotLoadedMessageMock.mockImplementation((subject) => `${subject} is not loaded.`)
		consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {})
	})

	afterEach(() => {
		consoleWarn.mockRestore()
	})

	function setup() {
		const harness = createExtensionApi()
		fermentLegacyStubExtension(harness.api)
		return { harness, command: harness.getRegisteredCommand("ferment-legacy") }
	}

	it("registers only the /ferment-legacy command", () => {
		const { harness, command } = setup()
		expect(harness.registerCommand).toHaveBeenCalledTimes(1)
		expect(command.description).toBe("Legacy Ferment (V1) is not loaded. Run it to see how to turn it on.")
		expect(harness.registerTool).not.toHaveBeenCalled()
	})

	it("shows the not-loaded message as a warning and sends nothing to the model", async () => {
		const { harness, command } = setup()
		const ctx = createCommandContext()
		await command.handler("", ctx)
		expect(fermentLegacyNotLoadedMessageMock).toHaveBeenCalledWith("/ferment-legacy")
		expect(ctx.ui.notify).toHaveBeenCalledWith("/ferment-legacy is not loaded.", "warning")
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it.each([
		"list",
		'new "Name"',
		"switch abc",
		"  exit  ",
	])("ignores the arguments in /ferment-legacy %s", async (args) => {
		const { harness, command } = setup()
		const ctx = createCommandContext()
		await command.handler(args, ctx)
		expect(fermentLegacyNotLoadedMessageMock).toHaveBeenCalledWith("/ferment-legacy")
		expect(ctx.ui.notify).toHaveBeenCalledWith("/ferment-legacy is not loaded.", "warning")
		expect(harness.sendMessage).not.toHaveBeenCalled()
	})

	it("prints the message to stderr when there is no UI, as in print mode", async () => {
		const { command } = setup()
		const ctx = { ...createCommandContext(), hasUI: false }
		await command.handler("list", ctx)
		expect(ctx.ui.notify).not.toHaveBeenCalled()
		expect(consoleWarn).toHaveBeenCalledWith("/ferment-legacy is not loaded.")
	})
})

// Legacy Ferment is not supported over ACP: neither V1 nor its stub loads there.
describe("legacy Ferment over ACP", () => {
	beforeEach(() => {
		acpHost.value = true
	})

	afterEach(() => {
		acpHost.value = false
	})

	it("the stub registers nothing, so ACP has no /ferment-legacy", () => {
		const harness = createExtensionApi()
		fermentLegacyStubExtension(harness.api)
		expect(harness.registerCommand).not.toHaveBeenCalled()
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

	it("the stub clears a stale active-ferment id, so permissions do not elevate", () => {
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
		fermentLegacyStubExtension(createExtensionApi().api)
		expect(hasActiveFerment()).toBe(false)
	})

	it("the stub clears it over ACP too, before it returns", () => {
		process.env.KIMCHI_ACTIVE_FERMENT = "stale-legacy-run"
		acpHost.value = true
		fermentLegacyStubExtension(createExtensionApi().api)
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

	async function startSession(withStub: boolean) {
		// Mode controllers are global per session id, so each test needs its own.
		const sessionId = `legacy-stub-perm-${++sessionCounter}`
		const harness = createExtensionApi()
		if (withStub) fermentLegacyStubExtension(harness.api)
		permissionsExtension(harness.api)
		const ctx = createContext({ sessionManager: { getSessionId: () => sessionId, getEntries: () => [] } })
		await harness.emit("session_start", { reason: "startup" }, ctx)
		const mode = getPermissionMode(sessionId)
		clearPermissionModeEnv(sessionId)
		return mode
	}

	it("keeps plan mode when the stub loads before permissions", async () => {
		const mode = await startSession(true)
		expect(mode?.mode).toBe("plan")
		expect(mode?.initiatedBy).not.toBe("ferment")
	})

	// Control: proves the test above depends on the stub, not on the setup.
	it("switches to yolo for Ferment when the stub does not load", async () => {
		const mode = await startSession(false)
		expect(mode).toMatchObject({ mode: "yolo", initiatedBy: "ferment" })
	})
})
