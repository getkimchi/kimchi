import { FERMENT_V2_RESOURCE_ID } from "../extensions/ferment-v2/constants.js"
import type { ResourceId, ResourceSettings } from "./types.js"

// Ferment V2 moved to extensions.ferment. Org policies may still name the old id.
export const RETIRED_FERMENT_V2_RESOURCE_ID: ResourceId = "extensions.ferment-v2"

// Maps each retired id to its replacement. Users typing the old id get a rename hint.
const RETIRED_RESOURCE_REPLACEMENTS: ReadonlyMap<string, ResourceId> = new Map([
	[RETIRED_FERMENT_V2_RESOURCE_ID, FERMENT_V2_RESOURCE_ID],
])

export function getRetiredResourceReplacement(id: string): ResourceId | undefined {
	return RETIRED_RESOURCE_REPLACEMENTS.get(id)
}

export function retiredResourceMessage(id: string, replacement: ResourceId, retry: string): string {
	return `${id} was renamed to ${replacement}. ${retry}`
}

/**
 * One note per retired id that settings.json still overrides. Such an override
 * has no effect, so the lists say so instead of letting it look applied.
 * `reset` is a CLI command only, so the note names it in both surfaces.
 */
export function staleRetiredOverrideNotes(overrides: ResourceSettings["resources"]): string[] {
	return [...RETIRED_RESOURCE_REPLACEMENTS]
		.filter(([id]) => overrides[id as ResourceId] !== undefined)
		.map(
			([id, replacement]) =>
				`Note: your settings still have ${id}, which was renamed to ${replacement}. The old setting has no effect. Remove it with: kimchi resources reset ${id}`,
		)
}
