import type { Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HeaderPromo } from "./logo.js"

const getVersionMock = vi.fn(() => "1.0.0-test")
const getFolderMock = vi.fn(() => "/project")
const getGitBranchMock = vi.fn(() => "main")

vi.mock("../utils.js", () => ({
	getVersion: () => getVersionMock(),
	getFolder: () => getFolderMock(),
	getGitBranch: () => getGitBranchMock(),
}))

const { LogoHeader } = await import("./logo.js")

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape stripping in test assertions
const ANSI_ESCAPE = /\x1b\[[\d;]*m/g
const stripAnsi = (s: string): string => s.replace(ANSI_ESCAPE, "")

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

describe("LogoHeader", () => {
	beforeEach(() => {
		getVersionMock.mockReturnValue("1.0.0-test")
		getFolderMock.mockReturnValue("/project")
		getGitBranchMock.mockReturnValue("main")
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	it("renders a bordered two-column layout at width 120", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// First and last lines are borders
		expect(stripAnsi(lines[0])).toMatch(/^┌─+┐$/)
		expect(stripAnsi(lines[lines.length - 1])).toMatch(/^└─+┘$/)

		// Every content line contains the vertical divider
		for (let i = 1; i < lines.length - 1; i++) {
			expect(stripAnsi(lines[i])).toContain("│")
		}

		// Contains logo lines in the left column
		const logoRows = lines.slice(1, -1).filter((l) => stripAnsi(l).includes("█"))
		expect(logoRows.length).toBeGreaterThanOrEqual(3)

		// Version and folder appear on one info line, branch on a separate line
		const infoLineWithVersion = lines
			.slice(1, -1)
			.find((l) => stripAnsi(l).includes("v1.0.0-test") && stripAnsi(l).includes("/project"))
		expect(infoLineWithVersion).toBeDefined()
		const infoLineWithBranch = lines.slice(1, -1).find((l) => stripAnsi(l).includes("main"))
		expect(infoLineWithBranch).toBeDefined()

		// Box should be taller due to generous vertical padding and two info lines
		expect(lines.length).toBeGreaterThan(11)

		// Contains right column content
		const rightText = lines.slice(1, -1).map(stripAnsi).join(" ")
		expect(rightText).toContain("Kimchi's special:")
		expect(rightText).toContain("/ferment <objective>")
		expect(rightText).toContain("PR")
		expect(rightText).not.toContain("/ferment exit")

		// Contains a horizontal rule in the right column
		const hrRow = lines.slice(1, -1).find((l) => {
			const stripped = stripAnsi(l)
			return stripped.includes("──")
		})
		expect(hrRow).toBeDefined()

		// No content line exceeds the requested width
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(120)
		}
	})

	it("wraps right column text at width 60", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(60)

		// Should still be a bordered box
		expect(stripAnsi(lines[0])).toMatch(/^┌─+┐$/)
		expect(stripAnsi(lines[lines.length - 1])).toMatch(/^└─+┘$/)

		// Right column text wraps, so total height should be taller than logo + version
		expect(lines.length).toBeGreaterThan(8)

		const rightText = lines.slice(1, -1).map(stripAnsi).join(" ")
		expect(rightText).toContain("Kimchi")
		expect(rightText).toContain("special")
		expect(rightText).toContain("ferment")
		expect(rightText).toContain("PR")
		expect(rightText).not.toContain("/ferment exit")

		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(60)
		}
	})

	it("degrades gracefully at narrow width 45", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(45)

		// Still has borders and dividers
		expect(stripAnsi(lines[0])).toMatch(/^┌─+┐$/)
		expect(stripAnsi(lines[lines.length - 1])).toMatch(/^└─+┘$/)

		// Right column content wraps aggressively but remains present.
		const rightChars = stripAnsi(lines.slice(1, -1).join(""))
		expect(rightChars).toMatch(/K/i)
		expect(rightChars).toMatch(/s\s*p\s*e\s*c/i)
		expect(rightChars).toMatch(/f\s*e\s*r\s*m/i)
		expect(rightChars).toMatch(/P\s*R/i)
		const contentRows = lines.slice(1, -1)
		const rowsWithRightContent = contentRows.filter((l) => {
			const stripped = stripAnsi(l)
			return /│[^│]+│/.test(stripped)
		})
		expect(rowsWithRightContent.length).toBeGreaterThan(5)

		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(45)
		}
	})

	it("uses accent color for borders, divider, and highlighted commands", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// Borders use accent ANSI
		for (const line of lines) {
			expect(line).toContain("\x1b[36m")
		}

		// Highlighted commands use theme.fg("accent", ...) which wraps with accent + reset
		const rightSection = lines.slice(1, -1).join("\n")
		expect(rightSection).toContain("\x1b[36m/ferment <objective>\x1b[0m")
		expect(rightSection).not.toContain("/ferment exit")
	})

	it("shows a long blocked-Community notice instead of the secondary ferment tip", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, {
			getRightColumnNotice: () =>
				"You are using the Community tier. You can bring your own inference to the harness. To use Kimchi inference, upgrade to Coder.",
		})
		const lines = header.render(120)
		const rightText = lines.slice(1, -1).map(stripAnsi).join(" ")

		expect(rightText).toContain("Kimchi's special:")
		expect(rightText).toContain("/ferment")
		expect(rightText).toContain("You are using the Community tier")
		expect(rightText).toContain("bring your own")
		expect(rightText).toContain("inference to the harness")
		expect(rightText).toContain("upgrade")
		expect(rightText).toContain("to Coder.")
		expect(rightText).not.toContain("ferment exit")
	})

	it("centers the logo and info lines vertically as a unit", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		const contentHeight = lines.length - 2 // excluding borders

		// Find logo rows
		const logoIndices: number[] = []
		for (let i = 1; i < lines.length - 1; i++) {
			if (stripAnsi(lines[i]).includes("█")) {
				logoIndices.push(i)
			}
		}
		expect(logoIndices.length).toBeGreaterThanOrEqual(3)

		// Find info rows (version/folder line and branch line)
		const infoIndex1 = lines.findIndex((l) => stripAnsi(l).includes("v1.0.0-test") && stripAnsi(l).includes("/project"))
		const infoIndex2 = lines.findIndex((l) => stripAnsi(l).includes("main"))
		expect(infoIndex1).toBeGreaterThan(0)
		expect(infoIndex2).toBeGreaterThan(0)

		const logoTop = logoIndices[0] - 1
		const lastInfoRow = infoIndex2 - 1

		// There should be a gap between logo bottom and first info row
		const logoBottom = logoIndices[logoIndices.length - 1] - 1
		expect(infoIndex1 - 1).toBeGreaterThan(logoBottom)

		// The unit (logo through last info row) should be vertically centered
		const unitCenter = (logoTop + lastInfoRow) / 2
		const contentCenter = (contentHeight - 1) / 2
		expect(Math.abs(unitCenter - contentCenter)).toBeLessThanOrEqual(1)
	})

	it("centers the logo and info lines horizontally within the left column", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// Find the version/folder info row
		const infoIndex = lines.findIndex((l) => stripAnsi(l).includes("v1.0.0-test") && stripAnsi(l).includes("/project"))
		expect(infoIndex).toBeGreaterThan(0)

		// Strip ANSI and split by the vertical divider character
		const strippedInfo = stripAnsi(lines[infoIndex])
		const parts = strippedInfo.split("│")
		// parts[1] is the left column content area
		const leftCol = parts[1]
		expect(leftCol).toBeDefined()

		// The info text should not start at the very first position of the left column
		// (it should be centered with some leading padding)
		const infoStart = leftCol.indexOf("v1.0.0-test")
		expect(infoStart).toBeGreaterThan(1)

		// The info text should also not end at the very last position
		// (it should have trailing padding for centering)
		const infoEnd = leftCol.lastIndexOf("/project") + "/project".length
		expect(infoEnd).toBeLessThan(leftCol.length - 1)

		// A logo row should have the same total left column width as the info row
		const logoRow = lines.findIndex((l) => stripAnsi(l).includes("█"))
		const strippedLogo = stripAnsi(lines[logoRow])
		const logoParts = strippedLogo.split("│")
		expect(logoParts[1].length).toBe(leftCol.length)
	})

	it("does not exceed width with a very long branch name", () => {
		getGitBranchMock.mockReturnValue("fix-logo-aaaaaaaaaa-adasda-very-long-branch-name-goes-on-and-on")
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(120)
		}
	})

	it("keeps left column width stable regardless of info line length", () => {
		const themeShort = createMockTheme()
		const headerShort = new LogoHeader(themeShort)
		const linesShort = headerShort.render(120)

		getGitBranchMock.mockReturnValue("fix-logo-aaaaaaaaaa-adasda-very-long-branch-name-goes-on-and-on")
		const themeLong = createMockTheme()
		const headerLong = new LogoHeader(themeLong)
		const linesLong = headerLong.render(120)

		// Extract left column width from a logo row in both renders
		const getLeftColWidth = (lines: string[]): number => {
			const logoRow = lines.find((l) => stripAnsi(l).includes("█"))
			expect(logoRow).toBeDefined()
			if (!logoRow) return 0
			const parts = stripAnsi(logoRow).split("│")
			return parts[1]?.length ?? 0
		}

		expect(getLeftColWidth(linesShort)).toBe(getLeftColWidth(linesLong))
	})

	it("truncates the branch line with ellipsis when branch name is too long", () => {
		getGitBranchMock.mockReturnValue("fix-logo-aaaaaaaaaa-adasda-very-long-branch-name-goes-on-and-on")
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// Find the branch line
		const branchLine = lines.slice(1, -1).find((l) => stripAnsi(l).includes("fix-logo"))
		expect(branchLine).toBeDefined()
		if (branchLine) {
			expect(stripAnsi(branchLine)).toContain("...")
		}
	})

	it("truncates the version/folder line with ellipsis when folder path is too long", () => {
		getFolderMock.mockReturnValue("/very/long/path/to/the/project/directory/that/keeps/going")
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// Find the version/folder line
		const folderLine = lines
			.slice(1, -1)
			.find((l) => stripAnsi(l).includes("v1.0.0-test") && stripAnsi(l).includes("/very"))
		expect(folderLine).toBeDefined()
		if (folderLine) {
			expect(stripAnsi(folderLine)).toContain("...")
		}
	})

	it("shows branch on its own line below version and folder", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		const versionIdx = lines.findIndex((l) => stripAnsi(l).includes("v1.0.0-test") && stripAnsi(l).includes("/project"))
		const branchIdx = lines.findIndex((l) => stripAnsi(l).includes("main"))
		expect(versionIdx).toBeGreaterThan(0)
		expect(branchIdx).toBeGreaterThan(0)
		expect(branchIdx).toBeGreaterThan(versionIdx)
	})
})

describe("LogoHeader with a promo", () => {
	const LOCAL_PROMO = (theme: Theme): HeaderPromo => ({
		label: "Remote workspaces:",
		lines: [
			`Use ${theme.fg("accent", "/remote-workspaces")} and run Kimchi in an isolated and secure virtual machine. The agent keeps working even if you close your laptop.`,
		],
	})
	const SANDBOX_PROMO: HeaderPromo = {
		lines: ["You're in a remote workspace. The agent keeps working even if you close your laptop."],
		secondary: "If you're missing any dependencies, ask Kimchi to install them.",
	}

	/** Right-cell text of each body row, trimmed; empty rows dropped. */
	function rightCells(lines: string[]): string[] {
		return lines
			.slice(1, -1)
			.map((l) => stripAnsi(l).split("│")[2]?.trim() ?? "")
			.filter((c) => c.length > 0)
	}

	it("replaces the Ferment tips with the local promo and no rule when nothing goes under it", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, { getPromo: LOCAL_PROMO })
		const lines = header.render(120)
		const cells = rightCells(lines)
		const text = cells.join(" ")

		expect(cells[0]).toBe("Remote workspaces:")
		expect(text).toContain("/remote-workspaces")
		expect(text).toContain("close your laptop.")
		expect(text).not.toContain("ferment")
		expect(text).not.toContain("Kimchi's special")
		expect(cells.some((c) => /^─+$/.test(c))).toBe(false)
		expect(lines.slice(1, -1).join("\n")).toContain("\x1b[36m/remote-workspaces\x1b[0m")
	})

	it("shows the sandbox promo without a label and its secondary line under the rule", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, { getPromo: () => SANDBOX_PROMO })
		const cells = rightCells(header.render(120))

		expect(cells[0]).toMatch(/^You're in a remote workspace\./)
		const rule = cells.findIndex((c) => /^─+$/.test(c))
		expect(rule).toBeGreaterThan(0)
		expect(cells.slice(rule + 1).join(" ")).toBe("If you're missing any dependencies, ask Kimchi to install them.")
	})

	it("lets the community notice replace the promo's secondary line", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, {
			getPromo: () => SANDBOX_PROMO,
			getRightColumnNotice: () => "You are using the Community tier.",
		})
		const text = rightCells(header.render(120)).join(" ")
		expect(text).toContain("You are using the Community tier.")
		expect(text).not.toContain("missing any dependencies")
	})

	it("adds the rule and the community notice under a promo without a secondary line", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, {
			getPromo: LOCAL_PROMO,
			getRightColumnNotice: () => "You are using the Community tier.",
		})
		const cells = rightCells(header.render(120))
		const rule = cells.findIndex((c) => /^─+$/.test(c))
		expect(rule).toBeGreaterThan(0)
		expect(cells.slice(rule + 1).join(" ")).toBe("You are using the Community tier.")
	})

	it("keeps the Ferment tips when the promo getter returns undefined", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, { getPromo: () => undefined })
		const text = rightCells(header.render(120)).join(" ")
		expect(text).toContain("Kimchi's special:")
		expect(text).toContain("/ferment <objective>")
		expect(text).toContain("Ferment opens a PR")
	})

	it("passes the theme to the promo getter", () => {
		const theme = createMockTheme()
		const getPromo = vi.fn(() => SANDBOX_PROMO)
		new LogoHeader(theme, { getPromo }).render(120)
		expect(getPromo).toHaveBeenCalledWith(theme)
	})

	it.each([45, 60, 120])("wraps the promo inside the box at width %i", (width) => {
		const theme = createMockTheme()
		for (const getPromo of [LOCAL_PROMO, () => SANDBOX_PROMO]) {
			const lines = new LogoHeader(theme, { getPromo }).render(width)
			expect(stripAnsi(lines[0])).toMatch(/^┌─+┐$/)
			expect(stripAnsi(lines[lines.length - 1])).toMatch(/^└─+┘$/)
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width)
			const text = rightCells(lines).join(" ")
			expect(text.replace(/\s+/g, "")).toContain("closeyourlaptop.")
		}
	})
})
