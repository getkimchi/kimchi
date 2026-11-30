import { getSettingsListTheme } from "@earendil-works/pi-coding-agent"
import { type SettingItem, SettingsList } from "@earendil-works/pi-tui"
import { REQUEST_CHOICES, type RequestSettings, type updateSettings } from "./settings.js"

const ON = "On"
const OFF = "Off"
/** A few steps around the default of 8: fewer for sessions that should check in often, more for long hand-offs. */
const LIMIT_PRESETS = [4, 8, 16, 32]

/** The rows that choose between named choices, keyed by their field in the settings file. */
const CHOICE_ROWS = {
	questions: {
		label: "Questions from requests",
		description: "Who answers this session's questions while it works on another session's request.",
	},
	approvals: {
		label: "Tool approvals",
		description: "Who approves this session's tools while it works on another session's request.",
	},
	wait: {
		label: "Wait before asking here",
		description: "How long a question or approval sent to the session that asked waits for an answer.",
	},
}

/** The settings the menu shows, as saved for every session of the profile. */
export interface MenuValues {
	enabled: boolean
	limit: number
	settings: RequestSettings
}

/** The `/session-messages` menu rows, showing the saved values. */
export function menuItems({ enabled, limit, settings }: MenuValues): SettingItem[] {
	return [
		{
			id: "enabled",
			label: "Messages between sessions",
			description: "Whether Kimchi sessions on this machine can message each other.",
			currentValue: enabled ? ON : OFF,
			values: [ON, OFF],
		},
		...(["questions", "approvals", "wait"] as const).map((id) => ({
			id,
			label: CHOICE_ROWS[id].label,
			description: CHOICE_ROWS[id].description,
			currentValue: (REQUEST_CHOICES[id] as Record<string, string>)[settings[id]],
			values: Object.values(REQUEST_CHOICES[id]),
		})),
		{
			id: "limit",
			label: "Messages in a row",
			description: "How many messages sessions send each other before someone writes.",
			currentValue: String(limit),
			values: [...new Set([...LIMIT_PRESETS, limit])].sort((a, b) => a - b).map(String),
		},
	]
}

/** What a changed row saves in the settings file. */
export function savedChange(id: string, value: string): Parameters<typeof updateSettings>[1] {
	if (id === "enabled") return { enabled: value === ON }
	if (id === "limit") return { limit: Number(value) }
	const choices: Record<string, string> = REQUEST_CHOICES[id as keyof typeof REQUEST_CHOICES]
	return { [id]: Object.keys(choices).find((key) => choices[key] === value) }
}

/** The menu: each change is passed on as soon as it is made, so it saves at once. */
export function settingsMenu(
	values: MenuValues,
	save: (change: Parameters<typeof updateSettings>[1]) => void,
	done: () => void,
): SettingsList {
	const items = menuItems(values)
	return new SettingsList(
		items,
		items.length,
		getSettingsListTheme(),
		(id, value) => save(savedChange(id, value)),
		done,
		{ enableSearch: false },
	)
}
