/**
 * Translation of the collapse work setting-changed fact into an OTLP record.
 * Tells whether people turn work folding on, and which mode they keep.
 */

import type { WorkCollapseSettingChangedPayload } from "../../work-collapse/events.js"
import { isCollapseWorkMode } from "../../work-collapse-settings.js"
import type { TelemetryContext } from "../session-context.js"

export const COLLAPSE_WORK_SETTING_CHANGED_EVENT = "collapse_work.setting_changed"

const SCOPES = new Set(["global", "project"])
const SOURCES = new Set(["settings-ui"])

function isPayload(raw: unknown): raw is WorkCollapseSettingChangedPayload {
	if (typeof raw !== "object" || raw === null) return false
	const p = raw as Record<string, unknown>
	return (
		isCollapseWorkMode(p.oldMode) &&
		isCollapseWorkMode(p.newMode) &&
		SCOPES.has(p.scope as string) &&
		SOURCES.has(p.source as string)
	)
}

// "source" is a common attribute every record already carries (the harness
// surface), so the origin of the change gets its own name.
export function handleCollapseWorkSettingChanged(tm: TelemetryContext, raw: unknown): void {
	if (!isPayload(raw)) return
	tm.emit(
		COLLAPSE_WORK_SETTING_CHANGED_EVENT,
		{ old_mode: raw.oldMode, new_mode: raw.newMode, scope: raw.scope, change_source: raw.source },
		undefined,
	)
}
