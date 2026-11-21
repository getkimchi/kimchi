import type { KeybindingHints } from "@earendil-works/pi-coding-agent"

/**
 * Pi ≥1.6 passes keybinding hint helpers in every render context/options
 * object (ToolRenderContext, MessageRenderOptions, EntryRenderOptions).
 * Deterministic stand-ins: `keyText` echoes the id, `keyHint` mirrors the
 * "<keys> to <description>" shape.
 */
export const keybindingHints: KeybindingHints = {
	keyText: (keybinding) => keybinding,
	keyHint: (keybinding, description) => `${keybinding} to ${description}`,
}

/** EntryRenderOptions for a test render. */
export function entryRenderOptions(expanded: boolean) {
	return { ...keybindingHints, expanded }
}

/** MessageRenderOptions for a test render. */
export function messageRenderOptions(expanded: boolean, outputPad = 0) {
	return { ...keybindingHints, expanded, outputPad }
}
