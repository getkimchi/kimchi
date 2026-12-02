import type { Theme } from "@earendil-works/pi-coding-agent"
import { describe, expect, it, vi } from "vitest"
import { RemoteWorkspaceBrowser } from "./remote-workspace-browser.js"

function makeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme
}
function setup() {
	const done = vi.fn()
	const tui = { requestRender: vi.fn() }
	const panel = new RemoteWorkspaceBrowser(makeTheme(), tui, done)
	return { panel, done, tui }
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
		expect(rendered).toContain("clean")
	})

	it("makes the session name the primary field on All instead of the workspace", () => {
		const { panel } = setup()
		const selectedRow = text(panel)
			.split("\n")
			.find((line) => line.startsWith("> "))
		expect(selectedRow).toContain("> Fix flaky checkout tests")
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

	it("keeps session browsing free of workspace creation", () => {
		const { panel, done } = setup()
		panel.handleInput("c")
		expect(text(panel)).not.toContain("Create a Remote Workspace")
		expect(done).not.toHaveBeenCalled()
		panel.handleInput("q")
		expect(done).toHaveBeenCalledWith(undefined)
	})
})
