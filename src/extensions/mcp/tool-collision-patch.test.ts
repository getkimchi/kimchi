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
 * ordinary tool names remain fail-closed; distinct resource routes get aliases.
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

const phpResources = [
	{ ...resource("PHP", "posthog://skills/error-tracking/php"), description: "PostHog error tracking for PHP" },
	{ ...resource("PHP", "posthog://skills/error-tracking-link-releases/php"), description: "Link releases in PHP" },
	{ ...resource("PHP", "posthog://skills/feature-flags/php"), description: "PostHog feature flags for PHP" },
	{ ...resource("PHP", "posthog://skills/integration/php"), description: "PostHog integration for PHP" },
	{ ...resource("PHP", "posthog://skills/tracing/php"), description: "PostHog distributed tracing for PHP" },
]
function expectedRouteAlias(canonical: string, uri: string): string {
	const route = `${serverName}\0${uri}`
	const hash = createHash("sha256").update(route, "utf8").digest("hex").slice(0, 8)
	return `${canonical}_${hash}`
}

const expectedPhpNames = [
	expectedRouteAlias("gateway_read_php_error_tracking", "posthog://skills/error-tracking/php"),
	expectedRouteAlias(
		"gateway_read_php_error_tracking_link_releases",
		"posthog://skills/error-tracking-link-releases/php",
	),
	expectedRouteAlias("gateway_read_php_feature_flags", "posthog://skills/feature-flags/php"),
	expectedRouteAlias("gateway_read_php_integration", "posthog://skills/integration/php"),
	expectedRouteAlias("gateway_read_php_tracing", "posthog://skills/tracing/php"),
]

function directResources(resources: McpResource[], selection: true | string[] = true) {
	const directServer = { ...definition, directTools: selection, exposeResources: true }
	return resolveDirectTools(
		{ mcpServers: { [serverName]: directServer } },
		{
			version: 1,
			servers: { [serverName]: { ...cacheEntry([], resources), configHash: computeServerHash(directServer) } },
		},
		"server",
	)
}

const posthogGroupCopies = [
	["all supported frameworks", 2],
	["all supported platforms", 8],
	["all supported providers", 2],
	["Android", 5],
	["Angular", 3],
	["Django", 3],
	["Elixir", 3],
	["Flask", 3],
	["Flutter", 5],
	["Go", 6],
	["iOS", 4],
	["Java", 3],
	["Laravel", 3],
	[".NET", 2],
	["Next.js", 5],
	["Node.js", 6],
	["Nuxt", 2],
	["Other Languages", 3],
	["PHP", 5],
	["Python", 7],
	["React", 3],
	["React Native", 5],
	["1.x.x", 2],
	["3.x.x", 2],
	["4.x.x", 2],
	["5.x.x", 2],
	["6.x.x", 2],
	["Ruby", 5],
	["Ruby on Rails", 3],
	["Rust", 4],
	["Web JavaScript", 5],
	["WordPress", 3],
] as const

function posthogCatalogResources(): McpResource[] {
	const resources = posthogGroupCopies.flatMap(([name, copies], group) =>
		Array.from({ length: copies }, (_, index) => resource(name, `posthog://skills/group-${group}/document-${index}`)),
	)
	while (resources.length < 326) {
		const index = resources.length
		resources.push(resource(`Standalone guide ${index}`, `posthog://skills/standalone/guide-${index}`))
	}
	return resources
}

describe("resource-name disambiguation", () => {
	it("exposes five PostHog PHP resources with semantic names on live, cached, and direct paths", () => {
		const live = build([], phpResources)
		const cached = reconstruct([], phpResources)
		const direct = directResources(phpResources)

		expect(live.failedTools).toEqual([])
		expect(live.metadata.map((entry) => entry.name)).toEqual(expectedPhpNames)
		expect(live.metadata.map((entry) => entry.description)).toEqual(phpResources.map((entry) => entry.description))
		expect(live.metadata.map((entry) => entry.resourceUri)).toEqual(phpResources.map((entry) => entry.uri))
		expect(cached.map((entry) => entry.name)).toEqual(expectedPhpNames)
		expect(direct.map((entry) => entry.prefixedName)).toEqual(expectedPhpNames)
		expect(direct.map((entry) => entry.resourceUri)).toEqual(phpResources.map((entry) => entry.uri))
	})

	it("keeps aliases stable when catalog order changes and retains original direct selectors", () => {
		const shuffled = [...phpResources].reverse()
		expect(build([], shuffled).metadata.map((entry) => entry.name)).toEqual([...expectedPhpNames].reverse())
		expect(directResources(phpResources, ["read_php"]).map((entry) => entry.prefixedName)).toEqual(expectedPhpNames)
	})

	it("uses a stable hash fallback without displacing a semantic owner or exposing URI parameters", () => {
		const resources = [
			resource("php_error_tracking", "posthog://skills/existing/php-error"),
			resource("PHP", "posthog://skills/error-tracking/first?token=do_not_leak#private"),
			resource("PHP", "posthog://skills/error-tracking/second"),
		]
		const live = build([], resources)
		const names = live.metadata.map((entry) => entry.name)

		expect(live.failedTools).toEqual([])
		expect(names).toContain("gateway_read_php_error_tracking")
		expect(names.filter((name) => name !== "gateway_read_php_error_tracking")).toEqual([
			expect.stringMatching(/^gateway_read_php_error_tracking_[0-9a-f]{8}$/),
			expect.stringMatching(/^gateway_read_php_error_tracking_[0-9a-f]{8}$/),
		])
		expect(new Set(names).size).toBe(3)
		expect(names.join(" ")).not.toContain("do_not_leak")
		expect(names.join(" ")).not.toContain("private")
		expect(
			build([], [...resources].reverse())
				.metadata.map((entry) => entry.name)
				.sort(),
		).toEqual([...names].sort())
	})

	it("skips empty or missing resource URIs consistently in live and cached metadata", () => {
		const resources = [resource("docs", ""), resource("docs", "file://one")]
		const live = build([], resources)

		expect(live.metadata.map((entry) => entry.name)).toEqual(["gateway_read_docs"])
		expect(live.failedTools).toEqual([])
		expect(reconstruct([], resources).map((entry) => entry.name)).toEqual(["gateway_read_docs"])
	})

	it("skips empty URIs in direct resources too", () => {
		const resources = [resource("docs", ""), resource("docs", "file://one")]
		const direct = directResources(resources)
		expect(direct).toHaveLength(1)
		expect(direct[0]?.prefixedName).toBe("gateway_read_docs")
		expect(direct[0]?.resourceUri).toBe("file://one")
	})

	it("applies includeTools and excludeTools before aliasing resource routes", () => {
		const resources = phpResources.slice(0, 2)
		const withFilters = (filters: { includeTools?: string[]; excludeTools?: string[] }) => {
			const filteredDefinition = { url: "https://example.test/mcp", ...filters }
			const live = buildToolMetadata([], resources, filteredDefinition, serverName, "server")
			const cached = reconstructToolMetadata(serverName, cacheEntry([], resources), "server", filteredDefinition)
			const directServer = { ...definition, ...filteredDefinition, directTools: true, exposeResources: true }
			const direct = resolveDirectTools(
				{ mcpServers: { [serverName]: directServer } },
				{
					version: 1,
					servers: { [serverName]: { ...cacheEntry([], resources), configHash: computeServerHash(directServer) } },
				},
				"server",
			)
			return {
				live: live.metadata.map((entry) => entry.name),
				cached: cached.map((entry) => entry.name),
				direct: direct.map((entry) => entry.prefixedName),
				uris: direct.map((entry) => entry.resourceUri),
			}
		}

		expect(withFilters({ includeTools: ["read_php"] })).toEqual({
			live: expectedPhpNames.slice(0, 2),
			cached: expectedPhpNames.slice(0, 2),
			direct: expectedPhpNames.slice(0, 2),
			uris: phpResources.slice(0, 2).map((entry) => entry.uri),
		})
		// Filters are evaluated on the upstream generated name, before route aliasing.
		expect(withFilters({ excludeTools: ["read_php"] })).toEqual({
			live: [],
			cached: [],
			direct: [],
			uris: [],
		})
	})

	it("does not rename existing resources when a semantic sibling is added", () => {
		const initial = [
			resource("PHP", "posthog://skills/error-tracking/php"),
			resource("PHP", "posthog://skills/integration/php"),
		]
		const before = build([], initial)
		const cached = reconstruct([], initial)
		const after = build([], [...initial, resource("PHP", "posthog://skills/error-tracking-link-releases/php")])
		const namesBefore = new Map(before.metadata.map((entry) => [entry.resourceUri, entry.name]))
		const namesAfter = new Map(after.metadata.map((entry) => [entry.resourceUri, entry.name]))

		expect(cached.map((entry) => entry.name)).toEqual(before.metadata.map((entry) => entry.name))
		for (const [uri, name] of namesBefore) expect(namesAfter.get(uri)).toBe(name)
		expect(after.metadata).toHaveLength(3)
		expect(after.failedTools).toEqual([])
	})

	it("sanitizes and bounds non-ASCII, encoded, invalid-escape, and long URI qualifiers", () => {
		const resources = [
			resource("docs", "posthog://skills/unicodé%20space/one"),
			resource("docs", "posthog://skills/bad%zz/two"),
			resource("docs", `posthog://skills/${"x".repeat(300)}/three`),
		]
		const live = build([], resources)
		const direct = directResources(resources)
		const names = live.metadata.map((entry) => entry.name)

		expect(live.failedTools).toEqual([])
		expect(names).toHaveLength(3)
		expect(new Set(names).size).toBe(3)
		expect(names.every((name) => name.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(name))).toBe(true)
		expect(names.every((name) => !name.includes("%"))).toBe(true)
		expect(direct.map((entry) => entry.prefixedName)).toEqual(names)
		expect(direct.map((entry) => entry.resourceUri)).toEqual(resources.map((entry) => entry.uri))
	})

	it("never exposes URI credentials in aliases", () => {
		const resources = [
			resource("docs", "https://user:secret@example.com"),
			resource("docs", "https://other:second-secret@example.org"),
		]
		const result = build([], resources)

		expect(result.metadata.map((entry) => entry.name)).toEqual([
			expectedRouteAlias("gateway_read_docs_example_com", "https://user:secret@example.com"),
			expectedRouteAlias("gateway_read_docs_example_org", "https://other:second-secret@example.org"),
		])
		expect(result.metadata.map((entry) => entry.name).join(" ")).not.toContain("secret")
		expect(result.metadata.map((entry) => entry.resourceUri)).toEqual(resources.map((entry) => entry.uri))
	})

	it("retains the full 326-resource PostHog-shaped catalog with no skipped tools", () => {
		const resources = posthogCatalogResources()
		const live = build([tool("exec")], resources)
		const cached = reconstruct([tool("exec")], resources)
		const direct = directResources(resources)

		expect(resources).toHaveLength(326)
		expect(live.failedTools).toEqual([])
		expect(live.metadata).toHaveLength(327)
		expect(new Set(live.metadata.map((entry) => entry.name)).size).toBe(327)
		expect(live.metadata.every((entry) => entry.name.length <= 128)).toBe(true)
		expect(cached.map((entry) => entry.name)).toEqual(live.metadata.map((entry) => entry.name))
		expect(direct.map((entry) => entry.prefixedName)).toEqual(live.metadata.slice(1).map((entry) => entry.name))
	})
})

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

	it("deduplicates identical resources and disambiguates different URIs in live and cached catalogs", () => {
		const same = [resource("docs", "file://docs"), resource("docs", "file://docs")]
		expect(build([], same).failedTools).toEqual([])
		expect(build([], same).metadata).toHaveLength(1)
		expect(reconstruct([], same)).toHaveLength(1)

		const different = [resource("docs", "file://one"), resource("docs", "file://two")]
		expect(build([], different).metadata.map((entry) => entry.name)).toEqual([
			expectedRouteAlias("gateway_read_docs_one", "file://one"),
			expectedRouteAlias("gateway_read_docs_two", "file://two"),
		])
		expect(build([], different).failedTools).toEqual([])
		expect(reconstruct([], different).map((entry) => entry.name)).toEqual([
			expectedRouteAlias("gateway_read_docs_one", "file://one"),
			expectedRouteAlias("gateway_read_docs_two", "file://two"),
		])
	})

	it("keeps every distinct route when a server repeats one resource and lists another under the same name", () => {
		const mixed = [resource("docs", "file://one"), resource("docs", "file://one"), resource("docs", "file://two")]
		const expected = [
			expectedRouteAlias("gateway_read_docs_one", "file://one"),
			expectedRouteAlias("gateway_read_docs_two", "file://two"),
		]

		const live = build([], mixed)
		expect(live.failedTools).toEqual([])
		expect(live.metadata.map((entry) => entry.name)).toEqual(expected)
		expect(reconstruct([], mixed).map((entry) => entry.name)).toEqual(expected)
		expect(directResources(mixed).map((entry) => entry.prefixedName)).toEqual(expected)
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

	it("keeps same-named resources distinct across unprefixed servers", () => {
		const input = [
			["alpha", "posthog://skills/shared/guide-alpha"],
			["beta", "posthog://skills/shared/guide-beta"],
		] as const
		const config = {
			mcpServers: Object.fromEntries(
				input.map(([name]) => [name, { url: "https://example.test/mcp", ...unprefixed, exposeResources: true }]),
			),
		}
		const servers = Object.fromEntries(
			input.map(([name, uri]) => {
				const definition: ServerEntry = { url: "https://example.test/mcp", ...unprefixed, exposeResources: true }
				return [name, { ...cacheEntry([], [resource("guide", uri)]), configHash: computeServerHash(definition) }]
			}),
		)
		const specs = resolveDirectTools(config, { version: 1, servers }, "server")
		const expectedNames = input.map(([server, uri]) => {
			const hash = createHash("sha256").update(`${server}\0${uri}`, "utf8").digest("hex").slice(0, 8)
			return `read_guide_shared_${hash}`
		})

		expect(specs.map((spec) => spec.prefixedName)).toEqual(expectedNames)
		expect(specs.map((spec) => spec.serverName)).toEqual(["alpha", "beta"])
		expect(specs.map((spec) => spec.resourceUri)).toEqual(input.map(([, uri]) => uri))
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
