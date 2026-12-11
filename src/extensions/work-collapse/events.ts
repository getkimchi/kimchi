/**
 * Collapse work facts published on pi.events. Telemetry subscribes to them, so
 * the settings code never depends on telemetry (same pattern as side chat).
 */

import type { CollapseWorkMode, CollapseWorkWriteScope } from "../work-collapse-settings.js"

export const WORK_COLLAPSE_EVENTS = {
	SETTING_CHANGED: "work-collapse:setting_changed",
} as const

/** An accepted change of the "Collapse work" setting. Modes and scope only. */
export interface WorkCollapseSettingChangedPayload {
	oldMode: CollapseWorkMode
	newMode: CollapseWorkMode
	scope: CollapseWorkWriteScope
	source: "settings-ui"
}
