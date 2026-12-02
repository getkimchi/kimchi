import { FERMENT_V2_RESOURCE_ID } from "../extensions/ferment-v2/constants.js"
import type { ResourceId } from "./types.js"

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
