import { describe, expect, it, vi } from "vitest"
import type * as AcpState from "../../modes/acp/state.js"
import { createCommandContext, createContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { createSideChatHost } from "../__mocks__/side-chat-host.js"
import type * as Harness from "./harness.js"
import sideChatExtension from "./index.js"
import { getSideChatBridge, resetSideChatBridges } from "./registry.js"

const live = vi.hoisted(() => ({ compositors: 0, mouseInterceptors: 0, harnessInstalls: 0 }))
/** Set to make getSideChatHost return a fake host (e.g. a non-fullscreen one). */
const hostRef = vi.hoisted(() => ({ host: undefined as unknown }))
const acpMode = vi.hoisted(() => ({ current: false }))
/** The `extensions.side-chat-pill` resource state the extension's factory reads. */
const pillResource = vi.hoisted(() => ({ enabled: true }))

vi.mock("../../resources/store.js", async (importOriginal) => ({
	...(await importOriginal<object>()),
	isResourceEnabled: () => pillResource.enabled,
}))

vi.mock("../../modes/acp/state.js", async (importOriginal) => ({
	...(await importOriginal<typeof AcpState>()),
	get IS_ACP_MODE() {
		return acpMode.current
	},
}))

vi.mock("./harness.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Harness>()
	const counted =
		<T>(add: (hook: T) => () => void, key: keyof typeof live) =>
		(hook: T) => {
			const remove = add(hook)
			live[key]++
			return () => {
				live[key]--
				remove()
			}
		}
	return {
		...actual,
		getSideChatHost: () => hostRef.host ?? actual.getSideChatHost(),
		addCompositor: counted(actual.addCompositor, "compositors"),
		addMouseInterceptor: counted(actual.addMouseInterceptor, "mouseInterceptors"),
		installSideChatHarnessPatch: () => {
			live.harnessInstalls++
			return actual.installSideChatHarnessPatch()
		},
	}
})

function setup() {
	const pi = createExtensionApi()
	sideChatExtension(pi.api)
	return pi
}

describe("side chat extension", () => {
	it("registers its shortcuts and a single /btw command", () => {
		const pi = setup()

		expect(pi.getRegisteredShortcutKeys()).toEqual(["ctrl+alt+left", "ctrl+alt+right"])
		expect(pi.registerCommand.mock.calls.map(([name]) => name)).toEqual(["btw"])
	})

	it("keeps one selection pill across session replacements", async () => {
		const pi = setup()
		const ctx = createContext()

		await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
		await pi.emit("session_shutdown", { type: "session_shutdown", reason: "new" }, ctx)
		await pi.emit("session_start", { type: "session_start", reason: "new" }, ctx)
		await pi.emit("session_start", { type: "session_start", reason: "reload" }, ctx)

		expect({ compositors: live.compositors, mouseInterceptors: live.mouseInterceptors }).toEqual({
			compositors: 1,
			mouseInterceptors: 1,
		})

		await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)

		expect({ compositors: live.compositors, mouseInterceptors: live.mouseInterceptors }).toEqual({
			compositors: 0,
			mouseInterceptors: 0,
		})
	})

	it("registers no pill without a UI", async () => {
		const pi = setup()

		await pi.emit("session_start", { type: "session_start", reason: "startup" }, createContext({ hasUI: false }))

		expect({ compositors: live.compositors, mouseInterceptors: live.mouseInterceptors }).toEqual({
			compositors: 0,
			mouseInterceptors: 0,
		})
	})

	it('registers no pill when the "Add to side chat" button resource is off, but keeps /btw and the shortcuts', async () => {
		pillResource.enabled = false
		try {
			const pi = setup()

			expect(pi.getRegisteredShortcutKeys()).toEqual(["ctrl+alt+left", "ctrl+alt+right"])
			expect(pi.registerCommand.mock.calls.map(([name]) => name)).toEqual(["btw"])

			await pi.emit("session_start", { type: "session_start", reason: "startup" }, createContext())

			expect({ compositors: live.compositors, mouseInterceptors: live.mouseInterceptors }).toEqual({
				compositors: 0,
				mouseInterceptors: 0,
			})
		} finally {
			pillResource.enabled = true
		}
	})
})

describe("side chat in ACP mode", () => {
	it("registers /btw and an ACP bridge without installing the TUI patch", async () => {
		acpMode.current = true
		try {
			const installsBefore = live.harnessInstalls
			const pi = setup()
			expect(pi.getRegisteredShortcutKeys()).toEqual(["ctrl+alt+left", "ctrl+alt+right"])
			expect(pi.registerCommand.mock.calls.map(([name]) => name)).toEqual(["btw"])
			expect(live.harnessInstalls).toBe(installsBefore)

			const ctx = createCommandContext()
			await pi.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
			const sessionId = ctx.sessionManager.getSessionId()
			expect(getSideChatBridge(sessionId)).toBeDefined()

			await pi.getRegisteredCommand("btw").handler("history", ctx)
			expect(ctx.ui.notify).toHaveBeenCalledWith("No side chats in this session yet. Start one with /btw.", "info")

			await pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)
			expect(getSideChatBridge(sessionId)).toBeUndefined()
		} finally {
			acpMode.current = false
			resetSideChatBridges()
		}
	})
})

describe("side chat extension errors", () => {
	it("explains that /btw needs the interactive TUI", async () => {
		const pi = setup()
		const ctx = createCommandContext()

		await pi.getRegisteredCommand("btw").handler("why?", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith("Side chat needs the interactive TUI.", "warning")
		expect(pi.appendEntry).not.toHaveBeenCalled()
	})

	it("shows an informational hint (not a warning) when the TUI is not fullscreen", async () => {
		const { host } = createSideChatHost()
		vi.mocked(host.isFullscreen).mockReturnValue(false)
		hostRef.host = host
		try {
			const pi = setup()
			const ctx = createCommandContext()

			await pi.getRegisteredCommand("btw").handler("why?", ctx)

			expect(ctx.ui.notify).toHaveBeenCalledWith(
				"Side chat needs the fullscreen TUI mode. Turn it on via /settings → TUI mode, then run /btw again.",
				"info",
			)
			expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("fullscreen"), "warning")
			expect(pi.appendEntry).not.toHaveBeenCalled()
		} finally {
			hostRef.host = undefined
		}
	})

	it("tells the user when there is no history yet", async () => {
		const pi = setup()
		const ctx = createCommandContext()

		await pi.getRegisteredCommand("btw").handler("history", ctx)

		expect(ctx.ui.notify).toHaveBeenCalledWith("No side chats in this session yet. Start one with /btw.", "info")
	})
})
