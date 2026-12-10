import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	Container,
	isKeyRelease,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui"
import { PERMISSION_MODES_WITH_META } from "./constants.js"
import type { PermissionMode } from "./types.js"

export interface PermissionModePickerOptions {
	currentMode: PermissionMode
	defaultMode: PermissionMode
	allowedModes: ReadonlySet<PermissionMode>
	onSelect: (mode: PermissionMode) => void
	onSaveDefault: (mode: PermissionMode) => void
	onCancel: () => void
}

export function createPermissionModePicker(tui: TUI, theme: Theme, options: PermissionModePickerOptions): Component {
	const modes = PERMISSION_MODES_WITH_META.filter(({ mode }) => options.allowedModes.has(mode))
	const items: SelectItem[] = modes.map(({ mode, tuiLabel, description }) => {
		const annotations = [
			mode === options.currentMode ? "current" : undefined,
			mode === options.defaultMode ? "default" : undefined,
		].filter(Boolean)
		return {
			value: mode,
			label: `${tuiLabel} — ${description}${annotations.length ? ` (${annotations.join(", ")})` : ""}`,
		}
	})
	const currentIndex = Math.max(
		0,
		modes.findIndex(({ mode }) => mode === options.currentMode),
	)
	let selectedMode = modes[currentIndex]?.mode

	const selectList = new SelectList(items, Math.min(items.length, 10), getSelectListTheme())
	selectList.setSelectedIndex(currentIndex)
	selectList.onSelectionChange = (item) => {
		selectedMode = item.value as PermissionMode
	}
	selectList.onSelect = (item) => options.onSelect(item.value as PermissionMode)
	selectList.onCancel = options.onCancel

	const container = new Container()
	container.addChild(new Text(theme.bold(theme.fg("accent", "Select permission mode")), 0, 0))
	container.addChild(new Spacer(1))
	container.addChild(selectList)
	container.addChild(new Spacer(1))
	container.addChild(
		new Text(theme.fg("dim", "  Ctrl+S save as default · Enter select for this session · Esc cancel"), 0, 0),
	)

	return {
		render(width: number) {
			return container.render(Math.max(1, width))
		},
		invalidate() {
			container.invalidate()
		},
		handleInput(data: string) {
			if (!isKeyRelease(data) && matchesKey(data, Key.ctrl("s"))) {
				if (selectedMode) options.onSaveDefault(selectedMode)
			} else {
				selectList.handleInput(data)
			}
			tui.requestRender()
		},
	}
}
