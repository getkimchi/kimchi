import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent"
import type { EditorTheme, TUI } from "@earendil-works/pi-tui"
import { vi } from "vitest"
import { PromptEditor } from "../editor.js"

// Minimal stubs that satisfy what the upstream Editor constructor and our
// `PromptEditor.render` actually touch. Anything not listed here is unused by
// the render path; the casts keep the typechecker honest.

function makeTui(): TUI {
	return {
		requestRender: vi.fn(),
		terminal: { rows: 40, cols: 80 },
	} as unknown as TUI
}

function makeEditorTheme(): EditorTheme {
	return {
		borderColor: (s: string) => s,
		selectList: {} as EditorTheme["selectList"],
	}
}

export function makeKeybindings(
	overrides: { matches?: (data: string, action: string) => boolean } = {},
): KeybindingsManager {
	return {
		matches: overrides.matches ?? ((_data: string, _action: string) => false),
	} as unknown as KeybindingsManager
}

// Fixture where "\x7f" is bound to deleteCharBackward (default backspace),
// "\x1b\x7f" to deleteWordBackward (default alt+backspace), "\x1b[3~" to
// deleteCharForward (default Del key), "\x1b[H" to cursorLineStart (Home),
// and "\x1a" to undo (default ctrl+z).
export function makeBackspaceKeybindings(): KeybindingsManager {
	return makeKeybindings({
		matches: (data, action) =>
			(action === "tui.editor.deleteCharBackward" && data === "\x7f") ||
			(action === "tui.editor.deleteWordBackward" && data === "\x1b\x7f") ||
			(action === "tui.editor.deleteCharForward" && data === "\x1b[3~") ||
			(action === "tui.editor.deleteWordForward" && data === "\x1bd") ||
			(action === "tui.editor.cursorLineStart" && data === "\x1b[H") ||
			(action === "tui.editor.cursorRight" && data === "\x1b[C") ||
			(action === "tui.editor.cursorLeft" && data === "\x1b[D"),
	})
}

function makeTheme(): Theme {
	// Stub: only `getFgAnsi` is touched by PromptEditor.render. Cast keeps the
	// typechecker honest while letting us return plain ANSI escapes.
	return {
		getFgAnsi: (_color: string) => "",
	} as unknown as Theme
}

export function makeEditor(keybindings?: KeybindingsManager): { editor: PromptEditor; tui: TUI } {
	const tui = makeTui()
	const editor = new PromptEditor(tui, makeEditorTheme(), keybindings ?? makeKeybindings(), makeTheme())
	return { editor, tui }
}
