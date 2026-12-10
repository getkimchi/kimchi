import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { remoteColors } from "../../../components/remote-badge.js"
import type { Session } from "../../../sandbox/worker/types.js"
import { lightTestTheme, testTheme, testTheme256 } from "../../__mocks__/theme.js"
import { TabBar } from "./tab-bar.js"
import type { Tab, TabConnectionPhase } from "./tab-manager.js"

function stripAnsi(s: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: needed for ANSI stripping
	return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
}

function makeSession(name: string): Session {
	return {
		name,
		agentMode: "PTY",
		alive: true,
		agentRunning: false,
		clientConnected: false,
		connectedThroughBridge: false,
	}
}

function makeTab(name: string, phase: TabConnectionPhase, dirty = false): Tab {
	return {
		id: name,
		session: makeSession(name),
		// transport/core/component aren't exercised by the tab bar.
		transport: undefined as unknown as Tab["transport"],
		core: undefined as unknown as Tab["core"],
		component: undefined as unknown as Tab["component"],
		dirty,
		connectionStatus: phase,
	}
}

function renderRaw(tabs: Tab[], activeIndex: number, width = 80, workspaceName?: string, theme = testTheme): string {
	const bar = new TabBar(() => ({ tabs, activeIndex }), { theme, workspaceName })
	const [line] = bar.render(width)
	return line
}

function renderBar(tabs: Tab[], activeIndex: number, width = 80, workspaceName?: string): string {
	return stripAnsi(renderRaw(tabs, activeIndex, width, workspaceName))
}

/** The tab part of the bar: everything after the first separator. */
function tabsPart(line: string): string {
	return line.slice(line.indexOf("│") + 2)
}

describe("TabBar status glyphs", () => {
	it("shows a leading space for clean open tabs", () => {
		const line = renderBar([makeTab("a", "open")], 0)
		expect(tabsPart(line).startsWith(" 1:a")).toBe(true)
	})

	it("shows a dirty dot when the tab is dirty and open", () => {
		const line = renderBar([makeTab("a", "open", true)], 0)
		expect(tabsPart(line).startsWith("•1:a")).toBe(true)
	})

	it("shows ⚠ for reconnecting tabs (degraded > dirty)", () => {
		const line = renderBar([makeTab("a", "reconnecting", true)], 0)
		expect(tabsPart(line).startsWith("⚠1:a")).toBe(true)
	})

	it("shows ⚠ for fatal tabs", () => {
		const line = renderBar([makeTab("a", "fatal")], 0)
		expect(tabsPart(line).startsWith("⚠1:a")).toBe(true)
	})

	it("does NOT show ⚠ for the initial connecting phase", () => {
		// Avoids a visual flicker on the very first paint before the open.
		const line = renderBar([makeTab("a", "connecting")], 0)
		expect(tabsPart(line).startsWith("⚠")).toBe(false)
	})

	it("shows ⚠ on inactive tabs too", () => {
		const line = renderBar([makeTab("a", "open"), makeTab("b", "reconnecting")], 0)
		expect(line).toContain("⚠2:b")
	})
})

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
const COLOR_RESET = /\x1b\[(0|39|49|39;49)m/

const TABS = [makeTab("hello-world-zan02p", "open"), makeTab("fix-flaky", "open")]

/** The line without its trailing SGR run, so resets there do not count. */
function body(raw: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences
	return raw.replace(/(\x1b\[[0-9;]*m)+$/, "")
}

describe("TabBar remote bar", () => {
	it("starts with REMOTE WORKSPACE and the name, then the tabs, with the leave hint on the right", () => {
		const line = renderBar(TABS, 0, 120, "QA Fix 1")
		expect(line.startsWith(" REMOTE WORKSPACE  QA Fix 1 │  1:hello-world-zan… │  2:fix-flaky")).toBe(true)
		expect(line.endsWith("ctrl+d: leave ")).toBe(true)
		expect(visibleWidth(line)).toBe(120)
	})

	it("paints the whole line on the remote colors", () => {
		const { bg, fg } = remoteColors(testTheme)
		const raw = renderRaw(TABS, 0, 120, "QA Fix 1")
		expect(raw.startsWith(`${bg}${fg}`)).toBe(true)
		// No reset of the background or the text color before the line ends.
		expect(body(raw)).not.toMatch(COLOR_RESET)
	})

	it("keeps the bar text color after a degraded tab's warning glyph", () => {
		const raw = renderRaw([makeTab("a", "open"), makeTab("b", "reconnecting")], 0, 80, "QA Fix 1")
		expect(stripAnsi(raw)).toContain("⚠2:b")
		expect(body(raw)).not.toMatch(COLOR_RESET)
	})

	it("shows one tab", () => {
		const line = renderBar([makeTab("solo", "open")], 0, 80, "QA Fix 1")
		expect(line.startsWith(" REMOTE WORKSPACE  QA Fix 1 │  1:solo ")).toBe(true)
		expect(line).not.toContain("2:")
	})

	it("marks the active tab inverse among several", () => {
		const raw = renderRaw(TABS, 1, 120, "QA Fix 1")
		expect(raw).toContain("\x1b[7m 2:fix-flaky\x1b[27m")
		expect(raw).not.toContain("\x1b[7m 1:")
	})

	it("uses the light theme accent", () => {
		const raw = renderRaw(TABS, 0, 80, "QA Fix 1", lightTestTheme)
		expect(raw.startsWith(remoteColors(lightTestTheme).bg)).toBe(true)
	})

	it("uses 256-color codes in a 256-color theme", () => {
		const raw = renderRaw(TABS, 0, 80, "QA Fix 1", testTheme256)
		expect(raw.startsWith("\x1b[48;5;202m")).toBe(true)
		expect(raw).not.toContain("48;2;")
	})

	it.each([120, 80, 40, 20, 10, 8, 1, 0])("fills exactly the width at %i columns and keeps REMOTE", (width) => {
		const raw = renderRaw(TABS, 0, width, "QA Fix 1")
		expect(visibleWidth(raw)).toBe(Math.max(1, width))
		if (width >= 7) expect(stripAnsi(raw)).toContain("REMOTE")
	})

	it("at 80 columns keeps everything", () => {
		expect(renderBar(TABS, 0, 80, "QA Fix 1")).toBe(
			" REMOTE WORKSPACE  QA Fix 1 │  1:hello-world-zan… │  2:fix-flaky  ctrl+d: leave ",
		)
	})

	it("drops the leave hint first", () => {
		const line = renderBar(TABS, 0, 70, "QA Fix 1")
		expect(line).not.toContain("ctrl+d")
		expect(line.startsWith(" REMOTE WORKSPACE  QA Fix 1 │")).toBe(true)
		expect(line).toContain("2:fix-flaky")
	})

	it("then shortens REMOTE WORKSPACE to REMOTE", () => {
		const line = renderBar(TABS, 0, 60, "QA Fix 1")
		expect(line.startsWith(" REMOTE  QA Fix 1 │  1:hello-world-zan… │  2:fix-flaky")).toBe(true)
		expect(line).not.toContain("WORKSPACE")
	})

	it("then cuts the name with …", () => {
		const line = renderBar(TABS, 0, 50, "QA Fix 1")
		expect(line.startsWith(" REMOTE  QA… │  1:hello-world-zan… │  2:fix-flaky")).toBe(true)
	})

	it("then collapses the tabs and gives the name back the space they free", () => {
		const line = renderBar(TABS, 0, 40, "QA Fix 1")
		expect(line.startsWith(" REMOTE  QA Fix 1 │  1:hello-world-zan…")).toBe(true)
		expect(line).not.toContain("2:fix-flaky")
	})

	it("keeps REMOTE and the active tab, and drops the name, when the name has no room", () => {
		const line = renderBar(TABS, 1, 24, "QA Fix 1")
		expect(line.startsWith(" REMOTE │")).toBe(true)
		expect(line).toContain("2:fix-flaky")
		expect(line).not.toContain("QA")
	})

	it.each([undefined, "", "   "])("shows REMOTE WORKSPACE and the tabs only for the name %j", (name) => {
		const line = renderBar(TABS, 0, 120, name)
		expect(line.startsWith(" REMOTE WORKSPACE │  1:hello-world-zan… │  2:fix-flaky")).toBe(true)
	})

	it("cuts a long name with spaces with …", () => {
		const name = "A very long workspace name with many words in it"
		const line = renderBar(TABS, 0, 80, name)
		expect(line).toMatch(/^ REMOTE {2}A very long[^│]*… │ {2}1:hello-world-zan… │ {2}2:fix-flaky/)
		expect(visibleWidth(line)).toBe(80)
	})
})
