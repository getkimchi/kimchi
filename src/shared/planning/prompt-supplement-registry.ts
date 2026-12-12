/** Ordered registry for adhoc Plan system-prompt supplements. */

import type { SystemPromptBlock } from "../../extensions/prompt-construction/system-prompt-blocks.js"
import type { PlanningMode } from "./entry-trigger-registry.js"

export type { PlanningMode }
export type PromptBlock = SystemPromptBlock
export interface PromptBlockRenderContext {
	readonly mode: PlanningMode
}

interface RegisteredBlock {
	readonly block: PromptBlock
}
const registry = new Map<string, RegisteredBlock>()

export function register(key: string, block: PromptBlock, options?: { modes?: readonly PlanningMode[] }): void {
	for (const mode of options?.modes ?? (["adhoc"] as const)) {
		if (mode !== "adhoc") throw new Error(`prompt-supplement-registry: invalid mode '${mode}' for key '${key}'`)
	}
	registry.set(key, { block })
}

export function compose(mode: PlanningMode): readonly PromptBlock[] {
	if (mode !== "adhoc") throw new Error(`prompt-supplement-registry: invalid mode '${mode}'`)
	return [...registry.values()].map((entry) => entry.block)
}

/** Test-only reset. */
export function clear(): void {
	registry.clear()
}
export function size(): number {
	return registry.size
}
export function has(key: string): boolean {
	return registry.has(key)
}
