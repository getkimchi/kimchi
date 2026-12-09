import type { McpCallFacts } from "./call-facts.js"

export function connectorToolLabel(facts: McpCallFacts, gatewayServerNames: ReadonlySet<string>): string | undefined {
	if (facts.kind !== "tool" || !gatewayServerNames.has(facts.server)) return undefined
	const routingPrefix = `${facts.server.replace(/[^A-Za-z0-9]/g, "_")}_`
	const name = facts.tool.startsWith(routingPrefix) ? facts.tool.slice(routingPrefix.length) : facts.tool
	return `[Connector] ${name.replaceAll("_", " ")}`
}
