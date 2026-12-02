import { resourceNotLoadedMessage } from "../../resources/not-loaded-message.js"
import { isResourceEnabled } from "../../resources/store.js"
import { FERMENT_V2_RESOURCE_ID } from "./constants.js"

let fermentV2Loaded = false

export function markFermentV2Loaded(): void {
	fermentV2Loaded = true
}

// cli.ts loads V2 only at startup, so a later enable cannot register the command.
export function isFermentV2LoadedAndEnabled(): boolean {
	return fermentV2Loaded && isResourceEnabled(FERMENT_V2_RESOURCE_ID)
}

export function resetFermentV2LoadedForTests(): void {
	fermentV2Loaded = false
}

/** Why `/ferment` does nothing yet, and the fix. Says "restart" when the setting is on but V2 did not load. */
export function fermentNotLoadedMessage(subject: string): string {
	return resourceNotLoadedMessage(subject, FERMENT_V2_RESOURCE_ID, "Ferment")
}
