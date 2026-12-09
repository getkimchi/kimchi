import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RemoteWorkspaceBrowser } from "./remote-workspace-browser.js"
import { readWorkspacePreferences } from "./remote-workspace-prototype-preferences.js"

function makeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme
}
const tempDirs: string[] = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
	const done = vi.fn()
	const tui = { requestRender: vi.fn() }
	const preferencesFilePath = join(mkdtempSync(join(tmpdir(), "workspace-browser-test-")), "preferences.json")
	tempDirs.push(preferencesFilePath.slice(0, preferencesFilePath.lastIndexOf("/preferences.json")))
	const panel = new RemoteWorkspaceBrowser(makeTheme(), tui, done, preferencesFilePath)
	return { panel, done, tui, preferencesFilePath }
}
function text(panel: RemoteWorkspaceBrowser): string {
	return panel.render(150).join("\n")
}

describe("RemoteWorkspaceBrowser", () => {
	it("starts with every workspace on the All tab and displays branch/diff state", () => {
		const { panel } = setup()
		const rendered = text(panel)
		expect(rendered).toContain("[ All ]")
		expect(rendered).toContain("Fix flaky checkout tests")
		expect(rendered).toContain("fix/checkout-tests")
		expect(rendered).toContain("+187")
		expect(rendered).toContain("−32")
		expect(rendered).toMatch(/main\s+clean/)
		expect(rendered).toContain("Remote sessions")
		expect(rendered).toContain("+ New workspace")
	})

	it("aligns Session, Status, Branch, and Changes on one line per session", () => {
		const { panel } = setup()
		const rows = text(panel).split("\n")
		const header = rows.find((row) => row.includes("SESSION")) ?? ""
		const selectedRow = rows.find((line) => line.includes("Fix flaky checkout tests")) ?? ""
		expect(selectedRow).toContain("> Fix flaky checkout tests")
		expect(selectedRow).toContain("Running")
		expect(selectedRow).toContain("fix/checkout-tests")
		expect(selectedRow).toContain("+187 −32")
		expect(selectedRow).not.toContain("storefront-redesign")
		expect(rows.filter((row) => row.includes("Fix flaky checkout tests"))).toHaveLength(1)
		const plainHeader = stripTerminalSequences(header)
		const plainRow = stripTerminalSequences(selectedRow)
		expect(plainHeader.indexOf("STATUS")).toBe(plainRow.indexOf("Running"))
		expect(plainHeader.indexOf("BRANCH")).toBe(plainRow.indexOf("fix/checkout-tests"))
		expect(plainHeader.indexOf("CHANGES")).toBe(plainRow.indexOf("+187"))
	})

	it("offers a new Remote session with the n shortcut, separate from console workspace creation", () => {
		const { panel, done } = setup()
		expect(text(panel)).toContain("Start a new Remote session (n)")
		panel.handleInput("n")
		expect(done).toHaveBeenCalledWith("new-remote-session")
	})

	it("moves keyboard focus to Start a new Remote session and opens it with Enter", () => {
		const { panel, done } = setup()
		for (let index = 0; index < 5; index++) panel.handleInput("j")
		expect(text(panel)).toContain("> Start a new Remote session (n)")
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith("new-remote-session")
	})

	it("uses brighter muted text instead of dim for active statuses and controls", () => {
		const fg = vi.fn((_color: string, text: string) => text)
		const panel = new RemoteWorkspaceBrowser({ fg, bold: (text) => text }, { requestRender: vi.fn() }, vi.fn())
		const rendered = panel.render(120).join("\n")
		expect(rendered).toContain("SESSION")
		expect(fg).toHaveBeenCalledWith("muted", "Completed")
		expect(fg).toHaveBeenCalledWith("muted", "  + Start a new Remote session (n)")
		expect(fg).toHaveBeenCalledWith("muted", expect.stringContaining("sessions ·"))
	})

	it("filters sessions and template-name details by workspace tab", () => {
		const { panel } = setup()
		panel.handleInput("l")
		const rendered = text(panel)
		expect(rendered).toContain("storefront-redesign · team-frontend")
		expect(rendered).toContain("Fix flaky checkout tests")
		expect(rendered).not.toContain("Retry webhook delivery")
	})

	it("resumes the selected session with authoritative workspace/template references", () => {
		const { panel, done } = setup()
		panel.handleInput("l")
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({
			workspaceName: "storefront-redesign",
			templateName: "team-frontend",
			branch: "fix/checkout-tests",
		})
	})

	it("does not invent changes when checkout metadata is unavailable", () => {
		const { panel } = setup()
		panel.handleInput("j")
		panel.handleInput("j")
		expect(text(panel)).toContain("Read dependency audit")
		expect(text(panel)).not.toContain("checkout metadata")
		expect(text(panel)).toMatch(/Read dependency audit.*—.*—/)
	})

	it("refreshes diff status only on demand", () => {
		const { panel, tui } = setup()
		expect(text(panel)).not.toContain("Refreshed now")
		panel.handleInput("r")
		expect(text(panel)).toContain("Refreshed now")
		expect(tui.requestRender).toHaveBeenCalled()
	})

	it("lets the user pin the selected workspace as a reusable default", () => {
		const { panel, done, preferencesFilePath } = setup()
		panel.handleInput("l")
		panel.handleInput("p")
		expect(readWorkspacePreferences(preferencesFilePath)).toEqual({
			startLocation: "remote",
			defaultWorkspace: { workspaceName: "storefront-redesign", templateName: "team-frontend", pinned: true },
		})
		expect(done).toHaveBeenCalledWith({
			workspaceName: "storefront-redesign",
			templateName: "team-frontend",
			branch: "fix/checkout-tests",
		})
	})

	it("offers New workspace as the last tab and keeps the console route behind an explicit action", () => {
		const { panel, done } = setup()
		expect(text(panel)).not.toContain("app.kimchi.dev/workspaces")
		for (let index = 0; index < 3; index++) panel.handleInput("l")
		expect(text(panel)).toContain("Create or configure workspaces and templates")
		expect(text(panel)).toContain("Nothing opens without your confirmation")
		expect(done).not.toHaveBeenCalled()
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith("new-workspace")
	})

	it("keeps navigation, refresh, and Escape in one action area at the bottom", () => {
		const { panel, tui, done } = setup()
		const lines = panel.render(150)
		expect(lines.at(-3)).toContain("↑↓ select · ←→ workspaces · Enter open · n new session")
		expect(lines.at(-2)).toContain("r refresh · p make default · Esc close")
		panel.handleInput("r")
		expect(tui.requestRender).toHaveBeenCalled()
		done.mockClear()
		panel.handleInput("\x1b")
		expect(done).toHaveBeenCalledWith(undefined)
	})

	it.each([40, 60, 100])("keeps the simplified panel within %i columns", (width) => {
		const { panel } = setup()
		expect(panel.render(width).every((line) => visibleWidth(line) <= width)).toBe(true)
	})
})
