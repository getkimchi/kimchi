import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	Container,
	isKeyRelease,
	Key,
	type KeybindingsManager,
	matchesKey,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui"
import { PERMISSION_MODES_WITH_META } from "./constants.js"
import type { PermissionMode } from "./types.js"

const PICKER_DESCRIPTIONS: Record<PermissionMode, string> = {
	default: "Ask before actions that aren't already allowed",
	plan: "Read-only exploration",
	auto: "Runs safe actions; asks about others",
	yolo: "No prompts or classifier; sandbox only",
}

export interface PermissionModePickerOptions {
	getCurrentMode: () => PermissionMode
	getDefaultMode: () => PermissionMode
	allowedModes: ReadonlySet<PermissionMode>
	onSelect: (mode: PermissionMode) => void
	onSaveDefault: (mode: PermissionMode) => void
	onCancel: () => void
}

export function createPermissionModePicker(
	tui: TUI,
	theme: Theme,
	keybindings: KeybindingsManager,
	options: PermissionModePickerOptions,
): Component {
	const modes = PERMISSION_MODES_WITH_META.filter(({ mode }) => options.allowedModes.has(mode))
	const items: SelectItem[] = modes.map(({ mode, tuiLabel }) => ({
		value: mode,
		label: `${tuiLabel} — ${PICKER_DESCRIPTIONS[mode]}`,
	}))
	const currentIndex = Math.max(
		0,
		modes.findIndex(({ mode }) => mode === options.getCurrentMode()),
	)
	let selectedMode = modes[currentIndex]?.mode

	const selectList = new SelectList(items, Math.min(items.length, 10), getSelectListTheme())
	selectList.setSelectedIndex(currentIndex)
	selectList.onSelectionChange = (item) => {
		selectedMode = item.value as PermissionMode
	}
	selectList.onSelect = (item) => options.onSelect(item.value as PermissionMode)
	selectList.onCancel = options.onCancel

	const title = new Text("", 0, 0)
	const defaultStatus = new Text("", 0, 0)
	const confirm = keybindings.getKeys("tui.select.confirm").join("/") || "enter"
	const cancel = keybindings.getKeys("tui.select.cancel").join("/") || "escape"
	const container = new Container()
	container.addChild(title)
	container.addChild(defaultStatus)
	container.addChild(new Spacer(1))
	container.addChild(selectList)
	container.addChild(new Spacer(1))
	container.addChild(new Text(theme.fg("dim", "  Ctrl+S apply now + save user default"), 0, 0))
	container.addChild(new Text(theme.fg("dim", `  ${confirm} select for this session · ${cancel} cancel`), 0, 0))

	return {
		render(width: number) {
			title.setText(theme.bold(theme.fg("accent", `Select permission mode — current: ${options.getCurrentMode()}`)))
			defaultStatus.setText(theme.fg("muted", `workspace default: ${options.getDefaultMode()}`))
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
