import { InteractiveMode, SettingsSelectorComponent } from "@earendil-works/pi-coding-agent"
import type { SettingItem, SettingsList } from "@earendil-works/pi-tui"
import { existingWorkspaces } from "../commands/start-remote-workspace.js"
import {
	readWorkspacePreferences,
	updateWorkspacePreferences,
	type WorkspaceStartLocation,
} from "./remote-workspace-prototype-preferences.js"

/** Row ids live in a namespace so they can never collide with an upstream setting. */
export const START_LOCATION_SETTING_ID = "kimchi-remote-start-location"
export const DEFAULT_WORKSPACE_SETTING_ID = "kimchi-remote-default-workspace"

export const START_LOCATION_LABELS: Record<WorkspaceStartLocation, string> = {
	local: "Local",
	remote: "Remote",
	ask: "Ask",
}
const ASK_EACH_TIME = "Ask each time"

function startLocationFromLabel(label: string): WorkspaceStartLocation | undefined {
	return (Object.keys(START_LOCATION_LABELS) as WorkspaceStartLocation[]).find(
		(key) => START_LOCATION_LABELS[key] === label,
	)
}

/**
 * The /settings rows. "Default environment for new sessions" is always there. "Default remote workspace" only appears
 * when there is a real choice (two or more workspaces): with one, it is simply the default.
 */
export function buildRemoteSettingItems(): SettingItem[] {
	const preferences = readWorkspacePreferences()
	const workspaces = existingWorkspaces()
	const items: SettingItem[] = [
		{
			id: START_LOCATION_SETTING_ID,
			label: "Default environment for new sessions",
			description:
				"Local or Remote. This is only the starting point: in a session, ctrl+e switches it until you send the first message. Ask explains the choice at startup.",
			currentValue: START_LOCATION_LABELS[preferences.startLocation],
			values: Object.values(START_LOCATION_LABELS),
		},
	]
	if (workspaces.length > 1) {
		items.push({
			id: DEFAULT_WORKSPACE_SETTING_ID,
			label: "Default remote workspace",
			description: "The workspace Remote sessions start in. Ask each time lets you choose when you start.",
			currentValue: preferences.defaultWorkspace?.workspaceName ?? ASK_EACH_TIME,
			values: [...workspaces.map((workspace) => workspace.workspaceName), ASK_EACH_TIME],
		})
	}
	return items
}

/** Persist a change to one of the two rows. Returns false for any other id so the caller can forward it. */
export function applyRemoteSettingChange(id: string, value: string): boolean {
	if (id === START_LOCATION_SETTING_ID) {
		const startLocation = startLocationFromLabel(value)
		if (startLocation) updateWorkspacePreferences({ startLocation })
		return true
	}
	if (id === DEFAULT_WORKSPACE_SETTING_ID) {
		const workspace = existingWorkspaces().find((item) => item.workspaceName === value)
		updateWorkspacePreferences({
			defaultWorkspace: workspace
				? { workspaceName: workspace.workspaceName, templateName: workspace.templateName, pinned: true }
				: undefined,
		})
		return true
	}
	return false
}

/** Upstream keeps these private; the shape is pinned by the test that drives a real SettingsList. */
interface SettingsListInternals {
	items: SettingItem[]
	filteredItems: SettingItem[]
	onChange: (id: string, value: string) => void
}

/** Put the rows at the top of an already-built settings list and route their changes to the preferences. */
export function addRemoteSettings(list: SettingsList): void {
	const internals = list as unknown as SettingsListInternals
	const original = internals.onChange
	// Search filtering replaces filteredItems with a subset of items; keep both in step.
	const items = [...buildRemoteSettingItems(), ...internals.items]
	internals.items = items
	internals.filteredItems = items
	internals.onChange = (id, value) => {
		if (!applyRemoteSettingChange(id, value)) original(id, value)
	}
}

interface SelectorCreation {
	component: unknown
	focus?: unknown
	dispose?: () => void
}

/**
 * /settings is upstream's own selector, built inside InteractiveMode.showSelector with no extension
 * hook for extra rows. Wrap showSelector so that whenever the selector it builds is the settings one,
 * the Remote rows are added. Anything else passes through untouched, and a missing list leaves the
 * stock /settings exactly as it was. Same prototype-mutation approach as interactive-error-surface.ts.
 */
export function applyRemoteSettingsPatch(): void {
	// biome-ignore lint/suspicious/noExplicitAny: private upstream prototype mutation
	const proto = InteractiveMode.prototype as any
	if (proto.__kimchiRemoteSettingsPatched || typeof proto.showSelector !== "function") return
	proto.__kimchiRemoteSettingsPatched = true

	const originalShowSelector = proto.showSelector
	proto.showSelector = function patchedShowSelector(create: (done: () => void) => SelectorCreation): void {
		originalShowSelector.call(this, (done: () => void) => {
			const created = create(done)
			if (created.component instanceof SettingsSelectorComponent) {
				try {
					addRemoteSettings(created.component.getSettingsList())
				} catch {
					// Never break /settings over a prototype setting row.
				}
			}
			return created
		})
	}
}
