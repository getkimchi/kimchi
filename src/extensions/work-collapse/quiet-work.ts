import { isResourceEnabled, onResourceOverrideChange } from "../../resources/store.js"
import { COLLAPSE_WORK_MODE_TTL_MS, getCollapseWorkMode } from "./mode.js"
import { QUIET_WORK_RESOURCE_ID } from "./quiet-work-resource.js"

// Render code asks on every frame; the resource read stats a file, so keep one
// answer per TTL window like the collapse mode does.
let cache: { enabled: boolean; timestamp: number } | undefined
let overrideForTest: boolean | undefined

onResourceOverrideChange((id) => {
	if (id === QUIET_WORK_RESOURCE_ID) cache = undefined
})

/** The resource alone, ignoring the collapse mode. */
export function isQuietWorkEnabled(): boolean {
	const now = Date.now()
	if (cache && now - cache.timestamp < COLLAPSE_WORK_MODE_TTL_MS) return cache.enabled
	const enabled = isResourceEnabled(QUIET_WORK_RESOURCE_ID)
	cache = { enabled, timestamp: now }
	return enabled
}

/** The one question every quiet-work part asks. Delete this to remove the feature. */
export function isQuietWorkActive(): boolean {
	if (overrideForTest !== undefined) return overrideForTest
	return getCollapseWorkMode() !== "off" && isQuietWorkEnabled()
}

export function invalidateQuietWorkCache(): void {
	cache = undefined
}

/** Lets tests of other modules pin the whole answer, without settings files. */
export function setQuietWorkOverrideForTest(value: boolean | undefined): void {
	overrideForTest = value
}
