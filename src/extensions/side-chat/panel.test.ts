import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { type Component, getKeybindings, ScrollView, stripTerminalSequences } from "@earendil-works/pi-tui"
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
	const onSubmit = vi.fn()
	const onDequeue = vi.fn()
	const panel = new SideChatPanel({
		host,
		theme: testTheme,
		cwd: "/tmp",
		title: "test",
		onSubmit,
		onDequeue,
		onEscape: vi.fn(),
		onShortcut: vi.fn(() => false),
		onHeaderAction: vi.fn(),
		onPickHistory: vi.fn(),
	})
	return { host, panel, onSubmit, onDequeue, setModal, lastFocus }
}

describe("SideChatPanel keyboard routing", () => {
	function keyboardSetup(viewportHeight = 14) {
		const { host, panel, lastFocus } = setup()
		panel.editor.focused = true
		vi.mocked(host.keybindings.matches).mockImplementation((data, action) => data === action || data === `${action}:3u`)
		const transcriptScroll = vi.spyOn(ScrollView.prototype, "scrollBy").mockReturnValue(0)
		const historyScroll = vi.spyOn(HistoryList.prototype, "scrollBy").mockImplementation(() => {})
		vi.spyOn(ScrollView.prototype, "viewportHeight", "get").mockReturnValue(viewportHeight)
		return { host, panel, lastFocus, transcriptScroll, historyScroll }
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

	it("pages history when the unfocused editor still has autocomplete open", () => {
		const { panel, lastFocus, transcriptScroll, historyScroll } = keyboardSetup()
		vi.spyOn(panel.editor, "isShowingAutocomplete").mockReturnValue(true)
		panel.showHistory([{ id: "1", label: "older chat", current: false }])
		panel.editor.focused = false
		const history = lastFocus() as HistoryList
		history.focused = true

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

describe("SideChatPanel editor actions", () => {
	it("clears typed submits and distinguishes Enter steering from Alt+Enter follow-up", () => {
		const { host, panel, onSubmit } = setup()
		panel.editor.setText("enter question")
		panel.editor.handleInput("\r")
		expect(onSubmit).toHaveBeenLastCalledWith("enter question", "steer")
		expect(panel.editor.getText()).toBe("")

		panel.editor.setText("pasted block")
		vi.spyOn(panel.editor, "getExpandedText").mockReturnValue("expanded paste")
		vi.mocked(host.keybindings.matches).mockImplementation((_data, action) => action === "app.message.followUp")
		panel.editor.handleInput("alt+enter")
		expect(onSubmit).toHaveBeenLastCalledWith("expanded paste", "followUp")
		expect(panel.editor.getText()).toBe("")
	})

	it("routes the dequeue key without inserting the key into the editor", () => {
		const { host, panel, onDequeue } = setup()
		vi.mocked(host.keybindings.matches).mockImplementation((_data, action) => action === "app.message.dequeue")
		panel.editor.handleInput("ctrl+alt+q")
		expect(onDequeue).toHaveBeenCalledOnce()
		expect(panel.editor.getText()).toBe("")
	})
})

describe("SideChatPanel queued messages", () => {
	it("shows dim queue lines with the configured dequeue key, then clears them", () => {
		const { panel } = setup()
		vi.spyOn(getKeybindings(), "getKeys").mockReturnValue(["f9"])
		vi.spyOn(panel.editor, "render").mockReturnValue([])
		const render = () => panel.root.render(60).map((line) => stripTerminalSequences(line).trim())

		panel.updatePendingMessages({
			getSteeringMessages: () => ["steer now"],
			getFollowUpMessages: () => ["answer afterwards"],
		})
		const queued = render()
		expect(queued).toContain("Steering: steer now")
		expect(queued).toContain("Follow-up: answer afterwards")
		expect(queued).toContain("↳ F9 to edit all queued messages")

		panel.updatePendingMessages({
			getSteeringMessages: () => [],
			getFollowUpMessages: () => [],
		})
		expect(render()).not.toEqual(expect.arrayContaining([expect.stringContaining("queued messages")]))
	})

	it("keeps the working indicator and shows an empty-queue notice while busy", () => {
		const { panel } = setup()
		vi.spyOn(panel.editor, "render").mockReturnValue([])
		panel.setWorking(true)
		panel.setNotice("No queued messages to restore")
		panel.dispose()

		const rendered = panel.root.render(60).map((line) => stripTerminalSequences(line).trim())
		expect(rendered.some((line) => /Working….*No queued messages to restore/.test(line))).toBe(true)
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
