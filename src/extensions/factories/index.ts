import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { factoryClient } from "./client.js"
import { FactoriesPanel } from "./panel.js"

export const FACTORIES_RESOURCE_ID = "extensions.factories"

export default function factoriesExtension(pi: ExtensionAPI) {
	pi.registerCommand("factories", {
		description: "Inspect factory runs and answer a waiting run",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") {
				notifyUser(ctx, "/factories is only available in the interactive terminal.", "info")
				return
			}
			let panel: FactoriesPanel | undefined
			try {
				await ctx.ui.custom<void>((tui, theme, _keys, done) => {
					panel = new FactoriesPanel(tui, theme, factoryClient(ctx), done)
					void panel.refresh()
					return panel
				})
			} finally {
				panel?.dispose()
			}
		},
	})
}
