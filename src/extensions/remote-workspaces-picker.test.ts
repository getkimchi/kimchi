import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV } from "./remote-workspace-prototype-account.js"
import { RemoteWorkspacesPicker } from "./remote-workspaces-picker.js"

function makeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme
}

describe("RemoteWorkspacesPicker", () => {
	let dir: string
	afterEach(() => {
		vi.unstubAllEnvs()
		if (dir) rmSync(dir, { recursive: true, force: true })
	})

	function stubAccount(state: "one" | "many" | "none"): void {
		dir = mkdtempSync(join(tmpdir(), "rws-picker-"))
		writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: state }))
		vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
	}

	function setup(opts?: { currentWorkspaceName?: string }) {
		stubAccount("many")
		const done = vi.fn()
		const tui = { requestRender: vi.fn() }
		const panel = new RemoteWorkspacesPicker(makeTheme(), tui, done, opts)
		return { panel, done, tui }
	}

	function plain(panel: RemoteWorkspacesPicker): string {
		return stripTerminalSequences(panel.render(100).join("\n"))
	}

	it("is titled Remote Workspaces and says Enter connects", () => {
		const { panel } = setup({ currentWorkspaceName: "payments-api" })
		const text = plain(panel)
		expect(text).toContain("Remote Workspaces")
		expect(text).toContain("Enter connects you to a workspace")
		expect(text).toContain("+ New workspace")
		expect(text).toContain("storefront-redesign")
		expect(text).toContain("payments-api")
		expect(text).toContain("current")
		expect(text).not.toContain("Fix flaky checkout tests")
		expect(text).not.toContain("CPU")
		expect(text).not.toContain("SESSION")
		expect(text).toContain("Enter connects")
	})

	it("connects on Enter for a workspace row", () => {
		const { panel, done } = setup()
		panel.handleInput("\x1b[B") // first workspace
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({
			action: "connect",
			workspace: { workspaceName: "storefront-redesign", templateName: "team-frontend" },
		})
	})

	it("starts new workspace from the first row", () => {
		const { panel, done } = setup()
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({ action: "new-workspace" })
	})

	it("shows an empty state when the account has no workspaces", () => {
		stubAccount("none")
		const done = vi.fn()
		const panel = new RemoteWorkspacesPicker(makeTheme(), { requestRender: vi.fn() }, done)
		const text = stripTerminalSequences(panel.render(100).join("\n"))
		expect(text).toContain("You don’t have any Remote workspaces yet.")
		expect(text).toContain("Create your first workspace to get started.")
		expect(text).toContain("+ New workspace")
		expect(text).not.toContain("storefront-redesign")
		expect(text).not.toContain("Enter connects you to a workspace")
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({ action: "new-workspace" })
	})
})
