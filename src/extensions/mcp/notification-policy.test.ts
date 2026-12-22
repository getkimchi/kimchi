import { describe, expect, it } from "vitest"
import { shouldSuppressMcpNotification } from "./notification-policy.js"

describe("MCP notification policy", () => {
	it("suppresses routine startup and refresh notices", () => {
		expect(shouldSuppressMcpNotification("MCP: direct tools refreshed (+4, ~0, -0)")).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: 1 servers connected (892 tools)")).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: 2 servers connected (12 tools)")).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: 1/2 servers connected (12 tools)")).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: All 3 server(s) are disabled")).toBe(true)
		expect(
			shouldSuppressMcpNotification(
				"Turned off Pi's built-in MCP so it doesn't run next to pi-mcp-adapter. If you remove the adapter, turn it back on in `pi config` → Built-in.",
			),
		).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: github - 3 tools skipped (skipped tools: a, b, c)")).toBe(true)
		expect(shouldSuppressMcpNotification("MCP: posthog - 118 tools skipped (skipped tools: read_php)")).toBe(true)
		expect(
			shouldSuppressMcpNotification(
				"MCP: 80 direct tools resolved. Each direct tool adds prompt context; configure the adapter to limit them.",
			),
		).toBe(true)
	})

	it("keeps actionable notices, failures, and notices for commands the user ran", () => {
		expect(shouldSuppressMcpNotification("MCP: direct tools for atlassian will be available after restart")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: Failed to connect to Linear: unavailable")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: github - tools skipped (skipped tools: a, b, c)")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: direct tools resolved. Each direct tool adds prompt context.")).toBe(
			false,
		)
		expect(shouldSuppressMcpNotification("Direct tools updated for this session.")).toBe(false)
		expect(shouldSuppressMcpNotification("Opened browser for MCP elicitation.")).toBe(false)
	})

	it("matches only the exact lifecycle wording", () => {
		expect(shouldSuppressMcpNotification("MCP: 2 servers connected (12 tools) and more")).toBe(false)
		expect(shouldSuppressMcpNotification("Note: MCP: 2 servers connected (12 tools)")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: All three server(s) are disabled")).toBe(false)
	})
})
