import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "@microsoft/tui-test"
import type { MetadataCache } from "pi-mcp-adapter/metadata-cache"
import type { McpConfig } from "pi-mcp-adapter/types"
import { runRestartableMcpKimchiSession, TUI_TEST_CONFIG } from "./support/kimchi-fixture.js"
import { mcpToolResult } from "./support/mcp-fixture.js"
import {
	directMcpCall,
	gatewayMcpCall,
	modelReply,
	searchMcpTools,
	semanticResourceToolName,
	toolResultText,
} from "./support/mcp-model-script.js"

test.use(TUI_TEST_CONFIG)

test("uses cached MCP metadata to call a direct tool after restart", async ({ terminal }) => {
	const warmCache = gatewayMcpCall("echo", { message: "warm-cache" })
	const afterRestart = directMcpCall("echo", { message: "after-restart" })
	await runRestartableMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-restart-cache",
			mcp: {
				directTools: ["echo"],
				behavior: {
					tools: [
						mcpToolResult(
							"echo",
							{ content: [{ type: "text", text: "fixture echo: warm-cache" }] },
							{ message: "warm-cache" },
						),
						mcpToolResult(
							"echo",
							{ content: [{ type: "text", text: "fixture echo: after-restart" }] },
							{ message: "after-restart" },
						),
					],
				},
			},
			responses: [
				warmCache.response,
				modelReply("The first MCP session populated the cache."),
				afterRestart.response,
				modelReply("The cached direct MCP tool worked after restart."),
			],
		},
		async (fixture, session, trace) => {
			await session.turn(
				"Warm the MCP metadata cache through the gateway",
				"The first MCP session populated the cache.",
			)
			await fixture.mcp.waitForEvent("tool_called", {
				where: { name: "echo", arguments: { message: "warm-cache" } },
				description: "first-session gateway tool call",
			})
			expect(toolResultText(fixture.fake.requests, warmCache)).toContain("fixture echo: warm-cache")
			trace.step("first real session populated MCP metadata")

			await session.restart()
			trace.step("first Kimchi process exited and a second reached the ready prompt")
			await session.turn(
				"Call the cached direct MCP tool after restart",
				"The cached direct MCP tool worked after restart.",
			)
			await fixture.mcp.waitForEvent("tool_called", {
				where: { name: "echo", arguments: { message: "after-restart" } },
				description: "second-session direct tool call",
			})
			expect(toolResultText(fixture.fake.requests, afterRestart)).toContain("fixture echo: after-restart")
			trace.step("cached direct tool crossed MCP and model boundaries after restart")
		},
	)
})

test("preserves semantic resource aliases and routes across restart", async ({ terminal }) => {
	const first = directMcpCall(
		semanticResourceToolName("read_php", "fixture", "posthog://skills/error-tracking/php", "error_tracking"),
		{},
	)
	const second = directMcpCall(
		semanticResourceToolName("read_php", "fixture", "posthog://skills/integration/php", "integration"),
		{},
	)
	const resources = [
		{ name: "PHP", uri: "posthog://skills/error-tracking/php", description: "PostHog error tracking for PHP" },
		{ name: "PHP", uri: "posthog://skills/integration/php", description: "PostHog integration for PHP" },
	]
	await runRestartableMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-restart-resource-aliases",
			mcp: {
				directTools: ["read_php"],
				lifecycle: "lazy",
				exposeResources: true,
				behavior: {
					catalogResources: resources,
					resources: resources.map((resource, index) => ({
						uri: resource.uri,
						response: { contents: [{ uri: resource.uri, mimeType: "text/plain", text: `restart-php-guide-${index}` }] },
					})),
				},
			},
			responses: [
				first.response,
				modelReply("The first PHP resource populated the cache."),
				second.response,
				modelReply("The second PHP resource used the same cached aliases."),
			],
		},
		async (fixture, session, trace) => {
			await session.turn("Read the PHP error-tracking guide", "The first PHP resource populated the cache.")
			await fixture.mcp.waitForEvent("resource_read", { where: { uri: resources[0].uri } })
			expect(toolResultText(fixture.fake.requests, first)).toContain("restart-php-guide-0")

			await session.restart()
			await session.turn("Read the PHP integration guide", "The second PHP resource used the same cached aliases.")
			await fixture.mcp.waitForEvent("resource_read", { where: { uri: resources[1].uri } })
			expect(toolResultText(fixture.fake.requests, second)).toContain("restart-php-guide-1")
			trace.step("live and cached aliases routed each PHP resource to its distinct URI")
		},
	)
})

test("invalidates cached MCP metadata when the server config changes", async ({ terminal }) => {
	const warmCache = gatewayMcpCall("echo", { message: "warm-config-cache" })
	const searchAfterChange = searchMcpTools("fixture_echo", { serverName: "fixture" })
	await runRestartableMcpKimchiSession(
		terminal,
		{
			artifactName: "mcp-restart-config-cache-invalidation",
			mcp: {
				lifecycle: "lazy",
				behavior: {
					tools: [
						mcpToolResult(
							"echo",
							{ content: [{ type: "text", text: "fixture echo: warm-config-cache" }] },
							{ message: "warm-config-cache" },
						),
					],
				},
			},
			responses: [
				warmCache.response,
				modelReply("The config-sensitive MCP cache is warm."),
				searchAfterChange.response,
				modelReply("The stale MCP cache entry was removed."),
			],
		},
		async (fixture, session, trace) => {
			await session.turn("Warm the MCP metadata cache", "The config-sensitive MCP cache is warm.")
			await fixture.mcp.waitForEvent("tool_called", {
				where: { name: "echo", arguments: { message: "warm-config-cache" } },
			})

			const cachePath = join(fixture.agentDir, "mcp-cache.json")
			const cacheBeforeChange = JSON.parse(readFileSync(cachePath, "utf-8")) as MetadataCache
			const hashBeforeChange = cacheBeforeChange.servers.fixture?.configHash
			expect(hashBeforeChange).toBeDefined()

			const config = JSON.parse(readFileSync(fixture.mcp.configPath, "utf-8")) as McpConfig
			const definition = config.mcpServers.fixture
			if (!definition) throw new Error("Fixture MCP server is missing from its config")
			config.mcpServers.fixture = { ...definition, excludeTools: ["echo"] }
			writeFileSync(fixture.mcp.configPath, JSON.stringify(config, null, "\t"), "utf-8")
			await session.restart()
			const afterRestart = fixture.mcp.checkpoint()
			trace.step("Kimchi restarted after the MCP server definition changed")

			await session.turn("Search for the excluded cached MCP tool", "The stale MCP cache entry was removed.")
			expect(toolResultText(fixture.fake.requests, searchAfterChange)).toContain(
				'No tools matching "fixture_echo" in "fixture"',
			)
			// pi-mcp-adapter 5.3: an invalidated cache entry is rediscovered at
			// startup (needsDiscovery) instead of staying dormant until first use
			// (2.34 semantics). The exclusion still applies — search finds nothing.
			expect(
				fixture.mcp
					.readEvents()
					.slice(afterRestart)
					.some((event) => event.type === "process_started"),
			).toBe(true)
			const cache = JSON.parse(readFileSync(cachePath, "utf-8")) as MetadataCache
			expect(cache.servers.fixture?.configHash).not.toBe(hashBeforeChange)
			trace.step("stale metadata was rediscovered at startup and rewritten with the new config hash")
		},
	)
})
