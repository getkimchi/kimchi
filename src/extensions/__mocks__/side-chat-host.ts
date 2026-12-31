import type { Component } from "@earendil-works/pi-tui"
import { vi } from "vitest"
import type { Frame, FrameBox, LayoutRect, SelectionBounds, SideChatHost } from "../side-chat/harness.js"

/** Frame box for `component` at `rect`, with optional children. */
export function frameBox(component: Component, rect: LayoutRect, children: FrameBox[] = []): FrameBox {
	return { component, rect, clip: rect, children }
}

/** Laid-out frame of `width`×`height` whose root holds `children`. */
export function frameOf(width: number, height: number, children: FrameBox[]): Frame {
	const root: Component = { render: () => [], invalidate: () => {} }
	return { root: frameBox(root, { x: 0, y: 0, width, height }, children), width, height }
}

/**
 * Side chat host for unit tests: no live TUI, a settable frame and selection.
 * Methods are `vi.fn` so tests can assert on focus/render/selection calls.
 */
export function createSideChatHost(): {
	host: SideChatHost
	setFrame(frame: Frame | undefined): void
	/** Set the active selection; omit `text` to simulate extraction that is temporarily unavailable. */
	setSelection(selection: { bounds: SelectionBounds; text?: string } | undefined): void
	setModal(modal: Component | undefined): void
	lastFocus(): Component | undefined
} {
	let frame: Frame | undefined
	let selection: { bounds: SelectionBounds; text?: string } | undefined
	let modal: Component | undefined
	let focused: Component | undefined
	const host = {
		isFullscreen: vi.fn(() => true),
		isUserImagePreviewFullscreen: vi.fn(() => true),
		ui: {
			terminal: { columns: 130, rows: 42 },
			setFocus: vi.fn(),
			requestRender: vi.fn(),
			stop: vi.fn(),
			start: vi.fn(),
			renderNow: vi.fn(),
		},
		editorTheme: {},
		keybindings: { matches: vi.fn(() => false) },
		mainEditor: vi.fn(),
		mainEditorContainer: vi.fn(),
		modalDialog: vi.fn(() => modal),
		focusComponent: vi.fn((component: Component) => {
			focused = modal ?? component
		}),
		focusMainEditor: vi.fn(),
		forwardExtensionShortcut: vi.fn(() => false),
		setSidePanel: vi.fn(),
		clearSidePanel: vi.fn(),
		frame: vi.fn(() => frame),
		settledSelection: vi.fn(() => (selection?.text ? { bounds: selection.bounds, text: selection.text } : undefined)),
		selectionBounds: vi.fn(() => selection?.bounds),
		clearSelection: vi.fn(() => {
			selection = undefined
		}),
		requestRender: vi.fn(),
		restoreTerminalTitle: vi.fn(),
	} as unknown as SideChatHost
	return {
		host,
		setFrame: (next) => {
			frame = next
		},
		setSelection: (next) => {
			selection = next
		},
		setModal: (next) => {
			modal = next
		},
		lastFocus: () => focused,
	}
}
