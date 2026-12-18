import { dirname } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { buildFixPrompt } from "./findings.js"
import { cleanName } from "./names.js"
import { createUsagePanelComponent } from "./panel.js"
import { fetchPriceList, gatewayBase } from "./prices.js"
import { renderUsageDetails, renderUsageSummary } from "./render.js"
import { collectSubagentUsage } from "./subagents.js"
import { buildUsageView } from "./view-model.js"

/** An error's message, cleaned for display; a fixed text when there is none. */
export function errorText(err: unknown): string {
	const text = err instanceof Error ? err.message : typeof err === "string" ? err : ""
	return cleanName(text) || "unknown error"
}

// A notice is shown with one column of padding on each side.
const NOTICE_PADDING_COLUMNS = 2

export const USAGE_COMMAND_DESCRIPTION =
	"Show what fills the context window and the session's tokens by category (/usage all for details)"

export default function usageCommandExtension(pi: ExtensionAPI): void {
	pi.registerCommand("usage", {
		description: USAGE_COMMAND_DESCRIPTION,
		getArgumentCompletions: (prefix) => {
			const argument = prefix.trimStart().toLowerCase()
			return [
				{ value: "all", label: "all", description: "/usage all" },
				{ value: "fix", label: "fix", description: "/usage fix" },
			].filter((completion) => completion.value.startsWith(argument))
		},
		handler: async (args, ctx) => {
			try {
				if (!ctx.hasUI) return
				const mode = args.trim().toLowerCase()
				if (mode !== "" && mode !== "all" && mode !== "fix") {
					ctx.ui.notify("Usage: /usage, /usage all or /usage fix", "warning")
					return
				}
				const sessionEntries = ctx.sessionManager.getEntries()
				const branchEntries = ctx.sessionManager.getBranch()
				const contextUsage = ctx.getContextUsage()
				const model = ctx.model?.id
				const modelContextWindow = ctx.model?.contextWindow
				const sessionFile = ctx.sessionManager.getSessionFile()
				let availableModels: ReturnType<typeof ctx.modelRegistry.getAvailable> = []
				try {
					availableModels = ctx.modelRegistry.getAvailable()
				} catch {
					// An unavailable model registry does not prevent the token breakdown.
				}
				const base = gatewayBase([ctx.model, ...availableModels])
				const prices = await fetchPriceList(base)
				const subagents = await collectSubagentUsage(
					sessionEntries,
					{ baseDir: sessionFile ? dirname(sessionFile) : undefined },
					prices,
				)
				const view = buildUsageView({
					sessionEntries,
					branchEntries,
					contextUsage,
					model,
					modelContextWindow,
					prices,
					priceListRequested: base !== undefined,
					subagents,
				})
				const fixable = view.findings.filter((finding) => finding.fixable).length
				const startFixTurn = (): void => {
					const prompt = buildFixPrompt(view.findings)
					if (prompt === undefined) {
						ctx.ui.notify("Nothing in /usage for the agent to fix.", "info")
						return
					}
					if (ctx.isIdle()) {
						pi.sendUserMessage(prompt)
						return
					}
					ctx.ui.notify("The agent is busy. The fix turn starts when it is done.", "info")
					void (async () => {
						try {
							await ctx.waitForIdle()
							pi.sendUserMessage(prompt)
						} catch (err) {
							try {
								ctx.ui.notify(`Could not start the fix turn: ${errorText(err)}`, "error")
							} catch {
								// The deferred turn must not reject when the UI cannot report the failure.
							}
						}
					})()
				}
				if (mode === "fix") {
					startFixTurn()
					return
				}
				if (mode === "all") {
					const columns = process.stdout.columns
					const width = typeof columns === "number" && columns > 0 ? columns : 100
					ctx.ui.notify(
						renderUsageDetails(view, ctx.ui.theme, Math.max(1, width - NOTICE_PADDING_COLUMNS)).join("\n"),
						"info",
					)
					return
				}
				if (ctx.mode === "tui") {
					const result = await ctx.ui.custom<"fix" | undefined>((_tui, theme, _kb, done) =>
						createUsagePanelComponent(theme, (width) => renderUsageSummary(view, theme, width, { grid: true }), done, {
							fixable,
							total: view.findings.length,
						}),
					)
					if (result === "fix") startFixTurn()
					return
				}
				ctx.ui.notify(renderUsageSummary(view, ctx.ui.theme, 100, { grid: false }).join("\n"), "info")
			} catch (err) {
				try {
					ctx.ui.notify(`Could not show the usage breakdown: ${errorText(err)}`, "error")
				} catch {
					// The command must resolve even when the UI cannot report the failure.
				}
			}
		},
	})
}
