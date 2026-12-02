import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { CallMcpGateway } from "../mcp/index.js"
import { factoryClient } from "./client.js"
import { FactoriesPanel, overlayPercent } from "./panel.js"

export default function factoriesExtension(pi: ExtensionAPI, callGateway?: CallMcpGateway) {
	pi.registerCommand("factories", {
		description: "Inspect factory runs and answer a waiting run",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui") return
			if (!callGateway) return ctx.ui.notify("Enable MCP apps in /resources and restart Kimchi.", "info")
			let panel: FactoriesPanel | undefined
			try {
				await ctx.ui.custom<void>(
					(tui, theme, _keys, done) => {
						panel = new FactoriesPanel(tui, theme, factoryClient(callGateway, ctx), done)
						void panel.refresh()
						return panel
					},
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: `${overlayPercent}%`,
							minWidth: 80,
							maxHeight: `${overlayPercent}%`,
						},
					},
				)
			} finally {
				panel?.dispose()
			}
		},
	})
}
