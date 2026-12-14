import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

/** The todo-usage guidance used to live in a system-prompt block. It now
 *  rides on the todo tool descriptions instead: the block was ~1.6k chars of
 *  every session's prompt, and the same rules in the tools that implement
 *  them reach the model in the place it acts. Live todo state is injected
 *  per-turn via the transient `context` event (`context-state.ts`), and the
 *  ferment-specific supplement lives in its own dynamic block
 *  (`ferment-prompt-block.ts`). */
export function registerTodoPromptBlock(pi: ExtensionAPI): void {
	// Intentionally empty: the guidance moved into the todo tool descriptions.
	// The function stays so the extension's registration order (and the
	// ferment block that follows it) does not change.
	void pi
}
