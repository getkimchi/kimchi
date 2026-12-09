import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ACCOUNT_PATH_ENV } from "./remote-workspace-prototype-account.js"
import {
	isGitHubConnected,
	markGitHubDisconnected,
	resetWorkspaceConnections,
} from "./remote-workspace-prototype-connections.js"
import { WorkspacesPicker } from "./workspaces-picker.js"

function makeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme
}

describe("WorkspacesPicker", () => {
	let dir: string
	beforeEach(() => resetWorkspaceConnections())
	afterEach(() => {
		vi.unstubAllEnvs()
		if (dir) rmSync(dir, { recursive: true, force: true })
		resetWorkspaceConnections()
	})

	function stubAccount(state: "one" | "many" | "none"): void {
		dir = mkdtempSync(join(tmpdir(), "ws-picker-"))
		writeFileSync(join(dir, "account.json"), JSON.stringify({ workspaces: state }))
		vi.stubEnv(ACCOUNT_PATH_ENV, join(dir, "account.json"))
	}

	function setup(opts?: {
		currentWorkspaceName?: string
		confirmSwitch?: boolean
		initialEdit?: { workspaceName: string; templateName: string }
	}) {
		stubAccount("many")
		const done = vi.fn()
		const tui = { requestRender: vi.fn() }
		const panel = new WorkspacesPicker(makeTheme(), tui, done, opts)
		return { panel, done, tui }
	}

	function plain(panel: WorkspacesPicker): string {
		return stripTerminalSequences(panel.render(100).join("\n"))
	}

	it("renders title, search, + New, Switch, Edit — without sessions", () => {
		const { panel } = setup({ currentWorkspaceName: "payments-api" })
		const text = plain(panel)
		expect(text).toContain("Workspaces")
		expect(text).toContain("Type to search workspaces...")
		expect(text).toContain("+ New workspace...")
		expect(text).toContain("storefront-redesign")
		expect(text).toContain("Switch to workspace")
		expect(text).toContain("Edit")
		expect(text).toContain("payments-api")
		expect(text).toContain("current")
		expect(text).not.toContain("Fix flaky checkout tests")
		expect(text).not.toContain("Start new session")
		expect(text).toContain("↑/↓")
		expect(text).toContain("esc")
	})

	it("selects + New workspace with Enter from the first row", () => {
		const { panel, done } = setup()
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({ action: "new-workspace" })
	})

	it("filters workspaces as you type", () => {
		const { panel } = setup()
		panel.handleInput("pay")
		const text = plain(panel)
		expect(text).toContain("payments-api")
		expect(text).not.toContain("storefront-redesign")
		expect(text).toContain("Edit")
	})

	it("asks y/n before switching when confirmSwitch is set", () => {
		const { panel, done, tui } = setup({ confirmSwitch: true, currentWorkspaceName: "payments-api" })
		panel.handleInput("\x1b[B") // storefront header
		panel.handleInput("\x1b[B") // Switch
		panel.handleInput("\r")
		expect(done).not.toHaveBeenCalled()
		expect(plain(panel)).toContain("Starts a new conversation")
		expect(tui.requestRender).toHaveBeenCalled()
		panel.handleInput("y")
		expect(done).toHaveBeenCalledWith({
			action: "switch",
			workspace: { workspaceName: "storefront-redesign", templateName: "team-frontend" },
		})
	})

	it("cancels the switch confirm with n", () => {
		const { panel, done } = setup({ confirmSwitch: true, currentWorkspaceName: "payments-api" })
		panel.handleInput("\x1b[B")
		panel.handleInput("\x1b[B")
		panel.handleInput("\r")
		panel.handleInput("n")
		expect(done).not.toHaveBeenCalled()
		expect(plain(panel)).not.toContain("Starts a new conversation")
	})

	it("opens Edit and shows GitHub connection status", () => {
		const { panel, done } = setup()
		panel.handleInput("\x1b[B") // header
		panel.handleInput("\x1b[B") // switch
		panel.handleInput("\x1b[B") // edit
		panel.handleInput("\r")
		expect(done).not.toHaveBeenCalled()
		const text = plain(panel)
		expect(text).toContain("Edit workspace")
		expect(text).toContain("storefront-redesign")
		expect(text).toContain("Connections")
		expect(text).toContain("GitHub")
		expect(text).toContain("connected")
		expect(text).toContain("acme")
		expect(text).not.toContain("Connect GitHub")
	})

	it("offers Connect GitHub when the workspace is not connected", () => {
		markGitHubDisconnected("payments-api")
		const { panel, done } = setup({
			initialEdit: { workspaceName: "payments-api", templateName: "team-backend" },
		})
		const text = plain(panel)
		expect(text).toContain("Edit workspace")
		expect(text).toContain("not connected")
		expect(text).toContain("Connect GitHub...")
		panel.handleInput("\x1b[B") // GitLab row
		panel.handleInput("\x1b[B") // Connect GitHub
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({
			action: "connect-github",
			workspace: { workspaceName: "payments-api", templateName: "team-backend" },
		})
		expect(isGitHubConnected("payments-api")).toBe(false)
	})

	it("returns to the list from Edit with Escape", () => {
		const { panel, done } = setup({
			initialEdit: { workspaceName: "storefront-redesign", templateName: "team-frontend" },
		})
		panel.handleInput("\x1b")
		expect(done).not.toHaveBeenCalled()
		expect(plain(panel)).toContain("Workspaces")
		expect(plain(panel)).toContain("Type to search workspaces...")
	})

	it("closes on Escape from the list", () => {
		const { panel, done } = setup()
		panel.handleInput("\x1b")
		expect(done).toHaveBeenCalledWith(undefined)
	})
})
