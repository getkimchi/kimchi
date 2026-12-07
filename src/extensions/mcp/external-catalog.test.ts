import { describe, expect, it } from "vitest"
import { toExternalCatalogEntry } from "./external-catalog.js"
import type { GatewayConnector } from "./gateway-connections.js"

function connector(overrides: Partial<GatewayConnector> = {}): GatewayConnector {
	return {
		id: "conn-1",
		name: "Calendar",
		serverUri: "https://calendar.example.com/mcp",
		authType: "oauthApp",
		oauthAppId: "app-1",
		toolPolicy: "DEFAULT_TOOL_POLICY_ALLOW_ALL",
		allowedToolNames: [],
		blockedToolNames: [],
		tools: [{ name: "list_events", description: "List events", readOnly: true }],
		authStatus: "connected",
		...overrides,
	}
}

describe("toExternalCatalogEntry", () => {
	it("keeps registry identity and unprefixed tool names", () => {
		const entry = toExternalCatalogEntry(connector())
		expect(entry).toMatchObject({
			id: "conn-1",
			name: "Calendar",
			status: "connected",
			canAuthenticate: true,
			canDisconnect: true,
			tools: [{ name: "list_events", description: "List events", readOnly: true }],
		})
	})

	it("maps disconnected and org-managed auth states without guessing", () => {
		expect(toExternalCatalogEntry(connector({ authStatus: "disconnected" })).status).toBe("disconnected")
		const orgManaged = toExternalCatalogEntry(
			connector({ authType: "header", oauthAppId: undefined, authStatus: "org-managed" }),
		)
		expect(orgManaged.status).toBe("org-managed")
		expect(orgManaged.canAuthenticate).toBe(false)
		expect(orgManaged.canDisconnect).toBe(false)
	})

	it("surfaces unknown status and tool-list failures honestly", () => {
		const entry = toExternalCatalogEntry(
			connector({ authType: "futureAuth", authStatus: "unknown", toolsError: "NOT_CONNECTED: connect your account" }),
		)
		expect(entry.status).toBe("unavailable")
		expect(entry.statusLabel).toBe("unknown")
		expect(entry.errorMessage).toContain("NOT_CONNECTED")
	})

	it("carries tool policy context into the external entry", () => {
		const entry = toExternalCatalogEntry(
			connector({
				toolPolicy: "DEFAULT_TOOL_POLICY_READ_ONLY",
				allowedToolNames: ["create_event"],
				blockedToolNames: ["delete_event"],
			}),
		)
		expect(entry.details).toContain("read-only tools")
		expect(entry.details).toContain("allow: create_event")
		expect(entry.details).toContain("block: delete_event")
	})
})
