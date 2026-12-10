import { describe, expect, it } from "vitest"
import { shouldSuppressMcpNotification } from "./notification-policy.js"

describe("MCP notification policy", () => {
	it("suppresses routine direct-tool refresh counters while keeping actionable notices", () => {
		expect(shouldSuppressMcpNotification("MCP: direct tools refreshed (+4, ~0, -0)")).toBe(true)

		expect(shouldSuppressMcpNotification("MCP: 2 servers connected (12 tools)")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: All 3 server(s) are disabled")).toBe(false)
		expect(shouldSuppressMcpNotification("MCP: Failed to connect to Linear: unavailable")).toBe(false)
	})
})
