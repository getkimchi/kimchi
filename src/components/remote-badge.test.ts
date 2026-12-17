import { visibleWidth } from "@earendil-works/pi-tui"
import { describe, expect, it } from "vitest"
import { lightTestTheme, testTheme, testTheme256 } from "../extensions/__mocks__/theme.js"
import { REMOTE_LABEL, REMOTE_LABEL_SHORT, remoteBadge, remoteColors } from "./remote-badge.js"

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping in assertions
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

describe("remoteColors", () => {
	it("uses the dark theme accent as background with near-black text", () => {
		expect(remoteColors(testTheme)).toEqual({ bg: "\x1b[48;2;244;87;46m", fg: "\x1b[38;2;17;17;17m" })
	})

	it("uses the light theme accent", () => {
		expect(remoteColors(lightTestTheme).bg).toBe("\x1b[48;2;217;75;31m")
	})

	it("follows the theme's 256-color mode", () => {
		expect(remoteColors(testTheme256).bg).toBe("\x1b[48;5;202m")
		expect(remoteColors(testTheme256).fg.startsWith("\x1b[38;5;")).toBe(true)
	})
})

describe("remoteBadge", () => {
	it("pads the label with one space on each side", () => {
		expect(stripAnsi(remoteBadge(testTheme, REMOTE_LABEL))).toBe(" REMOTE WORKSPACE ")
		expect(visibleWidth(remoteBadge(testTheme, REMOTE_LABEL_SHORT))).toBe(" REMOTE ".length)
	})

	it("is bold on the remote colors and resets them at the end", () => {
		const { bg, fg } = remoteColors(testTheme)
		const badge = remoteBadge(testTheme, REMOTE_LABEL_SHORT)
		expect(badge.startsWith(`${bg}${fg}\x1b[1m`)).toBe(true)
		expect(badge.endsWith("\x1b[22m\x1b[39;49m")).toBe(true)
	})
})
