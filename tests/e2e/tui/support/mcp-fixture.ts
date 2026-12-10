import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import type { CallToolResult, ReadResourceResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js"
import type { McpConfig, McpSettings, OAuthConfig, ServerEntry } from "pi-mcp-adapter/types"

const REPO_ROOT = process.env.KIMCHI_REPO_ROOT
	? resolve(process.env.KIMCHI_REPO_ROOT)
	: fileURLToPath(new URL("../../../../", import.meta.url))
const FIXTURE_SERVER_PATH = resolve(REPO_ROOT, "tests/e2e/mcp/fixture-server.mjs")
export const MCP_FIXTURE_OAUTH_ACCESS_TOKEN = "kimchi-e2e-oauth-access-token"

interface McpFixtureEventBase {
	at: string
	pid: number
	scenario: string
}

interface McpFixtureEventDetails {
	initialized: { clientName?: string; extensionCapabilities: string[] }
	tools_listed: Record<string, never>
	prompts_listed: Record<string, never>
	prompts_get: { name: string | null }
	tool_list_changed_sent: Record<string, never>
	resources_listed: Record<string, never>
	resource_read: { uri: string }
	tool_called: { name: string; arguments: Record<string, unknown> }
	disconnect_started: Record<string, never>
	slow_call_started: Record<string, never>
	slow_call_cancelled: Record<string, never>
	slow_call_completed: Record<string, never>
	http_malformed_response: { method?: string }
	sse_streamable_rejected: { method?: string }
	sse_session_initialized: { sessionId: string }
	sse_session_closed: { sessionId: string }
	sse_message: { sessionId: string }
	oauth_resource_metadata_requested: { path: string; accept?: string }
	oauth_server_metadata_requested: { accept?: string }
	oauth_client_registered: { redirectUris?: string[]; accept?: string }
	oauth_strict_accept_rejected: { path: string; accept?: string }
	oauth_resource_metadata_failed: { path: string; status: number }
	oauth_origin_fallback_attempted: { path: string }
	oauth_authorization_denied: { redirectUri: string }
	oauth_authorized: {
		redirectUri: string
		state: string
		codeChallengeMethod: string
		accessType?: string
		prompt?: string
	}
	oauth_token_issued: {
		grantType: string
		expiresIn: number
		pkceVerified?: boolean
		refreshTokenIssued?: boolean
		rotated?: boolean
		minted?: string
	}
	oauth_token_rejected: { grantType?: string }
	oauth_refresh_rejected: { stale?: boolean; presented?: string; current?: string }
	oauth_manual_revoke: Record<string, never>
	oauth_browser_opened: { target: string }
	oauth_browser_completed: {
		status: number
		hasKimchiBranding: boolean
		hasMcpErrorCopy: boolean
		hasMcpSuccessCopy: boolean
		hasGenericAdapterBadge: boolean
	}
	http_request: {
		method?: string
		path: string
		sessionId?: string
		authorized: boolean
		testHeader?: string
	}
	http_unauthorized: { method?: string; path: string }
	http_session_initialized: { sessionId: string }
	http_session_closed: { sessionId?: string }
	http_error: { message: string }
	http_listening: { url: string }
	modern_request: { method?: string; protocolVersion?: string | null; hasInputResponses: boolean }
	modern_discover_served: Record<string, never>
	modern_tool_input_required: { name: string }
	modern_tool_completed: { name: string; requestStateVerified: boolean }
	modern_initialize_rejected: Record<string, never>
	process_started: { transport: "stdio" | "http" | "sse" | "modern-http" }
	process_stopping: { signal: string }
	process_exited: { code: number }
	ui_browser_opened: Record<string, never>
	ui_host_loaded: { status: number; hasKimchiCompletionCopy: boolean; hasPiCompletionCopy: boolean }
}

export type McpFixtureEventType = keyof McpFixtureEventDetails
export type McpFixtureEventOf<T extends McpFixtureEventType> = McpFixtureEventBase & {
	type: T
} & McpFixtureEventDetails[T]
export type McpFixtureEvent = {
	[T in McpFixtureEventType]: McpFixtureEventOf<T>
}[McpFixtureEventType]

type McpFixtureEventWhere<T extends McpFixtureEventType> = Partial<
	Omit<McpFixtureEventOf<T>, keyof McpFixtureEventBase | "type">
>

interface WaitForMcpFixtureEventOptions<T extends McpFixtureEventType> {
	where?: McpFixtureEventWhere<T>
	predicate?: (event: McpFixtureEventOf<T>) => boolean
	after?: number
	timeoutMs?: number
	description?: string
}

export type McpFixtureScenario =
	| "basic"
	| "http-malformed"
	| "oauth-deny"
	| "oauth-pre-registered"
	| "oauth-token-failure"
	| "oauth-expiring"
	| "oauth-google-authorization-endpoint"
	| "oauth-google-like"
	| "oauth-offline-access-scope"
	| "oauth-split-issuer-flaky-prm"
	| "oauth-refresh-revoked"
	| "oauth-rotating-refresh"
	| "oauth-manual-revoke"
	| "tools-change"
	| "cache-private-scope"
	| "ui-app"

export type McpFixtureToolResponse =
	| { type: "result"; value: CallToolResult }
	| { type: "exit"; code: number }
	| { type: "delayed-result"; delayMs: number; value: CallToolResult }

export interface McpFixtureToolBehavior {
	name: string
	/** When present, only calls with exactly these arguments use this response. */
	arguments?: Record<string, unknown>
	response: McpFixtureToolResponse
}

export interface McpFixtureResourceBehavior {
	uri: string
	response: ReadResourceResult
}

export interface McpFixtureBehavior {
	/** Exit or never answer initialization, simulating a server that cannot start. */
	startup?: { type: "exit"; code: number } | { type: "hang" }
	/** MCP call outcomes declared by the test that exercises them. */
	tools?: McpFixtureToolBehavior[]
	/** Additional advertised tools used by tool-surface policy scenarios. */
	catalogTools?: Array<{
		name: string
		title?: string
		description?: string
		inputSchema: { type: "object"; properties?: Record<string, unknown>; additionalProperties?: boolean }
		annotations?: ToolAnnotations
	}>
	/** MCP resource-read outcomes declared by the test that exercises them. */
	resources?: McpFixtureResourceBehavior[]
	/** Additional resources advertised by resources/list, without changing default fixtures. */
	catalogResources?: Array<{ name: string; uri: string; description?: string; mimeType?: string }>
	/**
	 * Modern-era (2026-07-28) MRTR tool: calling it returns an `input_required`
	 * elicitation round; answering the confirm prompt retries with
	 * `inputResponses` + the echoed `requestState` and completes with `result`.
	 */
	mrtr?: { name: string; message: string; result: CallToolResult }
}

export function mcpToolResult(
	name: string,
	value: CallToolResult,
	args?: Record<string, unknown>,
): McpFixtureToolBehavior {
	return {
		name,
		...(args === undefined ? {} : { arguments: args }),
		response: { type: "result", value },
	}
}

export function mcpResourceResult(uri: string, response: ReadResourceResult): McpFixtureResourceBehavior {
	return { uri, response }
}

export interface McpServerFixtureOptions {
	serverName?: string
	scenario?: McpFixtureScenario
	directTools?: boolean | string[]
	lifecycle?: "keep-alive" | "lazy" | "eager"
	idleTimeout?: number
	toolPrefix?: McpSettings["toolPrefix"]
	/** Configure resource-as-tool exposure explicitly for naming scenarios. */
	exposeResources?: boolean
	/** Extra environment values for this stdio server definition. */
	serverEnv?: Record<string, string>
	autoAuth?: boolean
	oauthPreauthorized?: boolean
	/** Automatically follow the authorize URL in the test browser. Defaults to true; false leaves OAuth under test control. */
	oauthAutoComplete?: boolean
	/** Spec-strict gateway mode: OAuth metadata/DCR endpoints 406 unless Accept advertises text/event-stream. */
	strictAccept?: boolean
	behavior?: McpFixtureBehavior
}

export interface McpUiFixture {
	waitForTarget(): Promise<string>
	request(path: string, params: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }>
	post(path: string, params: Record<string, unknown>): Promise<Record<string, unknown>>
	waitForClosed(): Promise<void>
}

export interface McpServerFixture {
	serverName: string
	serverDefinition: ServerEntry
	configPath: string
	eventPath: string
	readEvents(): McpFixtureEvent[]
	eventsOfType<T extends McpFixtureEventType>(type: T): McpFixtureEventOf<T>[]
	hasEvent<T extends McpFixtureEventType>(type: T, where?: McpFixtureEventWhere<T>): boolean
	checkpoint(): number
	waitForOAuthTokenExpiry(event: McpFixtureEventOf<"oauth_token_issued">): Promise<void>
	waitForEvent<T extends McpFixtureEventType>(
		type: T,
		options?: WaitForMcpFixtureEventOptions<T>,
	): Promise<McpFixtureEventOf<T>>
}

export interface McpFixtureOptions extends McpServerFixtureOptions {
	transport?: "stdio" | "http" | "oauth" | "sse" | "modern-http"
	/** Additional stdio servers written into the same production MCP config. */
	additionalStdioServers?: Record<string, Omit<McpServerFixtureOptions, "serverName">>
	/** Configure an already-running HTTP server instead of spawning the repository fixture. */
	externalUrl?: string
	headers?: Record<string, string>
	/** Require this static token at the HTTP fixture and configure Kimchi to send it. */
	bearerToken?: string
	/** OAuth settings used by automatic-auth and conformance scenarios. */
	oauth?: OAuthConfig
}

export interface McpFixture extends McpServerFixture {
	transport: "stdio" | "http" | "oauth" | "sse" | "modern-http"
	url?: string
	env: Record<string, string>
	ui?: McpUiFixture
	servers: Record<string, McpServerFixture>
	server(name: string): McpServerFixture
	stop(): Promise<void>
}

function eventMatches<T extends McpFixtureEventType>(
	event: McpFixtureEventOf<T>,
	where: McpFixtureEventWhere<T> | undefined,
): boolean {
	if (!where) return true
	return Object.entries(where).every(([key, value]) =>
		isDeepStrictEqual(event[key as keyof McpFixtureEventOf<T>], value),
	)
}

function createEventReader(
	eventPath: string,
): Pick<
	McpServerFixture,
	"readEvents" | "eventsOfType" | "hasEvent" | "checkpoint" | "waitForOAuthTokenExpiry" | "waitForEvent"
> {
	const readEvents = (): McpFixtureEvent[] => {
		if (!existsSync(eventPath)) return []
		const contents = readFileSync(eventPath, "utf-8")
		const lines = contents.split("\n")
		if (!contents.endsWith("\n")) lines.pop()
		return lines.filter(Boolean).map((line) => JSON.parse(line) as McpFixtureEvent)
	}
	const eventsOfType = <T extends McpFixtureEventType>(type: T): McpFixtureEventOf<T>[] =>
		readEvents().filter((event): event is McpFixtureEventOf<T> => event.type === type)
	const hasEvent = <T extends McpFixtureEventType>(type: T, where?: McpFixtureEventWhere<T>): boolean =>
		eventsOfType(type).some((event) => eventMatches(event, where))

	return {
		readEvents,
		eventsOfType,
		hasEvent,
		checkpoint: () => readEvents().length,
		async waitForOAuthTokenExpiry(event) {
			const remainingMs = Date.parse(event.at) + event.expiresIn * 1_000 - Date.now()
			if (remainingMs > 0) await delay(remainingMs + 100)
		},
		async waitForEvent(type, waitOptions = {}) {
			const timeoutMs = waitOptions.timeoutMs ?? 10_000
			const startedAt = Date.now()
			while (Date.now() - startedAt < timeoutMs) {
				const events = readEvents().slice(waitOptions.after ?? 0)
				const event = eventsOfTypeFrom(events, type).find(
					(candidate) => eventMatches(candidate, waitOptions.where) && (waitOptions.predicate?.(candidate) ?? true),
				)
				if (event) return event
				await delay(25)
			}
			const description = waitOptions.description ?? `${type} MCP fixture event`
			throw new Error(
				`Timed out after ${timeoutMs}ms waiting for ${description}. Events: ${JSON.stringify(readEvents())}`,
			)
		},
	}
}

function eventsOfTypeFrom<T extends McpFixtureEventType>(events: McpFixtureEvent[], type: T): McpFixtureEventOf<T>[] {
	return events.filter((event): event is McpFixtureEventOf<T> => event.type === type)
}

function configuredServerFields(options: McpServerFixtureOptions): ServerEntry {
	return {
		...(options.lifecycle === undefined ? {} : { lifecycle: options.lifecycle }),
		...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
		...(options.directTools === undefined ? {} : { directTools: options.directTools }),
		...(options.exposeResources === undefined ? {} : { exposeResources: options.exposeResources }),
	}
}

function fixtureBehaviorEnv(behavior: McpFixtureBehavior | undefined): Record<string, string> {
	return behavior ? { KIMCHI_MCP_FIXTURE_BEHAVIOR: JSON.stringify(behavior) } : {}
}

function writeMcpConfig(
	agentDir: string,
	serverDefinitions: Record<string, ServerEntry>,
	options: McpServerFixtureOptions,
): string {
	const configPath = resolve(agentDir, "mcp.json")
	const config: McpConfig = {
		mcpServers: serverDefinitions,
		...(options.toolPrefix === undefined && options.autoAuth === undefined
			? {}
			: {
					settings: {
						...(options.toolPrefix === undefined ? {} : { toolPrefix: options.toolPrefix }),
						...(options.autoAuth === undefined ? {} : { autoAuth: options.autoAuth }),
					},
				}),
	}
	writeFileSync(configPath, JSON.stringify(config, null, "\t"), "utf-8")
	return configPath
}

export function seedMcpStdioFixture(agentDir: string, options: McpFixtureOptions = {}): McpFixture {
	const serverName = options.serverName ?? "fixture"
	const allOptions: Array<[string, McpServerFixtureOptions]> = [
		[serverName, options],
		...Object.entries(options.additionalStdioServers ?? {}).map(
			([name, serverOptions]): [string, McpServerFixtureOptions] => [name, { ...serverOptions, serverName: name }],
		),
	]
	const seeded = allOptions.map(([name, serverOptions]) => seedStdioServer(agentDir, name, serverOptions))
	const configPath = writeMcpConfig(
		agentDir,
		Object.fromEntries(seeded.map((server) => [server.serverName, server.serverDefinition])),
		options,
	)
	const servers = Object.fromEntries(
		seeded.map((server) => [server.serverName, { ...server, configPath } satisfies McpServerFixture]),
	)
	const primary = servers[serverName]
	if (!primary) throw new Error(`Primary MCP fixture ${serverName} was not seeded`)
	const uiDriver = options.scenario === "ui-app" ? createUiBrowserDriver(agentDir, primary.eventPath) : undefined

	return {
		...primary,
		transport: "stdio",
		env: uiDriver?.env ?? {},
		ui: uiDriver?.ui,
		servers,
		server(name) {
			const fixture = servers[name]
			if (!fixture) throw new Error(`MCP fixture server ${name} is not configured`)
			return fixture
		},
		async stop() {},
	}
}

function seedStdioServer(
	agentDir: string,
	serverName: string,
	options: McpServerFixtureOptions,
): Omit<McpServerFixture, "configPath"> {
	const scenario = options.scenario ?? "basic"
	const eventPath = resolve(agentDir, `mcp-fixture-${serverName}.jsonl`)
	writeFileSync(eventPath, "", "utf-8")
	return {
		serverName,
		serverDefinition: {
			command: process.execPath,
			args: [FIXTURE_SERVER_PATH],
			env: {
				...options.serverEnv,
				KIMCHI_MCP_FIXTURE_EVENTS: eventPath,
				KIMCHI_MCP_FIXTURE_SCENARIO: scenario,
				...fixtureBehaviorEnv(options.behavior),
			},
			...configuredServerFields(options),
		},
		eventPath,
		...createEventReader(eventPath),
	}
}

async function stopChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return
	const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()))
	child.kill("SIGTERM")
	const graceful = await Promise.race([exited.then(() => true), delay(3_000).then(() => false)])
	if (graceful) return
	child.kill("SIGKILL")
	await exited
}

export async function createMcpFixture(agentDir: string, options: McpFixtureOptions = {}): Promise<McpFixture> {
	if (options.additionalStdioServers && (options.externalUrl || (options.transport ?? "stdio") !== "stdio")) {
		throw new Error("additionalStdioServers is currently supported only by the stdio MCP fixture")
	}
	if (options.externalUrl) return seedExternalHttpFixture(agentDir, options)
	if ((options.transport ?? "stdio") === "stdio") return seedMcpStdioFixture(agentDir, options)

	const serverName = options.serverName ?? "fixture"
	const scenario = options.scenario ?? "basic"
	const oauth = options.transport === "oauth"
	const transport = options.transport === "sse" ? "sse" : options.transport === "modern-http" ? "modern-http" : "http"
	const eventPath = resolve(agentDir, `mcp-fixture-${serverName}.jsonl`)
	writeFileSync(eventPath, "", "utf-8")

	const child = spawn(process.execPath, [FIXTURE_SERVER_PATH], {
		env: {
			...process.env,
			KIMCHI_MCP_FIXTURE_EVENTS: eventPath,
			KIMCHI_MCP_FIXTURE_SCENARIO: scenario,
			KIMCHI_MCP_FIXTURE_TRANSPORT: transport,
			...fixtureBehaviorEnv(options.behavior),
			...(oauth ? { KIMCHI_MCP_FIXTURE_OAUTH: "1" } : {}),
			...(oauth && options.oauthPreauthorized ? { KIMCHI_MCP_FIXTURE_OAUTH_PREAUTHORIZED: "1" } : {}),
			...(oauth && options.strictAccept ? { KIMCHI_MCP_FIXTURE_STRICT_ACCEPT: "1" } : {}),
			...(oauth && options.oauth?.grantType ? { KIMCHI_MCP_FIXTURE_OAUTH_GRANT_TYPE: options.oauth.grantType } : {}),
			...(oauth && options.oauth?.clientId ? { KIMCHI_MCP_FIXTURE_OAUTH_CLIENT_ID: options.oauth.clientId } : {}),
			...(oauth && options.oauth?.clientSecret
				? { KIMCHI_MCP_FIXTURE_OAUTH_CLIENT_SECRET: options.oauth.clientSecret }
				: {}),
			...(oauth
				? { KIMCHI_MCP_FIXTURE_BEARER_TOKEN: MCP_FIXTURE_OAUTH_ACCESS_TOKEN }
				: options.bearerToken
					? { KIMCHI_MCP_FIXTURE_BEARER_TOKEN: options.bearerToken }
					: {}),
		},
		stdio: ["ignore", "ignore", "inherit"],
	})
	const eventReader = createEventReader(eventPath)
	try {
		const listening = await eventReader.waitForEvent("http_listening", {
			description: "HTTP MCP fixture to listen",
		})
		const serverDefinition: ServerEntry = {
			url: listening.url,
			...(options.headers === undefined ? {} : { headers: options.headers }),
			...(oauth ? { auth: "oauth" as const, oauth: options.oauth ?? { scope: "mcp:tools" } } : {}),
			...(!oauth && options.bearerToken ? { auth: "bearer" as const, bearerToken: options.bearerToken } : {}),
			...configuredServerFields(options),
		}
		const configPath = writeMcpConfig(agentDir, { [serverName]: serverDefinition }, options)
		// oauth-google-like advertises Google's authorization endpoint, so the browser
		// driver replays the authorize request against the fixture to complete the flow.
		const browserEnv = oauth
			? createOAuthBrowserDriver(agentDir, eventPath, {
					autoComplete: options.oauthAutoComplete ?? true,
					rewriteGoogleOrigin: scenario === "oauth-google-like" ? new URL(listening.url).origin : undefined,
				})
			: {}
		const authStoreEnv = oauth ? { KIMCHI_MCP_E2E_KEYRING_DIR: resolve(agentDir, "mcp-keyring") } : {}
		const serverFixture: McpServerFixture = { serverName, serverDefinition, configPath, eventPath, ...eventReader }

		return {
			...serverFixture,
			transport: oauth ? "oauth" : transport,
			url: listening.url,
			env: { ...browserEnv, ...authStoreEnv },
			servers: { [serverName]: serverFixture },
			server(name) {
				if (name !== serverName) throw new Error(`MCP fixture server ${name} is not configured`)
				return serverFixture
			},
			async stop() {
				await stopChild(child)
			},
		}
	} catch (error) {
		await stopChild(child)
		throw error
	}
}

function seedExternalHttpFixture(agentDir: string, options: McpFixtureOptions): McpFixture {
	const serverName = options.serverName ?? "fixture"
	const eventPath = resolve(agentDir, `mcp-fixture-${serverName}.jsonl`)
	writeFileSync(eventPath, "", "utf-8")
	const serverDefinition: ServerEntry = {
		url: options.externalUrl,
		...(options.headers === undefined ? {} : { headers: options.headers }),
		...(options.transport === "oauth"
			? { auth: "oauth" as const, oauth: options.oauth ?? { scope: "mcp:tools" } }
			: {}),
		...configuredServerFields(options),
	}
	const configPath = writeMcpConfig(agentDir, { [serverName]: serverDefinition }, options)
	const browserEnv = options.transport === "oauth" ? createOAuthBrowserDriver(agentDir, eventPath) : {}
	const authStoreEnv =
		options.transport === "oauth" ? { KIMCHI_MCP_E2E_KEYRING_DIR: resolve(agentDir, "mcp-keyring") } : {}
	const serverFixture: McpServerFixture = {
		serverName,
		serverDefinition,
		configPath,
		eventPath,
		...createEventReader(eventPath),
	}
	return {
		...serverFixture,
		transport: options.transport === "oauth" ? "oauth" : "http",
		url: options.externalUrl,
		env: { ...browserEnv, ...authStoreEnv },
		servers: { [serverName]: serverFixture },
		server(name) {
			if (name !== serverName) throw new Error(`MCP fixture server ${name} is not configured`)
			return serverFixture
		},
		async stop() {},
	}
}

function createUiBrowserDriver(agentDir: string, eventPath: string): { env: Record<string, string>; ui: McpUiFixture } {
	const browserBinDir = resolve(agentDir, "mcp-ui-browser")
	const browserPath = resolve(browserBinDir, "open")
	const targetPath = resolve(agentDir, "mcp-ui-target.json")
	mkdirSync(browserBinDir, { recursive: true })
	writeFileSync(
		browserPath,
		`#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs"
const eventPath = ${JSON.stringify(eventPath)}
const targetPath = ${JSON.stringify(targetPath)}
const target = process.argv.find((argument) => argument.startsWith("http://") || argument.startsWith("https://"))
if (!target) throw new Error("MCP UI browser driver did not receive an HTTP URL")
writeFileSync(targetPath, JSON.stringify({ target }), "utf-8")
appendFileSync(eventPath, JSON.stringify({ type: "ui_browser_opened", at: new Date().toISOString(), pid: process.pid, scenario: "ui-app" }) + "\\n")
const response = await fetch(target)
const body = await response.text()
appendFileSync(eventPath, JSON.stringify({
  type: "ui_host_loaded",
  at: new Date().toISOString(),
  pid: process.pid,
  scenario: "ui-app",
  status: response.status,
  hasKimchiCompletionCopy: body.includes("return to Kimchi"),
  hasPiCompletionCopy: body.includes("return to Pi"),
}) + "\\n")
if (!response.ok) throw new Error(\`MCP UI browser driver received HTTP \${response.status}\`)
`,
		"utf-8",
	)
	chmodSync(browserPath, 0o755)

	const waitForTarget = async (): Promise<string> => {
		const startedAt = Date.now()
		while (Date.now() - startedAt < 10_000) {
			if (existsSync(targetPath)) {
				const parsed = JSON.parse(readFileSync(targetPath, "utf-8")) as { target?: unknown }
				if (typeof parsed.target === "string") return parsed.target
			}
			await delay(25)
		}
		throw new Error("Timed out waiting for the MCP UI browser target")
	}
	const request = async (
		path: string,
		params: Record<string, unknown>,
	): Promise<{ status: number; body: Record<string, unknown> }> => {
		const target = new URL(await waitForTarget())
		const token = target.searchParams.get("session")
		if (!token) throw new Error("MCP UI target did not contain a session token")
		const response = await fetch(new URL(path, target.origin), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token, params }),
		})
		return { status: response.status, body: (await response.json()) as Record<string, unknown> }
	}
	const post = async (path: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
		const response = await request(path, params)
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`MCP UI request failed (${response.status}): ${JSON.stringify(response.body)}`)
		}
		return response.body
	}
	const waitForClosed = async (): Promise<void> => {
		const target = new URL(await waitForTarget())
		const startedAt = Date.now()
		while (Date.now() - startedAt < 5_000) {
			try {
				await fetch(target)
			} catch {
				return
			}
			await delay(25)
		}
		throw new Error("Timed out waiting for the MCP UI host to close")
	}

	return {
		env: {
			BROWSER: browserPath,
			PATH: `${browserBinDir}:${process.env.PATH ?? ""}`,
			MCP_UI_VIEWER: "browser",
		},
		ui: {
			waitForTarget,
			request,
			post,
			waitForClosed,
		},
	}
}

/**
 * Browser driver script shared by the OAuth fixture and tests that override it.
 * Both modes append an `oauth_browser_opened` event carrying the authorize URL;
 * auto-complete mode additionally fetches the URL so the flow completes on its own.
 * A `rewriteGoogleOrigin` replays a Google authorize request (same query) against
 * that origin, so scenarios that advertise Google's endpoint still complete the
 * flow against the fixture while the client's real Google behavior runs.
 */
export function oauthBrowserDriverScript(
	eventPath: string,
	options: { autoComplete: boolean; rewriteGoogleOrigin?: string },
): string {
	const rewriteBody = options.rewriteGoogleOrigin
		? `if (new URL(target).hostname === "accounts.google.com")
  fetchTarget = ${JSON.stringify(options.rewriteGoogleOrigin)} + "/authorize" + new URL(target).search
`
		: ""
	const autoCompleteBody = options.autoComplete
		? `
const response = await fetch(fetchTarget, { redirect: "follow" })
const body = await Promise.race([
  response.text().catch(() => ""),
  new Promise((resolve) => setTimeout(() => resolve(""), 1_000)),
])
appendFileSync(eventPath, JSON.stringify({
  type: "oauth_browser_completed",
  at: new Date().toISOString(),
  pid: process.pid,
  scenario: "oauth",
  status: response.status,
  hasKimchiBranding: body.includes('class="logo-wrap"') && body.includes('fill="#FF521D"'),
  hasMcpErrorCopy: body.includes('<title>MCP Authorization Failed</title>') && body.includes('An error occurred during MCP authorization.'),
  hasMcpSuccessCopy: body.includes('<title>MCP Authorization Successful</title>') && body.includes('You can close this window and return to Kimchi.'),
  hasGenericAdapterBadge: body.includes('class="badge ok"') || body.includes('class="badge bad"'),
}) + "\\n")
if (!response.ok) throw new Error(\`OAuth browser driver received HTTP \${response.status}\`)`
		: ""
	return `#!/usr/bin/env node
import { appendFileSync } from "node:fs"
const eventPath = ${JSON.stringify(eventPath)}
const target = process.argv.find((argument) => argument.startsWith("http://") || argument.startsWith("https://"))
if (!target) throw new Error("OAuth browser driver did not receive an HTTP URL")
let fetchTarget = target
${rewriteBody}appendFileSync(eventPath, JSON.stringify({ type: "oauth_browser_opened", at: new Date().toISOString(), pid: process.pid, scenario: "oauth", target }) + "\\n")${autoCompleteBody}
`
}

function createOAuthBrowserDriver(
	agentDir: string,
	eventPath: string,
	options: { autoComplete?: boolean; rewriteGoogleOrigin?: string } = {},
): Record<string, string> {
	const browserBinDir = resolve(agentDir, "mcp-oauth-browser")
	const browserPath = resolve(browserBinDir, "open")
	mkdirSync(browserBinDir, { recursive: true })
	writeFileSync(
		browserPath,
		oauthBrowserDriverScript(eventPath, {
			autoComplete: options.autoComplete ?? true,
			rewriteGoogleOrigin: options.rewriteGoogleOrigin,
		}),
		"utf-8",
	)
	chmodSync(browserPath, 0o755)
	return {
		BROWSER: browserPath,
		// Force xdg-open through $BROWSER even when tests run inside a Linux desktop
		// session; otherwise it bypasses the deterministic driver via the desktop's
		// registered HTTP handler.
		DISPLAY: "",
		PATH: `${browserBinDir}:${process.env.PATH ?? ""}`,
		WAYLAND_DISPLAY: "",
		XDG_CURRENT_DESKTOP: "X-Generic",
	}
}
