import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMcpAdapter } from "pi-mcp-adapter"
import type { ToolPrefix } from "pi-mcp-adapter/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createToolContext } from "../__mocks__/context.js"
import { createExtensionApi } from "../__mocks__/extension-api.js"
import { SEARCH_RANKING_CATALOG, type SearchRankingCatalogTool } from "./__fixtures__/search-ranking-catalog.js"

interface SearchMatch {
	server: string
	tool: string
	score: number
}

interface SearchResult {
	content: Array<{ type: string; text?: string }>
	details?: {
		matches?: SearchMatch[]
		count?: number
		hasMore?: boolean
		nextOffset?: number | null
	}
}

interface MetadataServer {
	url: string
	toolCalls: number
	server: Server
}

interface InstallOptions {
	prefix?: ToolPrefix
	serverDescriptions?: Record<string, string>
	searchKeywords?: Record<string, Record<string, string[]>>
}

const BASELINE_TOP_THREE: Record<string, string[]> = {
	"calendar events": ["Google_Calendar_list_events", "Google_Calendar_search_events", "Google_Calendar_create_event"],
	"read thread replies": ["Slack_slack_read_thread", "Slack_slack_reply_to_thread"],
	"create calendar event": [
		"Google_Calendar_create_event",
		"Google_Calendar_delete_event",
		"Google_Calendar_get_event",
	],
	"delete calendar event": [
		"Google_Calendar_delete_event",
		"Google_Calendar_create_event",
		"Google_Calendar_get_event",
	],
	Google_Calendar_get_event: [
		"Google_Calendar_get_event",
		"Google_Calendar_create_event",
		"Google_Calendar_delete_event",
	],
	"jira issue by key": ["getJiraIssue", "searchJiraIssues"],
}

function toolNames(result: SearchResult): string[] {
	return result.details?.matches?.map((match) => match.tool) ?? []
}

async function startMetadataServer(tools: SearchRankingCatalogTool[]): Promise<MetadataServer> {
	const fixture: MetadataServer = {
		url: "",
		toolCalls: 0,
		server: createServer(async (request, response) => {
			if (request.method !== "POST") {
				response.writeHead(405).end()
				return
			}
			let raw = ""
			for await (const chunk of request) raw += String(chunk)
			const body = JSON.parse(raw) as { id?: string | number; method?: string; params?: { protocolVersion?: string } }
			const respond = (result: unknown) => {
				response.writeHead(200, { "content-type": "application/json" })
				response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }))
			}
			if (body.method === "initialize") {
				respond({
					protocolVersion: body.params?.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: "search-ranking-fixture", version: "1.0.0" },
				})
			} else if (body.method === "notifications/initialized") {
				response.writeHead(202).end()
			} else if (body.method === "tools/list") {
				respond({ tools })
			} else if (body.method === "tools/call") {
				fixture.toolCalls += 1
				respond({ content: [{ type: "text", text: "Search must not execute tools" }], isError: true })
			} else {
				respond({})
			}
		}),
	}
	fixture.url = await new Promise<string>((resolve) => {
		fixture.server.listen(0, "127.0.0.1", () => {
			resolve(`http://127.0.0.1:${(fixture.server.address() as AddressInfo).port}/mcp`)
		})
	})
	return fixture
}

function isolatedTool(name: string, description = ""): SearchRankingCatalogTool {
	return {
		name,
		description,
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
	}
}

describe("installed adapter lexical search ranking", () => {
	let rootDir: string
	let host: ReturnType<typeof createExtensionApi>
	let ctx: ReturnType<typeof createToolContext>
	let fixtures: Array<[string, MetadataServer]>

	beforeEach(() => {
		rootDir = mkdtempSync(join(tmpdir(), "kimchi-search-ranking-"))
		vi.stubEnv("HOME", rootDir)
		vi.stubEnv("PI_CODING_AGENT_DIR", join(rootDir, "agent"))
		host = createExtensionApi()
		ctx = createToolContext({ cwd: rootDir, hasUI: false })
		fixtures = []
	})

	afterEach(async () => {
		await host.emit("session_shutdown", { type: "session_shutdown" }, ctx)
		for (const [, fixture] of fixtures) {
			fixture.server.closeAllConnections()
			await new Promise<void>((resolve) => fixture.server.close(() => resolve()))
		}
		vi.unstubAllEnvs()
		rmSync(rootDir, { recursive: true, force: true })
	})

	async function install(
		catalog: Record<string, SearchRankingCatalogTool[]> = SEARCH_RANKING_CATALOG,
		options: InstallOptions = {},
	) {
		fixtures = await Promise.all(
			Object.entries(catalog).map(async ([serverName, tools]) => [serverName, await startMetadataServer(tools)]),
		)
		createMcpAdapter({
			config: {
				mcpServers: Object.fromEntries(
					fixtures.map(([serverName, fixture]) => [
						serverName,
						{
							url: fixture.url,
							lifecycle: "eager",
							...(options.serverDescriptions?.[serverName]
								? { description: options.serverDescriptions[serverName] }
								: {}),
							...(options.searchKeywords?.[serverName] ? { searchKeywords: options.searchKeywords[serverName] } : {}),
						},
					]),
				),
				settings: { autoAuth: false, directTools: "search", toolPrefix: options.prefix ?? "none" },
			},
		})(host.api)
		await host.emit("session_start", { type: "session_start", reason: "startup" }, ctx)
	}

	async function search(
		query: string,
		options: { server?: string; limit?: number; offset?: number } = {},
	): Promise<SearchResult> {
		const mcp = await vi.waitFor(() => host.getRegisteredTool("mcp"), { timeout: 10_000, interval: 20 })
		return (await mcp.execute(
			`search-${query}-${options.offset ?? 0}`,
			{
				search: query,
				includeSchemas: false,
				...(options.server === undefined ? {} : { server: options.server }),
				...(options.limit === undefined ? {} : { limit: options.limit }),
				...(options.offset === undefined ? {} : { offset: options.offset }),
			},
			undefined,
			undefined,
			ctx,
		)) as SearchResult
	}

	function totalToolCalls(): number {
		return fixtures.reduce((sum, [, fixture]) => sum + fixture.toolCalls, 0)
	}

	it("recovers Calendar's strong original-name match without admitting write tools", async () => {
		await install()
		const calendar = await search("calendar events schedule meetings")
		expect(toolNames(calendar)).toEqual([
			"Google_Calendar_list_events",
			"Google_Calendar_search_events",
			"getGraphContext",
		])
		expect(totalToolCalls()).toBe(0)
	})

	it("recovers Slack's strong original-name match without admitting write tools", async () => {
		await install()
		const slack = await search("read thread conversation history")
		expect(toolNames(slack)).toEqual(["Slack_slack_read_thread", "Slack_slack_read_channel", "getConfluencePage"])
		expect(totalToolCalls()).toBe(0)
	})

	it.each(Object.keys(BASELINE_TOP_THREE))("preserves the baseline top three for %s", async (query) => {
		await install()
		const names = toolNames(await search(query))
		expect(names.slice(0, 3)).toEqual(BASELINE_TOP_THREE[query])
		expect(totalToolCalls()).toBe(0)
	})

	it("returns no unrelated catalog matches", async () => {
		await install()
		expect(toolNames(await search("package lockfile dependencies"))).toEqual([])
	})

	it("does not apply the exception to only two of five query tokens", async () => {
		await install()
		expect(toolNames(await search("calendar events tomorrow after lunch"))).not.toContain("Google_Calendar_list_events")
	})

	it("paginates the same ranking and activates only returned lazy tools", async () => {
		await install()
		const first = await search("calendar events schedule meetings", { limit: 1 })
		const firstNames = toolNames(first)
		expect(firstNames).toEqual(["Google_Calendar_list_events"])
		expect(first.details?.hasMore).toBe(true)
		expect(first.details?.nextOffset).toBe(1)
		expect(
			host
				.getActiveToolNames()
				.filter((name) => name !== "mcp")
				.sort(),
		).toEqual(firstNames)

		const second = await search("calendar events schedule meetings", {
			limit: 1,
			offset: first.details?.nextOffset ?? undefined,
		})
		const secondNames = toolNames(second)
		expect(second.details?.count).toBe(first.details?.count)
		expect(secondNames).toHaveLength(1)
		expect(secondNames).not.toEqual(firstNames)
		expect(
			host
				.getActiveToolNames()
				.filter((name) => name !== "mcp")
				.sort(),
		).toEqual([...firstNames, ...secondNames].sort())
		expect(totalToolCalls()).toBe(0)
	})

	it("keeps the server filter authoritative", async () => {
		await install()
		const calendar = await search("calendar events schedule meetings", { server: "calendar" })
		expect(toolNames(calendar)).toContain("Google_Calendar_list_events")
		expect(toolNames(calendar)).not.toContain("getGraphContext")
		expect(calendar.details?.matches?.every((match) => match.server === "calendar")).toBe(true)

		const atlassian = await search("calendar events schedule meetings", { server: "atlassian" })
		expect(toolNames(atlassian)).toEqual(["getGraphContext"])
		expect(totalToolCalls()).toBe(0)
	})

	it("admits an isolated candidate with two exact original-name tokens and 2/4 coverage", async () => {
		await install({ boundary: [isolatedTool("read_calendar")] })
		expect(toolNames(await search("read calendar missing absent"))).toEqual(["read_calendar"])
	})

	it.each([
		{
			name: "duplicate original-name tokens",
			tool: isolatedTool("calendar_calendar", "events"),
			query: "calendar events missing absent",
		},
		{
			name: "description-only overlap",
			tool: isolatedTool("list_events", "calendar events"),
			query: "list calendar missing absent",
		},
		{
			name: "stem-only overlap",
			tool: isolatedTool("reading threaded"),
			query: "read thread missing absent",
		},
		{
			name: "substring-only overlap",
			tool: isolatedTool("calendar eventual"),
			query: "endar vent missing absent",
		},
		{
			name: "Unicode-bigram overlap",
			tool: isolatedTool("日本語"),
			query: "日本 本語 missing absent",
		},
	])("rejects $name as a substitute for exact ASCII name matches", async ({ tool, query }) => {
		await install({ boundary: [tool] })
		expect(toolNames(await search(query))).toEqual([])
	})

	it("rejects generated-prefix overlap", async () => {
		await install({ Google_Calendar: [isolatedTool("list_events")] }, { prefix: "server" })
		expect(toolNames(await search("google calendar events missing absent extra"))).toEqual([])
	})

	it("rejects keyword-only overlap", async () => {
		await install(
			{ boundary: [isolatedTool("list_events")] },
			{ searchKeywords: { boundary: { list_events: ["calendar"] } } },
		)
		expect(toolNames(await search("calendar events missing absent"))).toEqual([])
	})

	it("rejects server-description-only overlap", async () => {
		await install({ boundary: [isolatedTool("list_events")] }, { serverDescriptions: { boundary: "calendar" } })
		expect(toolNames(await search("calendar events missing absent"))).toEqual([])
	})
})
