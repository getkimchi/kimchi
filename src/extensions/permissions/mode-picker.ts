import type { Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	Container,
	type KeybindingsManager,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui"
import { selectListTheme } from "../../components/select-list-theme.js"
import type { PermissionMode } from "./types.js"

export interface PermissionModePickerOptions {
	/** Modes to offer, in order, already filtered by the org policy. */
	modes: ReadonlyArray<{ mode: PermissionMode; label: string }>
	/** The session's live mode; re-read on every render. */
	getCurrentMode: () => PermissionMode
	/** The mode new sessions here start in per the config files; re-read on every render. */
	getSavedDefaultMode: () => PermissionMode
	onSelect: (mode: PermissionMode) => void
	onCancel: () => void
}

/**
 * TUI permission-mode picker. Shows the session's current mode and the
 * default new sessions start in, both live, so the user sees what a pick
 * changes: the selected mode applies now and is saved as the default.
 */
export function createPermissionModePicker(
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	options: PermissionModePickerOptions,
): Component {
	const items: SelectItem[] = options.modes.map(({ mode, label }) => ({ value: mode, label }))
	const currentIndex = Math.max(
		0,
		options.modes.findIndex(({ mode }) => mode === options.getCurrentMode()),
	)
	const selectList = new SelectList(items, Math.max(1, Math.min(items.length, 10)), selectListTheme(theme))
	selectList.setSelectedIndex(currentIndex)
	selectList.onSelect = (item) => options.onSelect(item.value as PermissionMode)
	selectList.onCancel = options.onCancel

	const title = new Text("", 0, 0)
	const savedDefault = new Text("", 0, 0)
	const confirm = keybindings.getKeys("tui.select.confirm").join("/") || "enter"
	const cancel = keybindings.getKeys("tui.select.cancel").join("/") || "escape"
	const container = new Container()
	container.addChild(title)
	container.addChild(savedDefault)
	container.addChild(new Spacer(1))
	container.addChild(selectList)
	container.addChild(new Spacer(1))
	container.addChild(
		new Text(theme.fg("dim", `  ${confirm} apply now and keep for new sessions · ${cancel} cancel`), 0, 0),
	)

	return {
		render(width: number) {
			title.setText(theme.bold(theme.fg("accent", `Select permission mode — current: ${options.getCurrentMode()}`)))
			savedDefault.setText(theme.fg("muted", `new sessions start in: ${options.getSavedDefaultMode()}`))
			return container.render(Math.max(1, width))
		},
		invalidate() {
			container.invalidate()
		},
		handleInput(data: string) {
			selectList.handleInput(data)
			tui.requestRender()
		},
	}
}
