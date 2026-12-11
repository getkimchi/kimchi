import { initTheme, type Theme } from "@earendil-works/pi-coding-agent"
import {
	type Component,
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
	stripTerminalSequences,
	type TUI,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { createPermissionModePicker, type PermissionModePickerOptions } from "./mode-picker.js"
import type { PermissionMode } from "./types.js"

function text(component: Component, width = 80): string {
	return stripTerminalSequences(component.render(width).join("\n"))
}

function picker(overrides: Partial<PermissionModePickerOptions> = {}) {
	const onSelect = vi.fn()
	const onSaveDefault = vi.fn()
	const onCancel = vi.fn()
	const component = createPermissionModePicker(
		{ requestRender: vi.fn() } as unknown as TUI,
		{
			bold: (value: string) => value,
			fg: (_color: string, value: string) => value,
		} as unknown as Theme,
		getKeybindings(),
		{
			getCurrentMode: () => "auto",
			getDefaultMode: () => "auto",
			allowedModes: new Set<PermissionMode>(["default", "plan", "auto", "yolo"]),
			onSelect,
			onSaveDefault,
			onCancel,
			...overrides,
		},
	)
	return { component, onSelect, onSaveDefault, onCancel }
}

beforeAll(() => {
	initTheme("dark")
})

describe("permission mode picker", () => {
	it("shows the current mode and distinguishes session and persistent actions", () => {
		const { component } = picker()
		const rendered = text(component)

		expect(rendered).toContain("Select permission mode — current: auto")
		expect(rendered).toContain("workspace default: auto")
		expect(rendered).toContain("auto — Runs safe actions; asks about others")
		expect(rendered).toContain("Ctrl+S apply now + save user default")
		expect(rendered).toContain("enter select for this session")
	})

	it("offers only modes allowed by governance", () => {
		const { component } = picker({
			getCurrentMode: () => "default",
			allowedModes: new Set<PermissionMode>(["default", "plan"]),
		})
		const rendered = text(component)

		expect(rendered).toContain("default —")
		expect(rendered).toContain("plan —")
		expect(rendered).not.toContain("auto —")
		expect(rendered).not.toContain("yolo —")
	})

	it("keeps the current and workspace-default labels live without moving the selection", () => {
		let currentMode: PermissionMode = "auto"
		let defaultMode: PermissionMode = "auto"
		const { component } = picker({ getCurrentMode: () => currentMode, getDefaultMode: () => defaultMode })
		expect(text(component)).toContain("current: auto")
		expect(text(component)).toContain("workspace default: auto")

		currentMode = "yolo"
		defaultMode = "plan"
		component.invalidate?.()

		expect(text(component)).toContain("current: yolo")
		expect(text(component)).toContain("workspace default: plan")
	})

	it("keeps concise mode descriptions and the YOLO warning visible at 60 columns", () => {
		const { component } = picker()
		const rendered = text(component, 60)
		expect(rendered).toContain("workspace default: auto")
		expect(rendered).toContain("yolo — No prompts or classifier; sandbox only")
	})

	it("uses the configured selection and cancellation keys in its hints", () => {
		const previous = getKeybindings()
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.select.confirm": "ctrl+enter",
				"tui.select.cancel": "ctrl+x",
			}),
		)
		try {
			const { component, onCancel } = picker()
			const rendered = text(component)
			expect(rendered).toContain("ctrl+enter select for this session")
			expect(rendered).toContain("ctrl+x cancel")

			component.handleInput?.("\x18")
			expect(onCancel).toHaveBeenCalledOnce()
		} finally {
			setKeybindings(previous)
		}
	})

	it("uses Enter to change only the current session mode", () => {
		const { component, onSelect, onSaveDefault } = picker()

		component.handleInput?.("\x1b[B")
		component.handleInput?.("\r")

		expect(onSelect).toHaveBeenCalledExactlyOnceWith("yolo")
		expect(onSaveDefault).not.toHaveBeenCalled()
	})

	it("uses Ctrl+S to save the selected mode as default", () => {
		const { component, onSelect, onSaveDefault } = picker()

		component.handleInput?.("\x1b[B")
		component.handleInput?.("\x13")

		expect(onSaveDefault).toHaveBeenCalledExactlyOnceWith("yolo")
		expect(onSelect).not.toHaveBeenCalled()
	})

	it("cancels without selecting or saving", () => {
		const { component, onSelect, onSaveDefault, onCancel } = picker()

		component.handleInput?.("\x1b")

		expect(onCancel).toHaveBeenCalledOnce()
		expect(onSelect).not.toHaveBeenCalled()
		expect(onSaveDefault).not.toHaveBeenCalled()
	})
})
