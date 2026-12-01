import { getSettingsListTheme, type Theme } from "@earendil-works/pi-coding-agent"
import { type Component, type SettingItem, SettingsList, truncateToWidth } from "@earendil-works/pi-tui"
import { REQUEST_CHOICES, type RequestSettings, type updateSettings } from "./settings.js"

const ON = "On"
const OFF = "Off"
/** Before the one question about messages between sessions was answered. */
const NOT_ASKED = "Not asked yet"
/** A few steps around the default of 8: fewer for sessions that should check in often, more for long hand-offs. */
const LIMIT_PRESETS = [4, 8, 16, 32]
/** The limit saved as "off". */
const NO_LIMIT = "No limit"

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
	/** Undefined until the user is asked or chooses. */
	enabled: boolean | undefined
	limit: number | "off"
	settings: RequestSettings
}

/** The `/session-messages` menu rows, showing the saved values. */
export function menuItems({ enabled, limit, settings }: MenuValues): SettingItem[] {
	return [
		{
			id: "enabled",
			label: "Messages between sessions",
			description: "Whether Kimchi sessions on this machine can message each other.",
			currentValue: enabled === undefined ? NOT_ASKED : enabled ? ON : OFF,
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
			description:
				"How many messages sessions send each other before someone writes. With No limit, agents can keep messaging each other until you write in a session or press Esc.",
			currentValue: limit === "off" ? NO_LIMIT : String(limit),
			values: [
				...[...new Set([...LIMIT_PRESETS, ...(limit === "off" ? [] : [limit])])].sort((a, b) => a - b).map(String),
				NO_LIMIT,
			],
		},
	]
}

/** What a changed row saves in the settings file. */
export function savedChange(id: string, value: string): Parameters<typeof updateSettings>[1] {
	if (id === "enabled") return { enabled: value === ON }
	if (id === "limit") return { limit: value === NO_LIMIT ? "off" : Number(value) }
	const choices: Record<string, string> = REQUEST_CHOICES[id as keyof typeof REQUEST_CHOICES]
	return { [id]: Object.keys(choices).find((key) => choices[key] === value) }
}

/**
 * The menu, headed like Kimchi's other settings panels. Each change is passed on as soon as it is made, so it saves
 * at once; Esc closes it.
 */
export function settingsMenu(
	values: MenuValues,
	save: (change: Parameters<typeof updateSettings>[1]) => void,
	done: () => void,
	theme: Theme,
): Component {
	const items = menuItems(values)
	const list = new SettingsList(
		items,
		items.length,
		getSettingsListTheme(),
		(id, value) => save(savedChange(id, value)),
		done,
		{ enableSearch: false },
	)
	return {
		render: (width) => {
			const rule = theme.fg("accent", "─".repeat(Math.max(1, width)))
			return [rule, ` ${theme.bold(theme.fg("text", "Session messages"))}`, "", ...list.render(width), rule].map(
				(line) => truncateToWidth(line, width),
			)
		},
		handleInput: (data) => list.handleInput(data),
		invalidate: () => list.invalidate(),
	}
}
