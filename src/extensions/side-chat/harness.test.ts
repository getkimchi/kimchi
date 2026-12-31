import { InteractiveMode } from "@earendil-works/pi-coding-agent"
import { type Component, TuiAltScreen } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it } from "vitest"
import { frameBox, frameOf } from "../__mocks__/side-chat-host.js"
import {
	addCompositor,
	addFocusGuard,
	addKeyboardInterceptor,
	addMouseInterceptor,
	addWheelInterceptor,
	applyCompositors,
	applyFocusGuards,
	type FocusReader,
	installSideChatHarnessPatch,
	interceptKeyboard,
	interceptMouse,
	interceptWheel,
	isAltScreenPreviewActive,
	isLeftPress,
	isMouseMotion,
	missingHarnessMembers,
	type RawMouseEvent,
	rectContains,
	rectOf,
	resolveModalDialog,
} from "./harness.js"

const component = (): Component => ({ render: () => [], invalidate: () => {} })
const press = (button: number, release = false): RawMouseEvent => ({ button, x: 0, y: 0, release })

const removers: Array<() => void> = []
afterEach(() => {
	for (const remove of removers.splice(0)) remove()
})

describe("upstream compatibility", () => {
	// Canary for upgrades of the pinned TUI: a missing member disables the side chat at runtime.
	it("finds every private member it patches in the pinned upstream", () => {
		expect(missingHarnessMembers()).toEqual([])
		expect(installSideChatHarnessPatch()).toBe(true)
	})

	it("finds the method that sets the terminal title", () => {
		expect(typeof Reflect.get(InteractiveMode.prototype, "updateTerminalTitle")).toBe("function")
	})

	it("installs once", () => {
		expect(installSideChatHarnessPatch()).toBe(true)
		expect(installSideChatHarnessPatch()).toBe(true)
	})
})

describe("preview alternate-screen activity", () => {
	it("hides images after preserveScreen:false and restores them on resume", () => {
		const altScreen = new TuiAltScreen({ columns: 80, rows: 24, write: () => {} } as never, false)
		expect(isAltScreenPreviewActive(altScreen)).toBe(false)

		Reflect.get(altScreen, "beforeTerminalStart").call(altScreen)
		expect(isAltScreenPreviewActive(altScreen)).toBe(true)
		Reflect.get(altScreen, "afterTerminalStop").call(altScreen, { preserveScreen: false })
		expect(isAltScreenPreviewActive(altScreen)).toBe(false)
		Reflect.get(altScreen, "beforeTerminalStart").call(altScreen)
		expect(isAltScreenPreviewActive(altScreen)).toBe(true)
	})
})

describe("mouse decoding", () => {
	it.each([
		{ name: "left press", event: press(0), left: true, motion: false },
		{ name: "left release", event: press(0, true), left: false, motion: false },
		{ name: "right press", event: press(2), left: false, motion: false },
		{ name: "left drag", event: press(32), left: false, motion: true },
		{ name: "wheel up", event: press(64), left: false, motion: false },
	])("$name", ({ event, left, motion }) => {
		expect(isLeftPress(event)).toBe(left)
		expect(isMouseMotion(event)).toBe(motion)
	})
})

describe("frame geometry", () => {
	it("finds a nested component's rect", () => {
		const target = component()
		const rect = { x: 3, y: 2, width: 4, height: 5 }
		const frame = frameOf(20, 10, [
			frameBox(component(), { x: 0, y: 0, width: 10, height: 10 }, [frameBox(target, rect)]),
		])

		expect(rectOf(frame, target)).toEqual(rect)
		expect(rectOf(frame, component())).toBeUndefined()
		expect(rectOf(undefined, target)).toBeUndefined()
	})

	it("treats the rect as half-open", () => {
		const rect = { x: 3, y: 2, width: 4, height: 5 }

		expect(rectContains(rect, 3, 2)).toBe(true)
		expect(rectContains(rect, 6, 6)).toBe(true)
		expect(rectContains(rect, 7, 2)).toBe(false)
		expect(rectContains(rect, 3, 7)).toBe(false)
	})
})

describe("hooks", () => {
	it("chains compositors in registration order and stops after removal", () => {
		const frame = frameOf(10, 1, [])
		removers.push(addCompositor((screen) => screen.map((line) => `${line}a`)))
		const removeB = addCompositor((screen) => screen.map((line) => `${line}b`))

		expect(applyCompositors(["x"], frame, 10)).toEqual(["xab"])
		removeB()
		expect(applyCompositors(["x"], frame, 10)).toEqual(["xa"])
	})

	it("stops at the first interceptor that consumes an event", () => {
		const seen: string[] = []
		removers.push(
			addMouseInterceptor(() => {
				seen.push("first")
				return true
			}),
			addMouseInterceptor(() => {
				seen.push("second")
				return true
			}),
			addWheelInterceptor((_x, _y, delta) => delta > 0),
		)

		expect(interceptMouse(press(0))).toBe(true)
		expect(seen).toEqual(["first"])
		expect(interceptWheel(0, 0, 1)).toBe(true)
		expect(interceptWheel(0, 0, -1)).toBe(false)
	})

	it("passes keyboard input through after its interceptor is removed", () => {
		const remove = addKeyboardInterceptor(() => true)
		expect(interceptKeyboard("pageUp")).toBe(true)
		remove()
		expect(interceptKeyboard("pageUp")).toBe(false)
	})

	it("passes events through when nothing is registered", () => {
		expect(interceptKeyboard("pageUp")).toBe(false)
		expect(interceptMouse(press(0))).toBe(false)
		expect(interceptWheel(0, 0, 1)).toBe(false)
		expect(applyCompositors(["x"], frameOf(1, 1, []), 1)).toEqual(["x"])
	})
})

describe("resolveModalDialog", () => {
	const slotWith = (...children: Component[]) => ({ children })

	it("prefers the tracked selector/input/editor dialogs", () => {
		const editor = component()
		const selector = component()
		const custom = component()
		expect(
			resolveModalDialog({
				ui: {},
				editor,
				extensionSelector: selector,
				editorContainer: slotWith(custom),
			}),
		).toBe(selector)
		expect(resolveModalDialog({ ui: {}, editor, extensionInput: component() })).toBeDefined()
		expect(resolveModalDialog({ ui: {}, editor, extensionEditor: component() })).toBeDefined()
	})

	it("detects a ui.custom dialog as a non-editor child of the editor slot", () => {
		const editor = component()
		const form = component()
		expect(resolveModalDialog({ ui: {}, editor, editorContainer: slotWith(form) })).toBe(form)
	})

	it("resolves undefined when the slot holds the editor", () => {
		const editor = component()
		expect(resolveModalDialog({ ui: {}, editor, editorContainer: slotWith(editor) })).toBeUndefined()
		expect(resolveModalDialog({ ui: {}, editor, editorContainer: slotWith() })).toBeUndefined()
		expect(resolveModalDialog({ ui: {}, editor })).toBeUndefined()
	})

	it("prefers a focus-capturing overlay over the editor slot", () => {
		const editor = component()
		const form = component()
		const overlay = component()
		const ui = { getTopmostVisibleOverlay: () => ({ component: overlay }) }
		expect(resolveModalDialog({ ui, editor, editorContainer: slotWith(form) })).toBe(overlay)
		const noOverlay = { getTopmostVisibleOverlay: () => undefined }
		expect(resolveModalDialog({ ui: noOverlay, editor, editorContainer: slotWith(form) })).toBe(form)
	})
})

describe("focus guards", () => {
	/** Focusable whose current focus is a plain field. */
	const fakeUi = (initial: Component): { ui: FocusReader; focused: () => Component | undefined } => {
		let current: Component | undefined = initial
		return {
			ui: {
				getFocusedComponent: () => current ?? null,
				setFocus: (next) => {
					current = next ?? undefined
				},
			},
			focused: () => current,
		}
	}

	it("no-ops without guards or a named dialog", () => {
		const { ui } = fakeUi(component())
		expect(applyFocusGuards(ui)).toBe(false)
		removers.push(addFocusGuard(() => undefined))
		expect(applyFocusGuards(ui)).toBe(false)
	})

	it("refocuses the dialog a mouse click unfocused, then stops after removal", () => {
		const dialog = component()
		const editor = component()
		const { ui, focused } = fakeUi(dialog)
		const remove = addFocusGuard(() => dialog)

		ui.setFocus(editor) // a click on an editor answers with focus: true
		expect(applyFocusGuards(ui)).toBe(true)
		expect(focused()).toBe(dialog)

		remove()
		ui.setFocus(editor)
		expect(applyFocusGuards(ui)).toBe(false)
		expect(focused()).toBe(editor)
	})

	it("leaves focus alone while the dialog still holds it", () => {
		const dialog = component()
		const { ui, focused } = fakeUi(dialog)
		removers.push(addFocusGuard(() => dialog))
		expect(applyFocusGuards(ui)).toBe(true)
		expect(focused()).toBe(dialog)
	})
})
