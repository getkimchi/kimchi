import { initTheme, type Theme } from "@earendil-works/pi-coding-agent"
import { type Component, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { createPermissionModePicker, type PermissionModePickerOptions } from "./mode-picker.js"
import type { PermissionMode } from "./types.js"

function text(component: Component): string {
	return stripTerminalSequences(component.render(140).join("\n"))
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
		{
			currentMode: "auto",
			defaultMode: "auto",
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
	it("labels the current default and explains how to save a different default", () => {
		const { component } = picker()
		const rendered = text(component)

		expect(rendered).toContain("Select permission mode")
		expect(rendered).toContain("auto — Runs freely, asks only for high-risk actions (current, default)")
		expect(rendered).toContain("Ctrl+S save as default")
		expect(rendered).toContain("Enter select for this session")
	})

	it("offers only modes allowed by governance", () => {
		const { component } = picker({
			currentMode: "default",
			defaultMode: "default",
			allowedModes: new Set<PermissionMode>(["default", "plan"]),
		})
		const rendered = text(component)

		expect(rendered).toContain("default —")
		expect(rendered).toContain("plan —")
		expect(rendered).not.toContain("auto —")
		expect(rendered).not.toContain("yolo —")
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
