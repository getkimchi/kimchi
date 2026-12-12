/** Generic registry for adhoc Plan entry triggers. */

export type PlanningMode = "adhoc"
export type ActiveMode = PlanningMode | "idle"

export type EntryTriggerEvent =
	| { readonly kind: "cli-flag"; readonly name: string; readonly present: boolean; readonly value?: string }
	| { readonly kind: "key-press"; readonly key: string }
	| { readonly kind: "tool-call"; readonly toolName: string; readonly mode: ActiveMode }

/** @deprecated Use EntryTriggerEvent. */
export type EntryEvent = EntryTriggerEvent

export type ModeState =
	| { readonly kind: "enter-mode"; readonly mode: PlanningMode; readonly reason: string }
	| { readonly kind: "switch-mode"; readonly mode: PlanningMode; readonly reason: string }
	| { readonly kind: "noop" }
	| { readonly kind: "reject"; readonly reason: string }

export type EntryTrigger = (event: EntryTriggerEvent) => ModeState
const triggers = new Map<string, EntryTrigger>()

export function register(key: string, trigger: EntryTrigger): void {
	if (!key || typeof key !== "string") throw new Error("entry-trigger-registry: key must be a non-empty string")
	if (typeof trigger !== "function") throw new Error(`entry-trigger-registry: trigger for '${key}' must be a function`)
	triggers.set(key, trigger)
}

/** Return the first non-noop state in registration order. */
export function dispatch(event: EntryTriggerEvent): ModeState {
	for (const trigger of triggers.values()) {
		const state = trigger(event)
		if (state.kind !== "noop") return state
	}
	return { kind: "noop" }
}

/** Test-only reset. */
export function clear(): void {
	triggers.clear()
}

export function size(): number {
	return triggers.size
}

export function has(key: string): boolean {
	return triggers.has(key)
}
