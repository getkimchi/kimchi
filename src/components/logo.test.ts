import type { Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	clearRemoteWorkspacePresentation,
	setEnvironmentSwitchOpen,
	setRemoteWorkspacePresentation,
} from "../extensions/remote-workspace-prototype-context.js"

const getVersionMock = vi.fn(() => "1.0.0-test")
const getFolderMock = vi.fn(() => "/project")
const getGitBranchMock = vi.fn(() => "main")

vi.mock("../utils.js", () => ({
	getVersion: () => getVersionMock(),
	getFolder: () => getFolderMock(),
	getGitBranch: () => getGitBranchMock(),
}))

const { LogoHeader } = await import("./logo.js")
const { buildCompactLogoLines, buildLogoLines, buildRemoteLabelLines, CLOUD_ART, REMOTE_ICON } = await import(
	"./logo-art.js"
)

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
		clearRemoteWorkspacePresentation()
		getVersionMock.mockReturnValue("1.0.0-test")
		getFolderMock.mockReturnValue("/project")
		getGitBranchMock.mockReturnValue("main")
	})

	afterEach(() => {
		clearRemoteWorkspacePresentation()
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
		expect(rightText).toContain("Kimchi special:")
		expect(rightText).toContain("secure, isolated remote workspace")
		expect(rightText).toContain("laptop is closed")
		expect(rightText).toContain("ctrl+e")
		expect(rightText).toContain("/remote")
		expect(rightText).toContain("network access")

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

	it("offers ctrl+e only while the environment can still be switched", () => {
		const theme = createMockTheme()
		const text = (): string => new LogoHeader(theme).render(140).slice(1, -1).map(stripAnsi).join(" ")
		setEnvironmentSwitchOpen(true)
		expect(text()).toContain("Press ctrl+e to switch this session to Remote")
		setEnvironmentSwitchOpen(false)
		expect(text()).not.toContain("ctrl+e")
		expect(text()).toContain("Type /remote to start a Remote session")
		setEnvironmentSwitchOpen(true)
	})

	it("offers the way back to local from a remote header", () => {
		const theme = createMockTheme()
		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		setEnvironmentSwitchOpen(true)
		const open = new LogoHeader(theme).render(140).slice(1, -1).map(stripAnsi).join(" ")
		expect(open).toContain("Press ctrl+e to switch back to local")
		setEnvironmentSwitchOpen(false)
		const closed = new LogoHeader(theme).render(140).slice(1, -1).map(stripAnsi).join(" ")
		expect(closed).not.toContain("ctrl+e")
		setEnvironmentSwitchOpen(true)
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
		expect(rightText).toContain("ctrl+e")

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
		expect(rightChars).toMatch(/w\s*o\s*r\s*k/i)
		expect(rightChars).toMatch(/c\s*t\s*r\s*l/i)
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

	it("uses accent color for borders and divider", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const lines = header.render(120)

		// Borders use accent ANSI
		for (const line of lines) {
			expect(line).toContain("\x1b[36m")
		}
	})

	it("shows a long blocked-Community notice instead of the template guidance", () => {
		const theme = createMockTheme()
		const header = new LogoHeader(theme, {
			getRightColumnNotice: () =>
				"You are using the Community tier. You can bring your own inference to the harness. To use Kimchi inference, upgrade to Coder.",
		})
		const lines = header.render(120)
		const rightText = lines.slice(1, -1).map(stripAnsi).join(" ")

		expect(rightText).toContain("Kimchi special:")
		expect(rightText).toContain("isolated remote workspace")
		expect(rightText).toContain("You are using the Community tier")
		expect(rightText).toContain("bring your own")
		expect(rightText).toContain("inference to the harness")
		expect(rightText).toContain("upgrade")
		expect(rightText).toContain("to Coder.")
		expect(rightText).not.toContain("Press ctrl+e")
	})

	describe("remote header line order", () => {
		function infoRows(): string[] {
			const header = new LogoHeader(createMockTheme())
			const rows = header.render(120).slice(1, -1).map(stripAnsi)
			return rows.filter((row) => /REMOTE ·|v1\.0\.0-test|feature\/checkout/.test(row))
		}
		const rowIndex = (rows: string[], needle: string) => rows.findIndex((row) => row.includes(needle))

		it("puts the REMOTE line above the directory line", () => {
			getFolderMock.mockReturnValue("/Users/someone/project")
			setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
			const rows = infoRows()
			expect(rowIndex(rows, "REMOTE · storefront-redesign")).toBeGreaterThanOrEqual(0)
			expect(rowIndex(rows, "REMOTE · storefront-redesign")).toBeLessThan(rowIndex(rows, "v1.0.0-test · /sandbox"))
		})

		it("shows the branch the session started from below the directory", () => {
			getGitBranchMock.mockReturnValue("some-local-branch")
			setRemoteWorkspacePresentation({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
				branch: "feature/checkout",
			})
			const rows = infoRows()
			expect(rowIndex(rows, "feature/checkout")).toBeGreaterThan(rowIndex(rows, "v1.0.0-test · /sandbox"))
			const text = new LogoHeader(createMockTheme()).render(120).map(stripAnsi).join(" ")
			expect(text).not.toContain("some-local-branch")
		})

		it("shows no branch line when none was picked, and never the local checkout's branch", () => {
			getGitBranchMock.mockReturnValue("some-local-branch")
			setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
			const text = new LogoHeader(createMockTheme()).render(120).map(stripAnsi).join(" ")
			expect(text).not.toContain("some-local-branch")
			expect(text).toContain("REMOTE · storefront-redesign")
		})

		it("shows the workspace home folder and no branch when the session did not clone a repo", () => {
			getGitBranchMock.mockReturnValue("some-local-branch")
			setRemoteWorkspacePresentation({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
				startsInHome: true,
			})
			const rows = infoRows()
			expect(rows.join(" ")).toContain("v1.0.0-test · ~")
			expect(rows.join(" ")).not.toContain("/sandbox")
			const text = new LogoHeader(createMockTheme()).render(120).map(stripAnsi).join(" ")
			expect(text).not.toContain("some-local-branch")
		})

		it("shows the Remote session's master branch as main", () => {
			setRemoteWorkspacePresentation({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
				branch: "master",
			})
			const text = new LogoHeader(createMockTheme()).render(120).map(stripAnsi).join(" ")
			expect(text).not.toContain("master")
			expect(text).toMatch(/\bmain\b/)
		})

		it("leaves the local header's branch exactly as git reports it", () => {
			getGitBranchMock.mockReturnValue("master")
			const text = new LogoHeader(createMockTheme()).render(120).map(stripAnsi).join(" ")
			expect(text).toContain("master")
		})

		it("keeps the local header as version and folder, then branch", () => {
			getFolderMock.mockReturnValue("/Users/someone/project")
			getGitBranchMock.mockReturnValue("main")
			const header = new LogoHeader(createMockTheme())
			const rows = header.render(120).slice(1, -1).map(stripAnsi)
			expect(rowIndex(rows, "v1.0.0-test · /Users/someone/project")).toBeLessThan(rowIndex(rows, "main"))
			expect(rows.join(" ")).not.toContain("REMOTE")
		})
	})

	it("shows only the remote workspace label and path below the logo with usage tips on the right", () => {
		getFolderMock.mockReturnValue("/Users/someone/Documents/vibe/workspace-improvements")
		getGitBranchMock.mockReturnValue("workspace-improvements")
		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		const theme = createMockTheme()
		const header = new LogoHeader(theme)
		const text = header.render(120).map(stripAnsi).join(" ")

		expect(text).toContain("v1.0.0-test · /sandbox")
		expect(text).toContain("REMOTE · storefront-redesign")
		expect(text).toContain(CLOUD_ART[1])
		expect(text).not.toContain("template: team-frontend")
		expect(text).not.toContain("workspace-improvements")
		expect(text).toContain("Using this workspace:")
		expect(text).toContain("Run builds, tests, and agents in this cloud VM")
		expect(text).toContain("Inspect ongoing sessions, branch state, and uncommitted")
		expect(text).toContain("changes in this cloud VM")
		expect(text).not.toContain("Reconnect over SSH")
		expect(text).not.toContain("open the Web IDE")
		expect(text).not.toContain("Connected to Remote Workspace")
	})

	describe("cloud icon next to the REMOTE label", () => {
		const remote = () =>
			setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		const rowsOf = (width: number) => new LogoHeader(createMockTheme()).render(width).map(stripAnsi)

		it("draws a three-row cloud with REMOTE on its middle row, to the right of the cloud", () => {
			remote()
			const rows = rowsOf(140)
			const cloudRows = CLOUD_ART.map((art) => rows.findIndex((row) => row.includes(art.trim())))
			expect(cloudRows.every((index) => index >= 0)).toBe(true)
			// consecutive rows, and REMOTE shares the middle one: vertically centred on the cloud
			expect(cloudRows[1]).toBe(cloudRows[0] + 1)
			expect(cloudRows[2]).toBe(cloudRows[1] + 1)
			const remoteRow = rows.findIndex((row) => row.includes("REMOTE · storefront-redesign"))
			expect(remoteRow).toBe(cloudRows[1])
			expect(rows[remoteRow]).toMatch(/▄███████▄ {2}REMOTE · storefront-redesign/)
		})

		it("lines the three cloud rows up in the rendered header", () => {
			remote()
			const rows = rowsOf(140)
			// Each art row's first drawn character sits at (row start + its own indent), so the cloud is
			// aligned exactly when the row-start column is the same for all three rows.
			const startColumn = (art: string) => {
				const row = rows.find((r) => r.includes(art.trim())) ?? ""
				return row.indexOf(art.trim()) - (art.length - art.trimStart().length)
			}
			const columns = new Set(CLOUD_ART.map(startColumn))
			expect(columns.size).toBe(1)
		})

		it("has equal-width rows, so each centred line stays aligned", () => {
			const lines = buildRemoteLabelLines("REMOTE · storefront-redesign", "")
			expect(lines).toHaveLength(CLOUD_ART.length)
			const widths = new Set(lines.map((line) => visibleWidth(line)))
			expect(widths.size).toBe(1)
		})

		it("falls back to the small one-column glyph when there is no room for the block cloud", () => {
			const lines = buildRemoteLabelLines("REMOTE · storefront-redesign", "", 20)
			expect(lines).toHaveLength(1)
			expect(stripAnsi(lines[0] ?? "")).toBe(`${REMOTE_ICON} REMOTE · storefront-redesign`)
			expect(visibleWidth(REMOTE_ICON)).toBe(1)
			expect(REMOTE_ICON).not.toBe("\u2601\uFE0F")
		})

		it("keeps every header line within the width, wide or narrow", () => {
			remote()
			for (const width of [140, 120, 100, 80, 60, 45]) {
				for (const line of new LogoHeader(createMockTheme()).render(width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width)
				}
			}
		})

		it("appears only on the remote header, never the local one", () => {
			const text = rowsOf(140).join("\n")
			expect(text).not.toContain("☁")
			expect(text).not.toContain(CLOUD_ART[1])
		})

		it("also shows when the session started in the workspace home folder", () => {
			setRemoteWorkspacePresentation({
				workspaceName: "storefront-redesign",
				templateName: "team-frontend",
				startsInHome: true,
			})
			const text = rowsOf(140).join("\n")
			expect(text).toContain("REMOTE · storefront-redesign")
			expect(text).toContain(CLOUD_ART[1])
		})
	})

	it("does not add the cloud antenna anywhere to the logo, including remote", () => {
		const theme = createMockTheme()
		expect(buildLogoLines(theme)[0]).not.toContain("☁")
		expect(buildCompactLogoLines(theme)[0]).not.toContain("☁")

		setRemoteWorkspacePresentation({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
		expect(buildLogoLines(theme)[0]).not.toContain("☁")
		expect(buildCompactLogoLines(theme)[0]).not.toContain("☁")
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
