/**
 * Christmas extension — seasonal toasts and the /christmas mode switch.
 *
 * Chimney messages: successful git commits, pushes, and PR creation during
 * the season get a festive delivery toast.
 *
 * `/christmas [on|off|auto]` — toggle the season (persisted to settings.json;
 *   bare invocation opens a picker in the TUI).
 *
 * Everything here is gated on `isChristmasActive()` (Dec 1–31 by default,
 * forced via settings `christmas: on/off` or the `KIMCHI_XMAS` env var) and
 * is TUI-only: toasts are additionally gated on `ctx.mode === "tui"`, so ACP
 * clients that opted into nothing see no change on the wire
 * (see docs/acp-compat.md).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
	type ChristmasMode,
	isChristmasActive,
	isChristmasMode,
	readChristmasEnvMode,
	writeChristmasMode,
} from "../../config/christmas-config.js"

// ── Chimney delivery messages ───────────────────────────────────────────────

const CHIMNEY_DELIVERIES: { pattern: RegExp; message: (count?: string) => string }[] = [
	{
		// Anchored to a (possibly indented) line start — m: multi-line scripts —
		// or a shell separator, so mid-line quoted mentions
		// ("echo 'ran git commit earlier'") and distinct subcommands
		// (commit-tree) don't fire; (?![\w-]) rejects commit-tree/commit-graph.
		// Known limitation: a separator *inside* a quoted string
		// (`echo "a; git commit done"`) still fires — quote-aware shell parsing is
		// out of scope for a cosmetic toast, and a spurious toast is harmless.
		pattern: /(?:^[ \t]*|[;&|]\s*)git\s+commit(?![\w-])/m,
		message: () => "🎄 Ho ho ho — commit dropped down the chimney!",
	},
	{
		pattern: /(?:^[ \t]*|[;&|]\s*)git\s+push(?![\w-])/m,
		message: () => "🛷 Sleigh dispatched to the North Pole (remote)!",
	},
	{
		pattern: /(?:^[ \t]*|[;&|]\s*)(?:gh\s+pr\s+create|glab\s+mr\s+create)(?![\w-])/m,
		message: () => "🎁 Gift-wrapped and shipped — the PR is on its way!",
	},
]

/** Tool names whose commands are shell lines we inspect for deliveries. */
const CHIMNEY_TOOL_NAMES = new Set(["bash", "bash_control", "powershell"])

export function chimneyMessageForCommand(command: string): string | undefined {
	for (const delivery of CHIMNEY_DELIVERIES) {
		if (delivery.pattern.test(command)) return delivery.message()
	}
	return undefined
}

// ── Extension ────────────────────────────────────────────────────────────────

const MODE_EFFECT: Record<ChristmasMode, string> = {
	on: "on — every day is Christmas",
	off: "off — packed away until you switch it back",
	auto: "auto — on during December 1–31",
}

export default function christmasExtension(pi: ExtensionAPI): void {
	pi.registerCommand("christmas", {
		description: "Toggle Christmas mode (on | off | auto)",
		handler: async (args, ctx) => {
			const normalized = args.trim().toLowerCase()
			let mode: ChristmasMode | undefined = isChristmasMode(normalized) ? normalized : undefined
			if (!mode) {
				if (ctx.hasUI) {
					const choice = await ctx.ui.select("Christmas mode", ["auto", "on", "off"])
					if (!choice || !isChristmasMode(choice)) return
					mode = choice
				} else {
					ctx.ui.notify("Usage: /christmas [on|off|auto]", "warning")
					return
				}
			}

			try {
				writeChristmasMode(mode)
			} catch (error) {
				ctx.ui.notify(
					`Could not save the Christmas mode setting: ${error instanceof Error ? error.message : String(error)}. Check that settings.json is valid JSON.`,
					"warning",
				)
				return
			}
			let message = `🎄 Christmas mode: ${MODE_EFFECT[mode]}. Toasts, spinner, status bar, and todos apply immediately; header art refreshes on the next relaunch.`
			if (readChristmasEnvMode() !== undefined) {
				message += " (Note: the KIMCHI_XMAS env var is set and overrides this setting.)"
			}
			ctx.ui.notify(message, "info")
		},
	})

	pi.on("tool_result", async (event, ctx) => {
		if (!isChristmasActive()) return
		if (event.isError) return
		if (!CHIMNEY_TOOL_NAMES.has(event.toolName)) return
		const command = typeof event.input.command === "string" ? event.input.command : undefined
		if (!command) return
		const message = chimneyMessageForCommand(command)
		if (!message) return
		// Seasonal toasts are a TUI-only decoration: in ACP mode `hasUI` is
		// true (a uiContext is always bound), but a plain client that opted
		// into nothing must not start receiving `_kimchi.dev/pi_notify`
		// emissions just because the calendar turned (see docs/acp-compat.md).
		if (ctx.mode !== "tui") return
		ctx.ui.notify(message, "info")
	})
}
