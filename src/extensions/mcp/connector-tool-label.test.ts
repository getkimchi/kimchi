import { describe, expect, it } from "vitest"
import type { ResolvedFacts } from "./call-facts.js"
import { connectorToolLabel } from "./connector-tool-label.js"

const facts: ResolvedFacts<"namespace"> = {
	kind: "tool",
	via: "namespace",
	server: "my-gateway",
	tool: "Google_Calendar_list_events",
	evidence: "unannotated",
}

describe("connector tool label", () => {
	it("uses the original tool name for a renamed configured gateway", () => {
		expect(connectorToolLabel(facts, new Set(["my-gateway"]))).toEqual({
			text: "[Connector] Google Calendar list events",
			direct: false,
		})
	})

	it("uses the catalog's original name when the call uses MCP-prefix mode", () => {
		expect(connectorToolLabel({ ...facts, via: "direct" }, new Set(["my-gateway"]))).toEqual({
			text: "[Connector] Google Calendar list events",
			direct: true,
		})
	})

	it("drops the owning gateway's routing prefix from the displayed name", () => {
		expect(
			connectorToolLabel(
				{ ...facts, server: "kimchi-mcp-gateway", tool: "kimchi_mcp_gateway_Google_Calendar_list_events" },
				new Set(["kimchi-mcp-gateway"]),
			),
		).toEqual({ text: "[Connector] Google Calendar list events", direct: false })
	})

	it("does not infer connector identity for other MCP servers", () => {
		expect(connectorToolLabel({ ...facts, server: "docs", via: "direct" }, new Set(["my-gateway"]))).toBeUndefined()
	})
})
