import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import fermentExtension from "./index.js"
import { isFermentLegacyEnabled } from "./resource.js"
import { clearActiveFermentId } from "./state.js"

/**
 * Loaded instead of V1 when legacy Ferment is off at startup. It registers
 * nothing. Only V1 sets the active-ferment id, and V1 is not running, so a
 * value here is stale or inherited, and permissions would elevate to yolo on it.
 */
export function fermentLegacyOffExtension(_pi: ExtensionAPI): void {
	clearActiveFermentId()
}

/** V1 loads only when legacy is on at startup, the same gate as the legacy CLI flags. */
export function selectFermentLegacyExtension(): (pi: ExtensionAPI) => void {
	return isFermentLegacyEnabled() ? fermentExtension : fermentLegacyOffExtension
}
