import type { McpCallLabel } from "../../shared/mcp-call-lookup.js"
import type { McpCallFacts } from "./call-facts.js"

export function connectorToolLabel(
	facts: McpCallFacts,
	gatewayServerNames: ReadonlySet<string>,
): McpCallLabel | undefined {
	if (facts.kind !== "tool" || !gatewayServerNames.has(facts.server)) return undefined
	const routingPrefix = `${facts.server.replace(/[^A-Za-z0-9]/g, "_")}_`
	const name = facts.tool.startsWith(routingPrefix) ? facts.tool.slice(routingPrefix.length) : facts.tool
	return { text: `[Connector] ${name.replaceAll("_", " ")}`, direct: facts.via === "direct" }
}
