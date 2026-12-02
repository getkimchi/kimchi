import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Theme } from "@earendil-works/pi-coding-agent"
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
		expect(rendered).toContain("All (5)")
		expect(rendered).toContain("Fix flaky checkout tests")
		expect(rendered).toContain("fix/checkout-tests")
		expect(rendered).toContain("+187")
		expect(rendered).toContain("−32")
		expect(rendered).not.toContain("main · clean")
		expect(rendered).toContain("Remote Workspaces")
	})

	it("makes the session name the primary field on All instead of the workspace", () => {
		const { panel } = setup()
		const selectedRow = text(panel)
			.split("\n")
			.find((line) => line.includes("> [RUNNING]"))
		expect(selectedRow).toContain("> [RUNNING] Fix flaky checkout tests")
		expect(selectedRow).not.toContain("> storefront-redesign")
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
		expect(done).toHaveBeenCalledWith({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
	})

	it("does not invent changes when checkout metadata is unavailable", () => {
		const { panel } = setup()
		panel.handleInput("j")
		panel.handleInput("j")
		expect(text(panel)).toContain("Read dependency audit")
		expect(text(panel)).toContain("no checkout metadata")
		expect(text(panel)).toContain("—")
	})

	it("refreshes diff status only on demand", () => {
		const { panel, tui } = setup()
		expect(text(panel)).not.toContain("refreshed just now")
		panel.handleInput("r")
		expect(text(panel)).toContain("refreshed just now")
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
		expect(done).toHaveBeenCalledWith({ workspaceName: "storefront-redesign", templateName: "team-frontend" })
	})

	it("keeps session browsing free of workspace creation", () => {
		const { panel, done } = setup()
		panel.handleInput("c")
		expect(text(panel)).not.toContain("Create a Remote Workspace")
		expect(done).not.toHaveBeenCalled()
		panel.handleInput("q")
		expect(done).toHaveBeenCalledWith(undefined)
	})
})
