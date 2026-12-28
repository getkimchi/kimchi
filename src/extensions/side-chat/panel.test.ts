import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { type Component, ScrollView } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createSideChatHost } from "../__mocks__/side-chat-host.js"
import { testTheme } from "../__mocks__/theme.js"
import { HistoryList } from "./history-list.js"
import { SideChatPanel } from "./panel.js"

/**
 * Focus-routing contract: while a main-session modal (a permission ask) is
 * open it owns the keyboard, so every panel focus transition must go through
 * `host.focusComponent`, which prefers the modal — a regression back to
 * direct `host.ui.setFocus` would strand the keyboard-only ask unfocused.
 */

const require = createRequire(import.meta.url)
const dialog = (): Component => ({ render: () => [], invalidate: () => {} })

afterEach(() => vi.restoreAllMocks())

function setup() {
	const { host, setModal, lastFocus } = createSideChatHost()
	const panel = new SideChatPanel({
		host,
		theme: testTheme,
		cwd: "/tmp",
		title: "test",
		onSubmit: vi.fn(),
		onEscape: vi.fn(),
		onShortcut: vi.fn(() => false),
		onHeaderAction: vi.fn(),
		onPickHistory: vi.fn(),
	})
	return { host, panel, setModal, lastFocus }
}

describe("SideChatPanel keyboard routing", () => {
	function keyboardSetup(viewportHeight = 14) {
		const { host, panel } = setup()
		panel.editor.focused = true
		vi.mocked(host.keybindings.matches).mockImplementation((data, action) => data === action || data === `${action}:3u`)
		const transcriptScroll = vi.spyOn(ScrollView.prototype, "scrollBy").mockReturnValue(0)
		const historyScroll = vi.spyOn(HistoryList.prototype, "scrollBy").mockImplementation(() => {})
		vi.spyOn(ScrollView.prototype, "viewportHeight", "get").mockReturnValue(viewportHeight)
		return { host, panel, transcriptScroll, historyScroll }
	}

	it("pages a focused transcript in both directions with the upstream overlap and a one-line minimum", () => {
		const { panel, transcriptScroll } = keyboardSetup()

		expect(panel.handleKeyboard("tui.altScreen.pageUp")).toBe(true)
		expect(panel.handleKeyboard("tui.altScreen.pageDown")).toBe(true)
		expect(transcriptScroll.mock.calls).toEqual([[-10], [10]])

		vi.restoreAllMocks()
		const small = keyboardSetup(2)
		expect(small.panel.handleKeyboard("tui.altScreen.pageUp")).toBe(true)
		expect(small.transcriptScroll).toHaveBeenCalledWith(-1)
	})

	it("routes history paging to the history list instead of the transcript", () => {
		const { panel, transcriptScroll, historyScroll } = keyboardSetup()
		panel.showHistory([{ id: "1", label: "older chat", current: false }])

		expect(panel.handleKeyboard("tui.altScreen.pageDown")).toBe(true)
		expect(historyScroll).toHaveBeenCalledWith(10)
		expect(transcriptScroll).not.toHaveBeenCalled()
	})

	it("consumes key releases without scrolling and ignores unfocused or non-page input", () => {
		const { panel, transcriptScroll } = keyboardSetup()
		expect(panel.handleKeyboard("tui.altScreen.pageDown:3u")).toBe(true)
		expect(panel.handleKeyboard("tui.altScreen.halfPageDown")).toBe(false)
		panel.editor.focused = false
		expect(panel.handleKeyboard("tui.altScreen.pageDown")).toBe(false)
		expect(transcriptScroll).not.toHaveBeenCalled()
	})

	it("leaves Page Up/Down to an open autocomplete menu and otherwise scrolls", () => {
		const { panel, transcriptScroll } = keyboardSetup()
		const autocomplete = vi.spyOn(panel.editor, "isShowingAutocomplete").mockReturnValue(true)

		expect(panel.handleKeyboard("tui.altScreen.pageDown")).toBe(false)
		expect(transcriptScroll).not.toHaveBeenCalled()

		autocomplete.mockReturnValue(false)
		expect(panel.handleKeyboard("tui.altScreen.pageDown")).toBe(true)
		expect(transcriptScroll).toHaveBeenCalledWith(10)
	})

	it("canary: side-chat overlap matches TuiAltScreen's PAGE_SCROLL_OVERLAP", () => {
		const upstreamEntry = require.resolve("@earendil-works/pi-tui")
		const upstreamSource = readFileSync(join(dirname(upstreamEntry), "tui-alt-screen.js"), "utf8")
		const panelSource = readFileSync(new URL("./panel.ts", import.meta.url), "utf8")
		const upstream = /const PAGE_SCROLL_OVERLAP = (\d+);/.exec(upstreamSource)?.[1]
		const local = /const PAGE_SCROLL_OVERLAP = (\d+)/.exec(panelSource)?.[1]

		expect(upstream).toBeDefined()
		expect(local).toBe(upstream)
	})
})

describe("SideChatPanel focus delegation", () => {
	it("focus() goes through host.focusComponent, which prefers an open modal", () => {
		const { host, panel, setModal, lastFocus } = setup()

		panel.focus()
		expect(vi.mocked(host.focusComponent)).toHaveBeenCalledWith(panel.editor)
		expect(lastFocus()).toBe(panel.editor)

		const ask = dialog()
		setModal(ask)
		panel.focus()
		expect(lastFocus()).toBe(ask)
	})

	it("showHistory() goes through host.focusComponent, which prefers an open modal", () => {
		const { host, panel, setModal, lastFocus } = setup()

		panel.showHistory([{ id: "1", label: "older chat", current: false }])
		expect(vi.mocked(host.focusComponent)).toHaveBeenCalled()
		expect(lastFocus()).not.toBeUndefined()
		expect(lastFocus()).not.toBe(panel.editor)

		setModal(undefined)
		const ask = dialog()
		setModal(ask)
		panel.showHistory([{ id: "1", label: "older chat", current: false }])
		expect(lastFocus()).toBe(ask)
	})
})
