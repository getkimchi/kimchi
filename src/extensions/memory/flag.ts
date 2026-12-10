import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

/**
 * The `memory` flag must be registered whenever a memory runtime loads —
 * including the deliberately inert conflict/disabled state — because pi
 * rejects flags it does not know. Dual-declared with CLI_OPTIONS in
 * cli-args.ts (the kimchi-side parser + help text), same as --yolo/--plan.
 */
export function registerMemoryFlag(pi: ExtensionAPI): void {
	pi.registerFlag("memory", {
		description: "Enable persistent personal memory (capture + recall across sessions; facts stored locally).",
		type: "boolean",
		default: false,
	})
}
