import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	connectedConnectionIds,
	connectionsFor,
	isGitHubConnected,
	isGitLabConnected,
	markGitHubConnected,
	markGitHubDisconnected,
	markGitLabConnected,
	resetWorkspaceConnections,
} from "./remote-workspace-prototype-connections.js"

describe("prototype workspace connections", () => {
	beforeEach(() => resetWorkspaceConnections())
	afterEach(() => resetWorkspaceConnections())

	it("defaults storefront GitHub connected and payments-api disconnected", () => {
		expect(connectionsFor("storefront-redesign")).toEqual([
			{ id: "github", label: "GitHub", connected: true, account: "acme" },
			{ id: "gitlab", label: "GitLab", connected: false },
		])
		expect(isGitHubConnected("payments-api")).toBe(false)
		expect(isGitLabConnected("payments-api")).toBe(false)
		expect(connectionsFor("payments-api")[0]).toMatchObject({ connected: false })
	})

	it("marks GitHub and GitLab connected after OAuth", () => {
		markGitHubDisconnected("payments-api")
		markGitHubConnected("payments-api", "szilveszter")
		markGitLabConnected("payments-api", "szilveszter")
		expect(connectionsFor("payments-api")).toEqual([
			{ id: "github", label: "GitHub", connected: true, account: "szilveszter" },
			{ id: "gitlab", label: "GitLab", connected: true, account: "szilveszter" },
		])
		expect(connectedConnectionIds("payments-api")).toEqual(["github", "gitlab"])
	})
})
