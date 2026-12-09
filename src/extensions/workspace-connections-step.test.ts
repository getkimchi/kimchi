import type { Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	isGitHubConnected,
	isGitLabConnected,
	resetWorkspaceConnections,
} from "./remote-workspace-prototype-connections.js"
import { GIT_AUTH_URL, WorkspaceConnectionsStep } from "./workspace-connections-step.js"

function makeTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as Theme
}

describe("WorkspaceConnectionsStep", () => {
	beforeEach(() => resetWorkspaceConnections())
	afterEach(() => resetWorkspaceConnections())

	it("shows GitHub and GitLab as not connected and Continue", () => {
		const done = vi.fn()
		const panel = new WorkspaceConnectionsStep(
			makeTheme(),
			{ requestRender: vi.fn() },
			"new-ws",
			{ openBrowser: vi.fn(), wait: vi.fn() },
			done,
		)
		const text = stripTerminalSequences(panel.render(100).join("\n"))
		expect(text).toContain("Connections")
		expect(text).toContain("GitHub")
		expect(text).toContain("GitLab")
		expect(text).toContain("not connected")
		expect(text).toContain("Continue")
		expect(text).toContain("Enter opens OAuth")
	})

	it("Enter on GitHub opens OAuth and marks connected when the user returns", async () => {
		const openBrowser = vi.fn(async () => undefined)
		const wait = vi.fn(async () => undefined)
		const done = vi.fn()
		const tui = { requestRender: vi.fn() }
		const panel = new WorkspaceConnectionsStep(
			makeTheme(),
			tui,
			"new-ws",
			{ openBrowser, wait },
			done,
		)
		panel.handleInput("\r") // GitHub
		await vi.waitFor(() => expect(openBrowser).toHaveBeenCalledWith(GIT_AUTH_URL))
		await vi.waitFor(() => expect(isGitHubConnected("new-ws")).toBe(true))
		const text = stripTerminalSequences(panel.render(100).join("\n"))
		expect(text).toContain("connected")
		expect(text).toContain("GitHub connected")
		expect(done).not.toHaveBeenCalled()
	})

	it("Enter on GitLab opens GitLab OAuth and marks connected", async () => {
		const openBrowser = vi.fn(async () => undefined)
		const wait = vi.fn(async () => undefined)
		const panel = new WorkspaceConnectionsStep(
			makeTheme(),
			{ requestRender: vi.fn() },
			"new-ws",
			{ openBrowser, wait },
			vi.fn(),
		)
		panel.handleInput("\x1b[B") // GitLab
		panel.handleInput("\r")
		await vi.waitFor(() =>
			expect(openBrowser).toHaveBeenCalledWith("https://gitlab.com/oauth/authorize?client_id=prototype"),
		)
		await vi.waitFor(() => expect(isGitLabConnected("new-ws")).toBe(true))
	})

	it("Continue finishes with connected ids", async () => {
		const done = vi.fn()
		const panel = new WorkspaceConnectionsStep(
			makeTheme(),
			{ requestRender: vi.fn() },
			"new-ws",
			{
				openBrowser: vi.fn(async () => undefined),
				wait: vi.fn(async () => undefined),
			},
			done,
		)
		panel.handleInput("\r") // connect GitHub
		await vi.waitFor(() => expect(isGitHubConnected("new-ws")).toBe(true))
		panel.handleInput("\x1b[B") // GitLab
		panel.handleInput("\x1b[B") // Continue
		panel.handleInput("\r")
		expect(done).toHaveBeenCalledWith({ action: "continue", connectionIds: ["github"] })
	})
})
