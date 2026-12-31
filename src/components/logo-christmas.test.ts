import type { Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RST_FG } from "../ansi.js"

const getVersionMock = vi.fn(() => "1.0.0-test")
const getFolderMock = vi.fn(() => "/project")
const getGitBranchMock = vi.fn(() => "main")

vi.mock("../utils.js", () => ({
	getVersion: () => getVersionMock(),
	getFolder: () => getFolderMock(),
	getGitBranch: () => getGitBranchMock(),
}))

const { LOGO_SNOW_INTERVAL_MS, LogoHeader, overlaySnow, snowCells } = await import("./logo.js")
const { buildCompactLogoLines, buildLogoLines } = await import("./logo-art.js")

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping in test assertions
const ANSI_ESCAPE = /\x1b\[[\d;]*m/g
const stripAnsi = (s: string): string => s.replace(ANSI_ESCAPE, "")
// Unique snow glyphs — `·` also appears as a plain content separator in
// info lines, so it cannot distinguish snow from text.
const UNIQUE_SNOW_GLYPHS = new Set(["❄", "❅"])

function createMockTheme(): Theme {
	const COLOR_CODE: Record<string, string> = {
		accent: "\x1b[36m",
		dim: "\x1b[2m",
		mdLink: "\x1b[35m",
	}
	const RESET = "\x1b[0m"
	const fg = vi.fn((color: string, s: string) => `${COLOR_CODE[color] ?? "\x1b[39m"}${s}${RESET}`)
	return {
		fg,
		bg: vi.fn(),
		getFgAnsi: vi.fn((color: string) => COLOR_CODE[color] ?? "\x1b[39m"),
		getBgAnsi: vi.fn(),
		fgColors: {},
		bgColors: {},
		mode: "light",
		preproc: vi.fn(),
		extensions: {},
	} as unknown as Theme
}

describe("christmas logo art", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("prepends three Santa-hat rows above the pepper in christmas mode", () => {
		const theme = createMockTheme()
		const lines = buildLogoLines(theme, { christmas: true })
		expect(lines).toHaveLength(7)
		const plain = stripAnsi(lines[0])
		expect(plain.trim()).toBe("▄▀▄")
		expect(stripAnsi(lines[1]).trim()).toBe("▄▄█████▀▀")
		expect(stripAnsi(lines[2]).trim()).toBe("▀▀▀▀▀▀▀▀▀▀▀")
		// Pepper row follows directly under the trim.
		expect(stripAnsi(lines[3]).startsWith("     █▀")).toBe(true)
	})

	it("matches the widest body row so centering stays aligned", () => {
		const theme = createMockTheme()
		const off = buildLogoLines(theme, { christmas: false })
		const bodyMax = Math.max(...off.map((l) => visibleWidth(l)))
		const lines = buildLogoLines(theme, { christmas: true })
		// Hat rows take the widest body row's width; nothing gets wider.
		for (const line of lines.slice(0, 3)) expect(visibleWidth(line)).toBe(bodyMax)
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(bodyMax)
	})

	it("twinkles the pompom between frames", () => {
		const theme = createMockTheme()
		const frame0 = stripAnsi(buildLogoLines(theme, { christmas: true, frame: 0 })[0]).trim()
		const frame4 = stripAnsi(buildLogoLines(theme, { christmas: true, frame: 4 })[0]).trim()
		expect(frame0).toBe("▄▀▄")
		expect(frame4).toBe("▀▄▀")
		// Within the twinkle period the shape holds.
		expect(stripAnsi(buildLogoLines(theme, { christmas: true, frame: 3 })[0]).trim()).toBe("▄▀▄")
	})

	it("colors the hat cone red and the trim white", () => {
		const theme = createMockTheme()
		const lines = buildLogoLines(theme, { christmas: true })
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping in test assertions
		expect(lines[1]).toMatch(/\x1b\[38;(?:2;211;47;47|5;196)m/)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping in test assertions
		expect(lines[2]).toMatch(/\x1b\[38;(?:2;245;245;245|5;231)m/)
	})

	it("leaves the plain logo untouched when christmas is off", () => {
		const theme = createMockTheme()
		const off = buildLogoLines(theme, { christmas: false })
		const on = buildLogoLines(theme, { christmas: true })
		expect(off).toHaveLength(4)
		process.env.KIMCHI_XMAS = "off"
		expect(buildLogoLines(theme)).toEqual(off)
		expect(on.length).toBe(off.length + 3)
	})

	it("decorates the compact pepper with the same hat at uniform width", () => {
		const theme = createMockTheme()
		const lines = buildCompactLogoLines(theme, { christmas: true })
		expect(lines).toHaveLength(7)
		const widths = lines.map((l) => visibleWidth(l))
		expect(new Set(widths).size).toBe(1)
		expect(stripAnsi(lines[0]).trim()).toBe("▄▀▄")
	})

	it("follows the season gate by default", () => {
		const theme = createMockTheme()
		process.env.KIMCHI_XMAS = "off"
		expect(buildLogoLines(theme)).toHaveLength(4)
		process.env.KIMCHI_XMAS = "on"
		expect(buildLogoLines(theme)).toHaveLength(7)
	})
})

describe("snowCells", () => {
	it("is deterministic for the same frame and geometry", () => {
		const a = snowCells(0, 80, 12)
		const b = snowCells(0, 80, 12)
		expect([...a.entries()].sort()).toEqual([...b.entries()].sort())
	})

	it("produces at least one flake for reasonable geometry", () => {
		expect(snowCells(0, 80, 12).size).toBeGreaterThan(0)
	})

	it("returns no flakes for degenerate geometry", () => {
		expect(snowCells(0, 4, 12).size).toBe(0)
		expect(snowCells(0, 80, 2).size).toBe(0)
	})

	it("moves flakes as frames advance", () => {
		const first = snowCells(0, 80, 12)
		const later = snowCells(40, 80, 12)
		expect([...first.keys()].sort()).not.toEqual([...later.keys()].sort())
	})

	it("keeps every column key in range at extreme frames (positive modulo)", () => {
		// The drift term grows with the frame; a plain `%` would go negative
		// after ~13h of continuous animation and desync the key space.
		const width = 40
		const height = 12
		for (const frame of [10_000_000, 10_000_001, 123_456_789]) {
			for (const key of snowCells(frame, width, height).keys()) {
				const row = Math.floor(key / width)
				const col = key - row * width
				expect(col).toBeGreaterThanOrEqual(0)
				expect(col).toBeLessThan(width)
				expect(row).toBeGreaterThanOrEqual(0)
				expect(row).toBeLessThan(height)
			}
		}
	})
})

describe("overlaySnow", () => {
	it("replaces only blank cells and leaves text untouched", () => {
		const cells = new Map([
			[1 * 10 + 4, { glyph: "❄", color: "\x1b[38;5;253m" }],
			[1 * 10 + 7, { glyph: "❅", color: "\x1b[38;5;145m" }],
		])
		const line = "\x1b[36m│\x1b[39m ab cd \x1b[36m│\x1b[39m"
		const out = overlaySnow(line, cells, 1, 10)
		const plain = stripAnsi(out)
		// Blank cols 4 and 7 become flakes; text and borders stay untouched.
		expect(plain[4]).toBe("❄")
		expect(plain[7]).toBe("❅")
		expect(plain[2]).toBe("a")
		expect(plain[3]).toBe("b")
		expect(plain[5]).toBe("c")
		expect(plain[6]).toBe("d")
		expect(plain[0]).toBe("│")
		expect(plain[8]).toBe("│")
	})

	it("keeps the visible width unchanged", () => {
		const cells = new Map([[0 * 6 + 3, { glyph: "❄", color: "\x1b[38;5;253m" }]])
		const line = "   abc"
		expect(visibleWidth(overlaySnow(line, cells, 0, 6))).toBe(visibleWidth(line))
	})

	it("re-opens a span's color after a flake lands inside it", () => {
		// A folder name with a space inside the dim span: the flake must not
		// strip the dim styling for the rest of the span.
		const cells = new Map([[0 * 9 + 4, { glyph: "❄", color: "\x1b[38;5;253m" }]])
		const dim = "\x1b[2m"
		const line = `${dim}~/My Projects/foo${RST_FG}`
		const out = overlaySnow(line, cells, 0, 9)
		// After the flake, the span's dim color is re-emitted and the tail of
		// the path renders under it again.
		const flakeAt = out.indexOf("❄")
		expect(flakeAt).toBeGreaterThan(-1)
		expect(out.slice(flakeAt + 1)).toContain(`${RST_FG}${dim}Projects/foo`)
		// And the full line still contains the original text glyphs.
		expect(out).toContain("Projects/foo")
	})
})

describe("LogoHeader christmas rendering", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("renders snow into blank cells without breaking borders or widths", () => {
		// Pin the frame so snow placement does not depend on the wall clock.
		const header = new LogoHeader(createMockTheme(), { now: () => 0 })
		const lines = header.render(80)
		expect(lines.length).toBeGreaterThan(3)

		// Widths never overflow (pi-tui crashes on over-wide lines).
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80)

		// Box chrome intact.
		expect(stripAnsi(lines[0])[0]).toBe("┌")
		expect(stripAnsi(lines[0]).endsWith("┐")).toBe(true)
		expect(stripAnsi(lines.at(-1) ?? "")[0]).toBe("└")
		for (const line of lines.slice(1, -1)) {
			expect(stripAnsi(line)[0]).toBe("│")
			expect(stripAnsi(line).endsWith("│")).toBe(true)
		}

		// The Santa hat is there.
		expect(lines.some((line) => stripAnsi(line).includes("▄▄█████"))).toBe(true)

		// Snow actually falls: some blank cell carries a flake glyph.
		const snowCount = lines.flatMap((line) => [...stripAnsi(line)]).filter((ch) => UNIQUE_SNOW_GLYPHS.has(ch)).length
		expect(snowCount).toBeGreaterThan(0)
	})

	it("is deterministic for a fixed frame", () => {
		// Both headers share one frozen clock.
		const clock = { now: () => 12_000 }
		const a = new LogoHeader(createMockTheme(), clock).render(60)
		const b = new LogoHeader(createMockTheme(), clock).render(60)
		expect(a).toEqual(b)
	})

	it("rebuilds the frame on invalidate() as the clock moves, never on render alone", () => {
		let now = 0
		const header = new LogoHeader(createMockTheme(), { now: () => now })
		const before = header.render(80)
		expect(header.renderedHeight()).toBe(before.length)
		// Same instant: the frame has not moved.
		header.invalidate()
		expect(header.render(80)).toEqual(before)
		// Clock moved: the controller's invalidate() paints the new frame.
		now += 12 * LOGO_SNOW_INTERVAL_MS
		header.invalidate()
		const after = header.render(80)
		expect(after).not.toEqual(before)
		// A plain render never advances the frame.
		now += 12 * LOGO_SNOW_INTERVAL_MS
		expect(header.render(80)).toEqual(after)
	})

	it("renders without christmas effects when the gate is off", () => {
		process.env.KIMCHI_XMAS = "off"
		const header = new LogoHeader(createMockTheme())
		const lines = header.render(80)
		const snowCount = lines.flatMap((line) => [...stripAnsi(line)]).filter((ch) => UNIQUE_SNOW_GLYPHS.has(ch)).length
		expect(snowCount).toBe(0)
	})

	it("skips snow on lines with double-width glyphs (column tracking would drift)", () => {
		// An emoji folder makes the info line's code-point count differ from
		// its visible width — the overlay walker must leave that line untouched.
		getFolderMock.mockReturnValue("/pr🎁ject")
		let now = 0
		const header = new LogoHeader(createMockTheme(), { now: () => now })
		for (const frame of [0, 7, 23]) {
			now = frame * LOGO_SNOW_INTERVAL_MS
			header.invalidate()
			const lines = header.render(80)
			const emojiLines = lines.filter((line) => stripAnsi(line).includes("🎁"))
			expect(emojiLines.length).toBeGreaterThan(0)
			for (const line of emojiLines) {
				expect([...stripAnsi(line)].some((ch) => UNIQUE_SNOW_GLYPHS.has(ch))).toBe(false)
			}
			// Sanity: the folder with the emoji still renders.
			expect(lines.some((line) => stripAnsi(line).includes("/pr🎁ject"))).toBe(true)
		}
	})
})

describe("christmas + promo interop", () => {
	beforeEach(() => {
		process.env.KIMCHI_XMAS = "on"
	})

	afterEach(() => {
		delete process.env.KIMCHI_XMAS
	})

	it("renders snow and the promo together without either corrupting the other", () => {
		// Pin the frame: the snow overlay may replace interior spaces in the promo
		// sentence, so an unpinned frame makes this test time-of-day dependent.
		const header = new LogoHeader(createMockTheme(), {
			getPromo: () => ({
				label: "Remote workspaces:",
				lines: ["Run Kimchi in an isolated and secure virtual machine."],
			}),
			now: () => 0,
		})
		const lines = header.render(120)

		// The santa hat renders in the left cell...
		expect(lines.some((line) => stripAnsi(line).includes("▄▄█████"))).toBe(true)
		// ...the promo renders in the right cell, text intact (snow may land on
		// blanks around it, never on its glyphs)...
		expect(lines.some((line) => stripAnsi(line).includes("Remote workspaces:"))).toBe(true)
		expect(lines.some((line) => stripAnsi(line).includes("isolated and secure virtual machine."))).toBe(true)
		// ...and snow actually fell somewhere in the header.
		expect(lines.some((line) => [...stripAnsi(line)].some((ch) => ch === "❄" || ch === "❅"))).toBe(true)
		// No line exceeds the width (pi-tui fatal invariant).
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(120)
	})
})
