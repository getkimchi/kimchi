import { getKeybindings, ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui"
import { expect, it, vi } from "vitest"
import * as credentials from "../../auth/gateway-credentials.js"
import { createCommandContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { testTheme } from "../__mocks__/theme.js"
import factoriesExtension from "./index.js"
import { FactoriesPanel } from "./panel.js"

it("opens the inline menu, shows loading and cleans up after an unauthenticated error", async () => {
	const pi = createExtensionApi()
	const ctx = createCommandContext()
	const dispose = vi.spyOn(FactoriesPanel.prototype, "dispose")
	let finish!: (value: string | undefined) => void
	vi.spyOn(credentials, "resolveGatewayCredentials").mockReturnValue({ token: "", source: "none" })
	vi.mocked(ctx.modelRegistry.getApiKeyForProvider).mockImplementation(
		() =>
			new Promise<string | undefined>((resolve) => {
				finish = resolve
			}),
	)
	const screen = new TuiMainScreen(new ProcessTerminal())
	vi.spyOn(screen, "requestRender").mockImplementation(() => {})
	vi.mocked(ctx.ui.custom).mockImplementation(async (factory) => {
		const panel = await factory(screen, testTheme, getKeybindings() as Parameters<typeof factory>[2], vi.fn())
		expect(panel.render(140).join("\n")).toContain("Reading factory runs")
		finish(undefined)
		await vi.waitFor(() => expect(panel.render(140).join("\n")).toContain("kimchi login"))
	})
	try {
		factoriesExtension(pi.api)
		await pi.getRegisteredCommand("factories").handler("", ctx)
		expect(ctx.ui.custom).toHaveBeenCalledWith(expect.any(Function))
		expect(dispose).toHaveBeenCalledOnce()
	} finally {
		vi.restoreAllMocks()
	}
})

it("notifies and does not start a terminal panel or read data in an RPC session", async () => {
	const pi = createExtensionApi()
	const ctx = { ...createCommandContext(), mode: "rpc" as const }
	factoriesExtension(pi.api)
	await pi.getRegisteredCommand("factories").handler("", ctx)
	expect(ctx.ui.notify).toHaveBeenCalledWith("/factories is only available in the interactive terminal.", "info")
	expect(ctx.ui.custom).not.toHaveBeenCalled()
	expect(ctx.modelRegistry.getApiKeyForProvider).not.toHaveBeenCalled()
})
