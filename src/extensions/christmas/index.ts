/**
 * Christmas extension — seasonal toasts.
 *
 * Chimney messages: successful git commits, pushes, and PR creation during
 * the season get a festive delivery toast.
 *
 * Everything here is gated on `isChristmasActive()` (Dec 1–26 by default,
 * forced via settings `christmas: on/off` or the `KIMCHI_XMAS` env var) and
 * is TUI-only: toasts are additionally gated on `ctx.mode === "tui"`, so ACP
 * clients that opted into nothing see no change on the wire
 * (see docs/acp-compat.md).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isChristmasActive } from "../../config/christmas-config.js"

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

export default function christmasExtension(pi: ExtensionAPI): void {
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
