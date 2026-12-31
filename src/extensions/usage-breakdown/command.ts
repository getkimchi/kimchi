import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { buildFixPrompt } from "./findings.js"
import { loadUsageView } from "./load.js"
import { cleanName } from "./names.js"
import { createUsagePanelComponent } from "./panel.js"
import { renderUsageDetails, renderUsageSummary } from "./render.js"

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
	pi.registerTool({
		name: "get_usage_report",
		label: "Usage report",
		description:
			"The token and cost report of this session, as shown by /usage: what fills the context window by category, tokens and estimated cost over the session, subagents, and what is worth fixing. Call it when the user asks about /usage, context size, token use or the cost of this session.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal, _onUpdate, ctx: ExtensionContext) {
			let text: string
			try {
				const view = await loadUsageView(ctx, signal)
				text = stripTerminalSequences(renderUsageDetails(view, ctx.ui.theme, 100, { hints: false }).join("\n"))
			} catch (err) {
				text = `Could not build the usage report: ${errorText(err)}`
			}
			if (signal?.aborted) text = "The usage report was cancelled."
			return { content: [{ type: "text" as const, text }], details: null }
		},
	})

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
				const view = await loadUsageView(ctx)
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
