import { describe, expect, it } from "vitest"
import { createExtensionApi } from "../extensions/__mocks__/extension-api.js"
import {
	lookupMcpCall,
	lookupMcpCallLabel,
	registerMcpCallLabelLookup,
	registerMcpCallLookup,
} from "./mcp-call-lookup.js"

const firstFacts = { kind: "metadata", op: "status" } as const
const secondFacts = { kind: "unresolved", via: "direct", why: "unknown" } as const

describe("MCP call lookup registry", () => {
	it("returns not_mcp when no lookup is registered", () => {
		const harness = createExtensionApi()

		expect(lookupMcpCall(harness.api, "docs_get_issue", { id: "LLM-4358" })).toEqual({ kind: "not_mcp" })
	})

	it("keeps lookups isolated by tool session scope", () => {
		const first = createExtensionApi()
		const second = createExtensionApi()
		registerMcpCallLookup(first.api, () => firstFacts)
		registerMcpCallLookup(second.api, () => secondFacts)

		expect(lookupMcpCall(first.api, "mcp", {})).toEqual(firstFacts)
		expect(lookupMcpCall(second.api, "mcp", {})).toEqual(secondFacts)
	})

	it("replaces a session lookup without letting old cleanup remove the new lookup", () => {
		const first = createExtensionApi()
		const second = createExtensionApi()
		const removeFirst = registerMcpCallLookup(first.api, () => firstFacts)
		registerMcpCallLookup(second.api, () => secondFacts)
		const removeReplacement = registerMcpCallLookup(first.api, () => secondFacts)

		removeFirst()

		expect(lookupMcpCall(first.api, "mcp", {})).toEqual(secondFacts)
		expect(lookupMcpCall(second.api, "mcp", {})).toEqual(secondFacts)
		removeReplacement()
		expect(lookupMcpCall(first.api, "mcp", {})).toEqual({ kind: "not_mcp" })
	})

	it("keeps connector labels session-scoped and preserves replacement cleanup", () => {
		const first = createExtensionApi()
		const second = createExtensionApi()
		const removeFirst = registerMcpCallLabelLookup(first.api, () => ({
			text: "[Connector] Calendar list events",
			direct: false,
		}))
		registerMcpCallLabelLookup(second.api, () => ({ text: "other server", direct: true }))

		expect(lookupMcpCallLabel(first.api, "mcp__my_gateway", { tool: "list_events" })?.text).toBe(
			"[Connector] Calendar list events",
		)
		expect(lookupMcpCallLabel(second.api, "mcp__my_gateway", { tool: "list_events" })?.text).toBe("other server")

		const removeReplacement = registerMcpCallLabelLookup(first.api, () => ({
			text: "[Connector] Issues",
			direct: false,
		}))
		removeFirst()
		expect(lookupMcpCallLabel(first.api, "mcp__my_gateway", { tool: "list_issues" })?.text).toBe("[Connector] Issues")
		removeReplacement()
		expect(lookupMcpCallLabel(first.api, "mcp__my_gateway", {})).toBeUndefined()
	})

	it("clears a session lookup on its registered cleanup", () => {
		const first = createExtensionApi()
		const second = createExtensionApi()
		const remove = registerMcpCallLookup(first.api, () => firstFacts)
		registerMcpCallLookup(second.api, () => secondFacts)

		remove()

		expect(lookupMcpCall(first.api, "mcp", {})).toEqual({ kind: "not_mcp" })
		expect(lookupMcpCall(second.api, "mcp", {})).toEqual(secondFacts)
	})
})
