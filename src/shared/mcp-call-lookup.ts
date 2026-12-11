import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import type { McpCallFacts } from "../extensions/mcp/call-facts.js"
import { getToolSessionScope } from "./planning/tool-session-scope.js"

export type McpCallLookup = (toolName: string, input: unknown) => McpCallFacts

const lookupsByScope = new WeakMap<object, McpCallLookup>()
const labelLookupsByScope = new WeakMap<object, McpCallLabelLookup>()

export interface McpCallLabel {
	text: string
	/** True when the call input is the upstream tool's own arguments rather than a `{ tool, args }` envelope. */
	direct: boolean
}

export type McpCallLabelLookup = (toolName: string, input: unknown) => McpCallLabel | undefined

export function registerMcpCallLabelLookup(pi: ExtensionAPI, lookup: McpCallLabelLookup): () => void {
	const scope = getToolSessionScope(pi)
	labelLookupsByScope.set(scope, lookup)
	return () => {
		if (labelLookupsByScope.get(scope) === lookup) labelLookupsByScope.delete(scope)
	}
}

export function lookupMcpCallLabel(pi: ExtensionAPI, toolName: string, input: unknown): McpCallLabel | undefined {
	return labelLookupsByScope.get(getToolSessionScope(pi))?.(toolName, input)
}

export function registerMcpCallLookup(pi: ExtensionAPI, lookup: McpCallLookup): () => void {
	const scope = getToolSessionScope(pi)
	lookupsByScope.set(scope, lookup)
	return () => {
		if (lookupsByScope.get(scope) === lookup) lookupsByScope.delete(scope)
	}
}

export function lookupMcpCall(pi: ExtensionAPI, toolName: string, input: unknown): McpCallFacts {
	const lookup = lookupsByScope.get(getToolSessionScope(pi))
	return lookup ? lookup(toolName, input) : { kind: "not_mcp" }
}
