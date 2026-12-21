/**
 * Christmas extension — the seasonal command suite.
 *
 * `/workshop` — the elves pick one deterministic under-loved file per day and
 *   propose (or, with `apply`, deliver) one small gift improvement.
 * `/shake`   — the kimchi snow globe: shake it, watch the snow settle.
 * Chimney messages — successful git commits, pushes, and PR creation during
 *   the season get a festive delivery toast.
 *
 * Everything here is gated on `isChristmasActive()` (Dec 1–26 by default,
 * forced via settings `christmas: on/off` or the `KIMCHI_XMAS` env var) and
 * is TUI-only: toasts and the snow globe are additionally gated on
 * `ctx.mode === "tui"`, so ACP clients that opted into nothing see no
 * change on the wire (see docs/acp-compat.md).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { isChristmasActive } from "../../config/christmas-config.js"
import { SNOW_GLOBE_WIDGET_KEY, SnowGlobeComponent } from "./snow-globe.js"

/** Extensions considered source- or doc-like enough for an elves' gift. */
const WORKSHOP_EXTENSIONS = new Set([
	"ts",
	"tsx",
	"js",
	"jsx",
	"mjs",
	"cjs",
	"py",
	"go",
	"rs",
	"java",
	"rb",
	"md",
	"json",
	"yaml",
	"yml",
	"toml",
	"sh",
	"sql",
])

const WORKSHOP_SKIP_PREFIXES = ["dist/", "node_modules/", ".min."]

/** Deterministic daily pick seed: same file all day for a given repo. */
function workshopSeed(cwd: string, now: Date): string {
	const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
	return `${day}:${cwd}`
}

function pickWorkshopFile(files: string[], seed: string): string {
	let h = 0
	for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) | 0
	return files[Math.abs(h) % files.length]
}

function isWorkshopCandidate(file: string): boolean {
	if (WORKSHOP_SKIP_PREFIXES.some((prefix) => file.includes(prefix))) return false
	const dot = file.lastIndexOf(".")
	if (dot === -1) return false
	return WORKSHOP_EXTENSIONS.has(file.slice(dot + 1).toLowerCase())
}

async function listTrackedFiles(pi: ExtensionAPI, cwd: string): Promise<string[]> {
	const result = await pi.exec("git", ["ls-files"], { cwd })
	if (result.code !== 0) return []
	return result.stdout
		.split("\n")
		.map((line: string) => line.trim())
		.filter((line: string) => line.length > 0)
}

function workshopPrompt(file: string, apply: boolean): string {
	const ask = apply
		? `Deliver the gift: implement that one improvement now.`
		: `Propose that one improvement — do not edit anything yet; wait for my go-ahead.`
	return [
		`🧝 Elves' workshop report:`,
		``,
		`The elves picked \`${file}\` as today's lucky file. Their note: it looks a little under-loved.`,
		``,
		`Read ${file} and ${ask}`,
		`Pick exactly ONE small, concrete gift improvement — a missing test, a doc gap, a simplification, or a small robustness fix. Keep it under ~50 lines of change and in keeping with the file's existing style.`,
		apply ? `` : `If the file is already well-gifted, say so in one line and suggest the next-best file instead.`,
	].join("\n")
}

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
	pi.registerCommand("workshop", {
		description: "The elves pick today's lucky file and propose one small gift improvement",
		handler: async (args, ctx) => {
			if (!isChristmasActive()) {
				ctx.ui.notify("🧝 The workshop is closed until next Christmas. (KIMCHI_XMAS=on forces it open.)", "info")
				return
			}

			const files = (await listTrackedFiles(pi, ctx.cwd)).filter(isWorkshopCandidate)
			if (files.length === 0) {
				ctx.ui.notify("🧝 The elves found no gift-worthy tracked files in this repo.", "warning")
				return
			}

			const file = pickWorkshopFile(files, workshopSeed(ctx.cwd, new Date()))
			const apply = args.trim().toLowerCase() === "apply"
			ctx.ui.notify(`🧝 The elves picked ${file} — today's lucky file!`, "info")
			pi.sendUserMessage(workshopPrompt(file, apply))
		},
	})

	pi.registerCommand("shake", {
		description: "Shake the kimchi snow globe 🏔️",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return
			if (!isChristmasActive()) {
				ctx.ui.notify("The snow globe is packed away until next Christmas. (KIMCHI_XMAS=on forces it out.)", "info")
				return
			}
			// The globe is a TUI component; ACP clients that opted into nothing
			// see no change (their setWidget drops component factories).
			if (ctx.mode !== "tui") {
				ctx.ui.notify("The snow globe only shakes in the terminal UI. 🏔️", "info")
				return
			}

			// Clear any live globe first: the framework disposes the previous
			// component before re-setting a key, but an explicit clear keeps the
			// replacement order obvious and safe if that ever changes.
			ctx.ui.setWidget(SNOW_GLOBE_WIDGET_KEY, undefined, { placement: "belowEditor" })
			ctx.ui.setWidget(
				SNOW_GLOBE_WIDGET_KEY,
				(tui, _theme) => {
					const globe = new SnowGlobeComponent(() => {
						ctx.ui.setWidget(SNOW_GLOBE_WIDGET_KEY, undefined, { placement: "belowEditor" })
					})
					globe.start(() => tui.requestRender(true))
					return globe
				},
				{ placement: "belowEditor" },
			)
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
