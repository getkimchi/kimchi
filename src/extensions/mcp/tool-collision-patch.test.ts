import { createHash } from "node:crypto"
import { reconstructToolMetadata } from "pi-mcp-adapter/metadata-cache"
import type { McpResource, McpTool, ServerCacheEntry, ServerEntry } from "pi-mcp-adapter/types"
import { formatToolName, getToolNameCandidates, resolveToolNameOwnership } from "pi-mcp-adapter/types"
import { describe, expect, it } from "vitest"
// Pins the patched source mirrors directly: the naming helpers above resolve to
// dist, and these files have no dist twin for the adapter to export.
import { resolveDirectTools } from "../../../node_modules/pi-mcp-adapter/direct-tool-surface.ts"
import { computeServerHash } from "../../../node_modules/pi-mcp-adapter/metadata-cache.ts"
import { buildToolMetadata, formatSkippedToolsNotice } from "../../../node_modules/pi-mcp-adapter/tool-metadata.ts"

/**
 * Regression guard for patches/pi-mcp-adapter@5.3.2.patch: a server that
 * lists the same tool more than once must keep one usable copy. Distinct
 * original names that sanitize to the same final name remain fail-closed.
 */
const definition = { url: "https://example.test/mcp", exposeResources: false } satisfies ServerEntry
const serverName = "gateway"

function tool(name: string, description = "available"): McpTool {
	return {
		name,
		description,
		inputSchema: { type: "object", properties: { query: { type: "string" } } },
	}
}

function resource(name: string, uri: string): McpResource {
	return { name, uri }
}

function cacheEntry(tools: McpTool[], resources: McpResource[] = []): ServerCacheEntry {
	return { configHash: "unused", tools, resources, cachedAt: Date.now() }
}

function reconstruct(tools: McpTool[], resources: McpResource[] = []) {
	return reconstructToolMetadata(serverName, cacheEntry(tools, resources), "server", {})
}

function build(tools: McpTool[], resources: McpResource[] = []) {
	return buildToolMetadata(tools, resources, { url: "https://example.test/mcp" }, serverName, "server")
}

describe("buildToolMetadata duplicate ownership", () => {
	it("keeps every tool when the server lists each exact name twice", () => {
		const tools = Array.from({ length: 41 }, (_, i) => `Slack_tool_${i}`).flatMap((name) => [tool(name), tool(name)])
		const result = build(tools)

		expect(result.metadata).toHaveLength(41)
		expect(result.failedTools).toEqual([])
		expect(new Set(result.metadata.map((entry) => entry.name)).size).toBe(41)
	})

	it("keeps the first copy when duplicate entries differ in schema or description", () => {
		const first = tool("search", "current schema")
		const second: McpTool = { ...tool("search", "stale schema"), inputSchema: { type: "object", properties: {} } }
		const result = build([first, second])

		expect(result.metadata).toHaveLength(1)
		expect(result.metadata[0]?.description).toBe("current schema")
		expect(result.metadata[0]?.inputSchema).toEqual(first.inputSchema)
		expect(result.failedTools).toEqual([])
	})

	it("drops every distinct original name that sanitizes to one final name", () => {
		const result = build([tool("search.docs"), tool("search_docs"), tool("healthy")])

		expect(result.metadata.map((entry) => entry.originalName)).toEqual(["healthy"])
		expect(result.failedTools).toEqual(["search.docs", "search_docs"])
	})

	it("still reports nameless tools", () => {
		expect(build([tool(""), tool("healthy")]).failedTools).toEqual(["(unnamed)"])
	})

	it("uses the same ownership rules for a cached catalog", () => {
		const tools = [tool("repeat"), tool("repeat"), tool("search.docs"), tool("search_docs"), tool("healthy")]
		const live = build(tools)
		const cached = reconstructToolMetadata(serverName, cacheEntry(tools), "server", definition)

		expect(cached.map((entry) => entry.name)).toEqual(live.metadata.map((entry) => entry.name))
		expect(cached.map((entry) => entry.originalName)).toEqual(["repeat", "healthy"])
	})

	it("keeps a tool and a resource with the same original name fail-closed", () => {
		const live = build([tool("read_docs")], [resource("docs", "file://docs")])
		const cached = reconstruct([tool("read_docs")], [resource("docs", "file://docs")])

		expect(live.metadata).toEqual([])
		expect(live.failedTools).toEqual(["read_docs", "read_docs"])
		expect(cached).toEqual([])
	})

	it("deduplicates only resources with the same URI in live and cached catalogs", () => {
		const same = [resource("docs", "file://docs"), resource("docs", "file://docs")]
		expect(build([], same).failedTools).toEqual([])
		expect(build([], same).metadata).toHaveLength(1)
		expect(reconstruct([], same)).toHaveLength(1)

		const different = [resource("docs", "file://one"), resource("docs", "file://two")]
		expect(build([], different).metadata).toEqual([])
		expect(build([], different).failedTools).toEqual(["read_docs", "read_docs"])
		expect(reconstruct([], different)).toEqual([])
	})
})

describe("long tool names", () => {
	const longResources = Array.from({ length: 141 }, (_, index) =>
		resource(
			`skill_${"a".repeat(120)}_${String(index).padStart(50, "0")}`,
			`skill://example/${String(index).padStart(3, "0")}`,
		),
	)

	it("keeps distinct resources routable across live and cached metadata", () => {
		const live = build([], longResources)
		const cached = reconstruct([], longResources)

		expect(live.failedTools).toEqual([])
		expect(live.metadata).toHaveLength(141)
		expect(new Set(live.metadata.map((entry) => entry.name))).toHaveLength(141)
		expect(live.metadata.every((entry) => entry.name.length <= 128)).toBe(true)
		expect(cached.map((entry) => entry.name)).toEqual(live.metadata.map((entry) => entry.name))
	})

	it("deterministically hashes the complete name and leaves short names untouched", () => {
		const originalName = `read_skill_${"a".repeat(120)}_${"0".repeat(50)}`
		const fullName = `${serverName}_${originalName}`
		const expectedHash = createHash("sha256").update(fullName, "utf8").digest("hex").slice(0, 8)
		const expectedHead = `read_skill_${"a".repeat(108)}`

		expect(formatToolName(originalName, serverName, "server")).toBe(`${expectedHead}_${expectedHash}`)
		expect(getToolNameCandidates(originalName, serverName, "server", false)).toContain(
			formatToolName(originalName, serverName, "server"),
		)
		expect(formatToolName("short", serverName, "server")).toBe("gateway_short")
		expect(formatToolName("s".repeat(128), serverName, "server").length).toBe(128)
		expect(formatToolName("s".repeat(128), serverName, "server")).not.toContain("gateway")
	})

	it("resolves both hashed resources on the direct-tool path", () => {
		const directServer = { ...definition, directTools: true, exposeResources: true }
		const serverCache = { ...cacheEntry([], longResources), configHash: computeServerHash(directServer) }
		const specs = resolveDirectTools(
			{ mcpServers: { [serverName]: directServer } },
			{ version: 1, servers: { [serverName]: serverCache } },
			"server",
		)

		expect(specs).toHaveLength(141)
		expect(specs.every((spec) => spec.prefixedName.length <= 128)).toBe(true)
		expect(specs.map((spec) => spec.prefixedName)).toEqual(build([], longResources).metadata.map((entry) => entry.name))
	})
})

describe("resolveToolNameOwnership", () => {
	it("keeps one copy when a server lists the same name repeatedly on one route", () => {
		const entry = { name: "gateway_echo", originalName: "echo" }
		const result = resolveToolNameOwnership([entry, entry], (candidate) => candidate.name)

		expect(result.unique).toEqual([entry])
		expect(result.duplicates).toEqual([entry])
		expect(result.collisions.size).toBe(0)
	})

	it("drops both copies when two servers share one canonical name", () => {
		const alpha = { name: "echo", originalName: "echo", serverName: "alpha" }
		const beta = { name: "echo", originalName: "echo", serverName: "beta" }
		const result = resolveToolNameOwnership([alpha, beta], (candidate) => candidate.name)

		expect(result.unique).toEqual([])
		expect(result.duplicates).toEqual([])
		expect(result.collisions.get("echo")).toEqual([alpha, beta])
	})
})

describe("direct-tool routes", () => {
	const unprefixed = { directTools: true, toolPrefix: "none" } satisfies Partial<ServerEntry>

	function directCache(...servers: string[]) {
		return {
			version: 1 as const,
			servers: Object.fromEntries(
				servers.map((name) => {
					const entry = { url: `https://${name}.test/mcp`, ...unprefixed }
					return [name, { ...cacheEntry([tool("echo")]), configHash: computeServerHash(entry) }]
				}),
			),
		}
	}

	it("keeps one copy when a single server lists a tool twice", () => {
		const config = { mcpServers: { alpha: { url: "https://alpha.test/mcp", ...unprefixed } } }
		const cache = directCache("alpha")
		const specs = resolveDirectTools(config, cache, "server")

		expect(specs.map((spec) => spec.serverName)).toEqual(["alpha"])
	})

	it("treats two servers sharing one canonical name as a collision", () => {
		const config = {
			mcpServers: {
				alpha: { url: "https://alpha.test/mcp", ...unprefixed },
				beta: { url: "https://beta.test/mcp", ...unprefixed },
			},
		}
		const warnings: string[] = []
		const warn = console.warn
		console.warn = (message: string) => warnings.push(message)
		try {
			expect(resolveDirectTools(config, directCache("alpha", "beta"), "server")).toEqual([])
		} finally {
			console.warn = warn
		}

		expect(warnings.some((message) => message.includes('colliding direct name "echo"'))).toBe(true)
		expect(warnings.some((message) => message.includes('"alpha"') && message.includes('"beta"'))).toBe(true)
	})
})

describe("formatSkippedToolsNotice", () => {
	it("names at most five tools and counts the remainder", () => {
		const names = Array.from({ length: 7 }, (_, i) => `tool_${i}`)
		const notice = formatSkippedToolsNotice("gateway", names)

		expect(notice).toBe(
			"MCP: gateway - 7 tools skipped (skipped tools: tool_0, tool_1, tool_2, tool_3, tool_4, +2 more)",
		)
	})

	it("includes unnamed entries", () => {
		expect(formatSkippedToolsNotice("gateway", ["(unnamed)"])).toBe(
			"MCP: gateway - 1 tools skipped (skipped tools: (unnamed))",
		)
	})

	it("strips terminal control characters from server and tool names", () => {
		const notice = formatSkippedToolsNotice("gateway\nnext", ["tool\u001b[31m", "tool_1"])

		expect(notice).not.toContain("\n")
		expect(notice).not.toContain("\u001b")
		expect(notice).toContain("tool_1")
	})

	it("bounds server-supplied names before making the notification string", () => {
		const raw = "x".repeat(1_000_000)
		const notice = formatSkippedToolsNotice("gateway", [`${raw}one`, `${raw}two`])

		expect(notice.length).toBeLessThan(400)
		expect(notice).not.toContain(raw)
		expect(notice).toContain("...")
	})
})
