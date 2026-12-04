import { getKeybindings, ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui"
import { expect, it, vi } from "vitest"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import { setupMessage } from "./client.js"
import factoriesExtension from "./index.js"
import { FactoriesPanel } from "./panel.js"

it("asks for a restart when the MCP plugin is off", async () => {
	const pi = createExtensionApi()
	const ctx = createCommandContext()
	factoriesExtension(pi.api)
	await pi.getRegisteredCommand("factories").handler("", ctx)
	expect(ctx.ui.notify).toHaveBeenCalledWith("Enable MCP apps in /resources and restart Kimchi.", "info")
	expect(ctx.ui.custom).not.toHaveBeenCalled()
})

it("opens the inline menu, shows loading and cleans up after a missing-server error", async () => {
	const pi = createExtensionApi()
	const ctx = createCommandContext()
	const dispose = vi.spyOn(FactoriesPanel.prototype, "dispose")
	let finish!: (value: undefined) => void
	const call = vi.fn().mockReturnValue(
		new Promise((resolve) => {
			finish = resolve
		}),
	)
	const screen = new TuiMainScreen(new ProcessTerminal())
	vi.spyOn(screen, "requestRender").mockImplementation(() => {})
	vi.mocked(ctx.ui.custom).mockImplementation(async (factory) => {
		const panel = await factory(screen, testTheme, getKeybindings() as Parameters<typeof factory>[2], vi.fn())
		expect(panel.render(140).join("\n")).toContain("Reading factory runs")
		finish(undefined)
		await vi.waitFor(() => expect(panel.render(140).join("\n")).toContain(setupMessage))
	})
	try {
		factoriesExtension(pi.api, call)
		await pi.getRegisteredCommand("factories").handler("", ctx)
		expect(ctx.ui.custom).toHaveBeenCalledWith(expect.any(Function))
		expect(dispose).toHaveBeenCalledOnce()
	} finally {
		dispose.mockRestore()
	}
})

it("does not start a terminal panel or read data in an RPC session", async () => {
	const pi = createExtensionApi()
	const call = vi.fn()
	factoriesExtension(pi.api, call)
	await pi.getRegisteredCommand("factories").handler("", { ...createCommandContext(), mode: "rpc" })
	expect(call).not.toHaveBeenCalled()
})
