import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import type { McpSettings, McpTool } from "pi-mcp-adapter/types"

export const CONNECTIONS = [
	{
		id: "conn-calendar",
		organizationId: "org-test",
		creatorId: "user-test",
		name: "Calendar",
		serverUri: "https://calendar.example.com/mcp",
		auth: { oauthApp: { oauthAppId: "app-calendar" } },
		createTime: "2026-01-01T00:00:00Z",
		updateTime: "2026-01-01T00:00:00Z",
		defaultToolPolicy: "DEFAULT_TOOL_POLICY_ALLOW_ALL",
		allowedToolNames: [],
		blockedToolNames: [],
	},
	{
		id: "conn-issues",
		organizationId: "org-test",
		creatorId: "user-test",
		name: "Issue Tracker",
		serverUri: "https://issues.example.com/mcp",
		auth: { oauthApp: { oauthAppId: "app-issues" } },
		createTime: "2026-01-01T00:00:00Z",
		updateTime: "2026-01-01T00:00:00Z",
		defaultToolPolicy: "DEFAULT_TOOL_POLICY_READ_ONLY",
		allowedToolNames: [],
		blockedToolNames: [],
	},
]

const OAUTH_APP_NAMES: Record<string, string> = {
	"app-calendar": "Calendar OAuth",
	"app-issues": "Issue Tracker OAuth",
}

const TOOLS: Record<string, unknown> = {
	"conn-calendar": {
		tools: [
			{ name: "list_events", description: "List calendar events", readOnlyHint: true },
			{ name: "create_event", description: "Create a calendar event", readOnlyHint: false },
		],
	},
	"conn-issues": {
		tools: [{ name: "list_issues", description: "List issues", readOnlyHint: true }],
	},
}

type GatewayConnectionFixture = Omit<(typeof CONNECTIONS)[number], "auth"> & { auth: Record<string, unknown> }

export interface GatewayApiFixtureOptions {
	onLoginStart?: (body: { organizationId: string; id: string; redirectUri: string }) => void
	connections?: GatewayConnectionFixture[]
	toolsErrorConnectionId?: string
	gatewayToolName?: string
	gatewayTools?: McpTool[]
	gatewayStartEmpty?: boolean
	gatewayInitializeErrorOnce?: string
	gatewayInitializeError?: () => string | undefined
	requireGatewayAuthorization?: boolean
	onGatewayRequest?: (request: { method: string; authenticated: boolean }) => void
}

function lexicalSearchTool(name: string, description: string, readOnly: boolean): McpTool {
	return {
		name,
		description,
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: readOnly },
	}
}

export const LEXICAL_SEARCH_GATEWAY_TOOLS: McpTool[] = [
	lexicalSearchTool("Google_Calendar_list_events", "List events in a calendar within a time range.", true),
	lexicalSearchTool("Google_Calendar_search_events", "Search for events in a calendar by text.", true),
	lexicalSearchTool("Google_Calendar_get_event", "Get a calendar event by its unique identifier.", true),
	lexicalSearchTool("Google_Calendar_create_event", "Create a new calendar event with attendees.", false),
	lexicalSearchTool("Google_Calendar_update_event", "Update an existing calendar event.", false),
	lexicalSearchTool("Google_Calendar_respond_to_event", "Respond to a calendar event invitation.", false),
	lexicalSearchTool("Google_Calendar_delete_event", "Delete a calendar event permanently.", false),
	lexicalSearchTool(
		"getGraphContext",
		"Find people, projects, calendar events, meetings and schedule context in the organizational knowledge graph.",
		true,
	),
]

export function createGatewayApiHandler(options: GatewayApiFixtureOptions = {}) {
	const oauthStates = new Map<string, string>([
		["app-calendar", "CONNECTION_STATE_CONNECTED"],
		["app-issues", "CONNECTION_STATE_UNSPECIFIED"],
	])

	const connections = options.connections ?? CONNECTIONS
	let gatewayAvailable = options.gatewayStartEmpty !== true
	let initializeError = options.gatewayInitializeErrorOnce

	return (req: IncomingMessage, res: ServerResponse, body: unknown): boolean => {
		const url = new URL(req.url ?? "/", "http://fake")
		const send = (payload: unknown, status = 200) => {
			res.writeHead(status, { "content-type": "application/json" })
			res.end(JSON.stringify(payload))
		}
		if (url.pathname === "/mcp" && req.method === "POST") {
			const rpc = (body ?? {}) as { id?: unknown; method?: string; params?: { protocolVersion?: string } }
			options.onGatewayRequest?.({
				method: rpc.method ?? "POST",
				authenticated: req.headers.authorization !== undefined,
			})
			if (options.requireGatewayAuthorization && req.headers.authorization === undefined) {
				res.writeHead(401, { "content-type": "text/html" })
				res.end("<html>Unauthorized</html>")
				return true
			}
			if (rpc.method === "notifications/initialized") {
				res.writeHead(202)
				res.end()
				return true
			}
			if (rpc.method === "initialize" || rpc.method === "server/discover") {
				const message = options.gatewayInitializeError?.() ?? initializeError
				if (message !== undefined) {
					initializeError = undefined
					send({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32603, message } })
					return true
				}
			}
			const result =
				rpc.method === "initialize"
					? {
							protocolVersion: rpc.params?.protocolVersion ?? "2025-06-18",
							capabilities: { tools: {} },
							serverInfo: { name: "fake-gateway", version: "1.0.0" },
						}
					: rpc.method === "server/discover"
						? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
						: rpc.method === "tools/list"
							? {
									resultType: "complete",
									ttlMs: 0,
									cacheScope: "private",
									tools: gatewayAvailable
										? (options.gatewayTools ?? [
												{
													name: options.gatewayToolName ?? "gateway_echo",
													description: "Echo through the fake gateway",
													inputSchema: { type: "object", properties: { message: { type: "string" } } },
												},
											])
										: [],
								}
							: rpc.method === "tools/call"
								? {
										resultType: "complete",
										content: [{ type: "text", text: "gateway echo" }],
										isError: false,
									}
								: {}
			send({ jsonrpc: "2.0", id: rpc.id ?? null, result })
			return true
		}
		if (url.pathname.endsWith("/mcp-gateway-admin/connections")) {
			send({ items: connections, nextPageCursor: "", totalCount: connections.length })
			return true
		}
		if (url.pathname.endsWith("/oauth-apps") && req.method === "GET") {
			send({
				items: Object.entries(OAUTH_APP_NAMES).map(([id, name]) => ({
					id,
					organizationId: "org-test",
					name,
					callerState: oauthStates.get(id) ?? "CONNECTION_STATE_UNSPECIFIED",
				})),
				nextPageCursor: "",
				totalCount: Object.keys(OAUTH_APP_NAMES).length,
			})
			return true
		}
		const oauthApp = url.pathname.match(/\/oauth-apps\/([^/]+)$/)
		if (oauthApp && req.method === "GET") {
			const id = oauthApp[1] ?? ""
			send({ id, organizationId: "org-test", name: OAUTH_APP_NAMES[id] ?? id, callerState: oauthStates.get(id) })
			return true
		}
		if (url.pathname.endsWith("/login:start") && req.method === "POST") {
			const payload = body as { organizationId: string; id: string; redirectUri: string }
			options.onLoginStart?.(payload)
			oauthStates.set(payload.id, "CONNECTION_STATE_CONNECTED")
			gatewayAvailable = true
			send({ authorizeUri: "https://auth.example.com/authorize?state=fixture-state", state: "fixture-state" })
			return true
		}
		const tools = url.pathname.match(/\/connections\/([^/]+)\/tools$/)
		if (tools && tools[1] === options.toolsErrorConnectionId) {
			res.writeHead(503, { "content-type": "text/html" })
			res.end("<html><title>503 Service Temporarily Unavailable</title></html>")
			return true
		}
		if (tools) {
			send(TOOLS[tools[1] ?? ""] ?? { tools: [] })
			return true
		}
		return false
	}
}

export const gatewayApiHandler = createGatewayApiHandler()

export function seedGatewayOAuth(homeDir: string): void {
	writeFileSync(
		join(homeDir, ".config", "kimchi", "harness", "auth.json"),
		JSON.stringify({
			"kimchi-dev": {
				type: "oauth",
				access: "fixture-access",
				refresh: "fixture-refresh",
				orgId: "org-test",
			},
		}),
	)
}

export function seedConfiguredGateway(
	homeDir: string,
	fakeBaseUrl: string,
	name = "my-gateway",
	toolPrefix?: McpSettings["toolPrefix"],
): void {
	const agentDir = join(homeDir, ".config", "kimchi", "harness")
	mkdirSync(agentDir, { recursive: true })
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { [name]: { type: "http", url: `${fakeBaseUrl}/mcp` } },
			...(toolPrefix ? { settings: { toolPrefix } } : {}),
		}),
	)
}

export function seedSelfHostedGateway(homeDir: string, fakeBaseUrl: string): void {
	const configPath = join(homeDir, ".config", "kimchi", "config.json")
	const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
	config.region = "self-hosted"
	config.selfHostedEndpoints = { api: fakeBaseUrl, console: fakeBaseUrl, llm: fakeBaseUrl }
	writeFileSync(configPath, JSON.stringify(config))
}

export function seedBrowserRecorder(homeDir: string): { scriptPath: string; urlFile: string } {
	const scriptPath = join(homeDir, "browser.sh")
	const urlFile = join(homeDir, "browser-url.txt")
	writeFileSync(scriptPath, `#!/bin/sh\nprintf '%s' "$1" > ${JSON.stringify(urlFile)}\n`)
	chmodSync(scriptPath, 0o755)
	return { scriptPath, urlFile }
}
