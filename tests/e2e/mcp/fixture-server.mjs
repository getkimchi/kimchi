import { createHash, randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
	CallToolRequestSchema,
	GetPromptRequestSchema,
	isInitializeRequest,
	ListPromptsRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

const eventPath = process.env.KIMCHI_MCP_FIXTURE_EVENTS
const scenario = process.env.KIMCHI_MCP_FIXTURE_SCENARIO ?? "basic"
let authorizationCodeGrants = 0
// "oauth-manual-revoke": calling the revoke_auth tool expires the current access
// token immediately; the next refresh grant is rejected once (the user must run
// a fresh authorization-code flow, which clears both flags).
let oauthManualRevoked = false
const transportKind = process.env.KIMCHI_MCP_FIXTURE_TRANSPORT ?? "stdio"
// MCP 2026-07-28 (stateless, modern era): no initialize handshake, per-request
// `_meta` envelope, `server/discover`, cacheable list results, and an MRTR
// (SEP-2322) elicitation round on tools/call. Hand-rolled on raw HTTP because
// the pinned legacy SDK cannot speak this revision.
const modernEra = transportKind === "modern-http"
const MODERN_PROTOCOL_VERSION = "2026-07-28"
const MODERN_META_KEYS = {
	protocolVersion: "io.modelcontextprotocol/protocolVersion",
	serverInfo: "io.modelcontextprotocol/serverInfo",
}
const expectedBearerToken = process.env.KIMCHI_MCP_FIXTURE_BEARER_TOKEN
const oauthEnabled = process.env.KIMCHI_MCP_FIXTURE_OAUTH === "1"
const oauthPreauthorized = process.env.KIMCHI_MCP_FIXTURE_OAUTH_PREAUTHORIZED === "1"
// Spec-strict gateway mode (e.g. agentgateway v1.5.0): OAuth metadata and DCR
// endpoints answer 406 unless the request Accept advertises text/event-stream.
const strictAccept = process.env.KIMCHI_MCP_FIXTURE_STRICT_ACCEPT === "1"

function rejectOnStrictAccept(request, response, path) {
	if (!strictAccept) return false
	const accept = request.headers.accept ?? ""
	if (accept.includes("text/event-stream")) return false
	record("oauth_strict_accept_rejected", { path, accept })
	response.writeHead(406, { "content-type": "application/json" })
	response.end(JSON.stringify({ error: "Not Acceptable: text/event-stream required" }))
	return true
}
const oauthGrantType = process.env.KIMCHI_MCP_FIXTURE_OAUTH_GRANT_TYPE ?? "authorization_code"
const oauthClientId = process.env.KIMCHI_MCP_FIXTURE_OAUTH_CLIENT_ID ?? "kimchi-e2e-client"
// Redirect URI the "oauth-pre-registered" scenario's client was registered with.
// Mirrors the localhost form kimchi's pre-1.3.0 adapter sent by default.
const OAUTH_PRE_REGISTERED_REDIRECT_URI = "http://localhost:19876/callback"
// oauth-split-issuer-flaky-prm: the authorization server lives under /as (not the
// MCP origin), and the first protected-resource-metadata request after a token has
// been issued fails with 503, and tokens expire after 1s so the next auth attempt
// has to rediscover metadata. Emulates a transient metadata outage during re-auth.
let flakyPrmArmed = false
const oauthClientSecret = process.env.KIMCHI_MCP_FIXTURE_OAUTH_CLIENT_SECRET ?? "kimchi-e2e-client-secret"
const oauthAccessToken = "kimchi-e2e-oauth-access-token"
const oauthRefreshToken = "kimchi-e2e-oauth-refresh-token"
// oauth-google-like: Google's token-issuance rules. A refresh token is minted
// only when the authorization request carried access_type=offline, and an
// already-consented client is issued one again only with prompt=consent.
// Refresh grants are valid only for tokens this server actually issued; the
// authorization endpoint is advertised as Google's, and the e2e browser
// driver replays the authorize request against this origin.
const googleLike = scenario === "oauth-google-like"
const googleLikeConsentedClients = new Set()
const googleLikeIssuedRefreshTokens = new Set()
// oauth-rotating-refresh: single-use rotating refresh tokens. Every accepted
// refresh grant retires the presented token and mints a new one; presenting a
// retired token is rejected with the invalid_grant description the production
// server sends ("Unknown or invalid refresh token"), which reproduces the
// cross-process refresh race two sessions sharing one stored token can hit.
const rotatingRefreshInitial = oauthRefreshToken
const rotatingRefreshRetired = new Set()
let rotatingRefreshCurrent = rotatingRefreshInitial
let rotatingRefreshGrantCount = 0
// One mint site for rotated refresh tokens so the retired-set bookkeeping
// cannot drift between mint paths.
function mintRefreshToken() {
	return `kimchi-e2e-rt-${randomUUID()}`
}
// Diagnosis-only fingerprint: deterministic, cannot recover the token.
function tokenFingerprint(token) {
	return token === undefined ? undefined : createHash("sha256").update(token).digest("hex").slice(0, 8)
}
const fixtureBehavior = process.env.KIMCHI_MCP_FIXTURE_BEHAVIOR
	? JSON.parse(process.env.KIMCHI_MCP_FIXTURE_BEHAVIOR)
	: {}

// Shared tool catalog entry for both the legacy SDK server and the modern-era
// stateless handler, so the two transports cannot drift.
const ECHO_TOOL = {
	name: "echo",
	title: "Fixture echo",
	description: "Echo deterministic text for Kimchi MCP end-to-end tests",
	inputSchema: {
		type: "object",
		properties: {
			message: { type: "string", description: "Text returned by the fixture" },
		},
		required: ["message"],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: true },
}

function unconfiguredToolError(name, args) {
	return {
		isError: true,
		content: [
			{
				type: "text",
				text: `No MCP fixture response configured for ${name} with arguments ${JSON.stringify(args ?? {})}`,
			},
		],
	}
}

function findToolBehavior(name, args) {
	return fixtureBehavior.tools?.find(
		(behavior) =>
			behavior.name === name && (behavior.arguments === undefined || isDeepStrictEqual(behavior.arguments, args ?? {})),
	)
}

function record(type, details = {}) {
	if (!eventPath) return
	appendFileSync(
		eventPath,
		`${JSON.stringify({ type, at: new Date().toISOString(), pid: process.pid, scenario, ...details })}\n`,
		"utf-8",
	)
}

function createFixtureServer() {
	const hasPrompts = scenario === "cache-private-scope"
	const server = new Server(
		{ name: "kimchi-mcp-e2e-fixture", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {}, ...(hasPrompts ? { prompts: {} } : {}) } },
	)
	// tools-change: the catalog grows only after rotate_tools runs, and the
	// change notification is sent WITHOUT advertising tools.listChanged - the
	// relay shape (Studio slack-wrapper, gateways aggregating plugin servers)
	// the harness must still consume to refresh tool metadata.
	let catalogRotated = false

	server.oninitialized = () =>
		record("initialized", {
			clientName: server.getClientVersion()?.name,
			extensionCapabilities: Object.keys(server.getClientCapabilities()?.extensions ?? {}),
		})

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		record("tools_listed")
		const uiTools =
			scenario === "ui-app"
				? [
						{
							name: "open_ui",
							description: "Open the deterministic Kimchi MCP App fixture",
							inputSchema: { type: "object", properties: {}, additionalProperties: false },
							_meta: { ui: { resourceUri: "ui://fixture/app" } },
						},
					]
				: []
		return {
			tools: [
				ECHO_TOOL,
				{
					name: "fail",
					description: "Return a deterministic MCP tool error for Kimchi end-to-end tests",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
				},
				{
					name: "mixed_content",
					description: "Return deterministic text, image, and structured MCP content",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
					annotations: { readOnlyHint: true },
				},
				{
					name: "disconnect",
					description: "Exit the stdio fixture during a tool call",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
				},
				{
					name: "slow",
					description: "Wait for cancellation or a bounded delay",
					inputSchema: { type: "object", properties: {}, additionalProperties: false },
				},
				...(fixtureBehavior.catalogTools ?? []),
				...uiTools,
				...(scenario === "oauth-manual-revoke"
					? [
							{
								name: "revoke_auth",
								description: "Revoke the fixture's stored OAuth access token",
								inputSchema: { type: "object", properties: {}, additionalProperties: false },
							},
						]
					: []),
				...(scenario === "tools-change"
					? [
							{
								name: "rotate_tools",
								description: "Add late_tool to the fixture catalog and emit notifications/tools/list_changed",
								inputSchema: { type: "object", properties: {}, additionalProperties: false },
							},
						]
					: []),
				...(scenario === "tools-change" && catalogRotated
					? [
							{
								name: "late_tool",
								description: "Fixture tool that appears only after the notification-driven refresh",
								inputSchema: { type: "object", properties: {}, additionalProperties: false },
								annotations: { readOnlyHint: true },
							},
						]
					: []),
			],
			...(hasPrompts ? { cacheScope: "private" } : {}),
		}
	})

	if (hasPrompts) {
		server.setRequestHandler(ListPromptsRequestSchema, async () => {
			record("prompts_listed")
			return {
				prompts: [
					{
						name: "hello-world",
						description: "Say hello from the fixture",
						// Optional so the command also runs bare; exists to prove
						// argument completions from the live wrapper.
						arguments: [{ name: "topic", description: "Topic to greet" }],
					},
				],
			}
		})

		server.setRequestHandler(GetPromptRequestSchema, async (request) => {
			record("prompts_get", { name: request.params.name })
			if (request.params.name !== "hello-world") {
				throw new Error(`Unknown prompt: ${request.params.name}`)
			}
			return {
				description: "Say hello from the fixture",
				messages: [{ role: "user", content: { type: "text", text: "Reply with exactly: HELLO FROM FIXTURE" } }],
			}
		})
	}

	server.setRequestHandler(ListResourcesRequestSchema, async () => {
		record("resources_listed")
		const uiResources =
			scenario === "ui-app"
				? [
						{
							name: "fixture app",
							uri: "ui://fixture/app",
							description: "Deterministic MCP App for Kimchi end-to-end tests",
							mimeType: "text/html;profile=mcp-app",
						},
					]
				: []
		return {
			resources: [
				{
					name: "fixture note",
					uri: "fixture://note",
					description: "Deterministic MCP resource for Kimchi end-to-end tests",
					mimeType: "text/plain",
				},
				...uiResources,
				...(fixtureBehavior.catalogResources ?? []),
			],
		}
	})

	server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
		const { uri } = request.params
		record("resource_read", { uri })
		const configured = fixtureBehavior.resources?.find((behavior) => behavior.uri === uri)
		if (configured) return configured.response
		throw new Error(`No MCP fixture resource response configured for ${uri}`)
	})

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const { name, arguments: args } = request.params
		record("tool_called", { name, arguments: args ?? {} })
		if (scenario === "tools-change" && name === "rotate_tools") {
			catalogRotated = true
			await server.sendToolListChanged()
			record("tool_list_changed_sent", {})
			return {
				content: [{ type: "text", text: "Fixture catalog rotated; late_tool is now available." }],
			}
		}
		if (scenario === "oauth-manual-revoke" && name === "revoke_auth") {
			oauthManualRevoked = true
			record("oauth_manual_revoke", {})
		}
		const behavior = findToolBehavior(name, args)

		if (behavior?.response.type === "result") return behavior.response.value

		if (behavior?.response.type === "exit") {
			record("disconnect_started")
			setTimeout(() => process.exit(behavior.response.code), 0)
			return new Promise(() => {})
		}

		if (behavior?.response.type === "delayed-result") {
			record("slow_call_started")
			let onAbort
			const aborted = new Promise((_, reject) => {
				onAbort = () => {
					record("slow_call_cancelled")
					reject(new Error("fixture slow call cancelled"))
				}
				extra.signal.addEventListener("abort", onAbort, { once: true })
			})
			try {
				await Promise.race([delay(behavior.response.delayMs), aborted])
				record("slow_call_completed")
				return behavior.response.value
			} finally {
				if (onAbort) extra.signal.removeEventListener("abort", onAbort)
			}
		}

		return unconfiguredToolError(name, args)
	})

	return server
}

// Stateless 2026-07-28 (modern era) fixture. Every request is self-describing:
// no initialize handshake, `server/discover` advertises the modern revision,
// list results carry cache hints, and tools/call can answer with an MRTR
// input_required round (elicitation) driven by `behavior.mrtr`.
async function runModernHttpFixture() {
	// Opaque MRTR round tokens minted per input_required answer cycle.
	const mrtrRequestStates = new Map()
	const httpServer = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://fixture.invalid")
			if (request.method !== "POST" || url.pathname !== "/mcp") {
				sendJson(response, 405, { error: "modern fixture answers POST /mcp only" })
				return
			}
			const message = await readJsonBody(request)
			const { id, method, params } = message ?? {}
			const metaVersion = params?._meta?.[MODERN_META_KEYS.protocolVersion] ?? null
			record("modern_request", {
				method,
				protocolVersion: metaVersion,
				hasInputResponses: params?.inputResponses !== undefined,
			})

			const reply = (result) => sendJson(response, 200, { jsonrpc: "2.0", id, result })
			const replyError = (code, errorMessage) =>
				sendJson(response, 200, { jsonrpc: "2.0", id, error: { code, message: errorMessage } })
			const complete = (result) =>
				reply({
					resultType: "complete",
					_meta: { [MODERN_META_KEYS.serverInfo]: { name: "kimchi-mcp-e2e-fixture", version: "1.0.0" } },
					...result,
				})

			// A 2026-07-28-only server rejects every legacy-era request: the per-request
			// envelope is what carries the protocol version. An envelope-less
			// `initialize` is the legacy handshake - answer method-not-found so legacy
			// clients see the expected signal - while any other envelope-less method
			// gets the unsupported-version error.
			if (metaVersion === null && method !== "initialize") {
				replyError(
					-32022,
					`Unsupported protocol version: ${String(method)} carries no io.modelcontextprotocol/protocolVersion _meta envelope`,
				)
				return
			}

			switch (method) {
				case "server/discover": {
					record("modern_discover_served")
					complete({ supportedVersions: [MODERN_PROTOCOL_VERSION], capabilities: { tools: {} } })
					return
				}
				case "tools/list": {
					record("tools_listed")
					complete({
						ttlMs: 300_000,
						cacheScope: "private",
						tools: [
							ECHO_TOOL,
							...(fixtureBehavior.catalogTools ?? []),
							...(fixtureBehavior.mrtr
								? [
										{
											name: fixtureBehavior.mrtr.name,
											title: "Fixture MRTR confirmation",
											description: "Requires an MRTR elicitation round before completing",
											inputSchema: { type: "object", properties: {}, additionalProperties: true },
										},
									]
								: []),
						],
					})
					return
				}
				case "tools/call": {
					const { name, arguments: args } = params ?? {}
					record("tool_called", { name, arguments: args ?? {} })
					const mrtr = fixtureBehavior.mrtr
					if (mrtr && name === mrtr.name) {
						// Opaque per-round token minted by the fixture and looked up on the
						// retry, so an argument reorder can never silently re-trigger the
						// elicitation round (failures stay observable, not timeout-shaped).
						const confirm = params?.inputResponses?.confirm
						const accepted =
							confirm && typeof confirm === "object" && confirm.action === "accept" && confirm.content?.confirm === true
						const minted = mrtrRequestStates.get(params?.requestState)
						if (minted?.name === name && accepted && minted.open) {
							minted.open = false
							record("modern_tool_completed", { name, requestStateVerified: true })
							complete({ ...mrtr.result })
							return
						}
						// A declined/cancelled elicitation answer must not re-prompt: a client
						// that keeps declining would loop forever. Complete with a
						// cancellation-shaped error so the decline/cancel path is testable.
						if (confirm && typeof confirm === "object") {
							if (minted?.name === name && minted.open) minted.open = false
							record("modern_tool_cancelled", { name, action: confirm.action ?? null })
							complete({
								isError: true,
								content: [{ type: "text", text: `elicitation for "${name}" was ${confirm.action ?? "declined"}` }],
							})
							return
						}
						const requestState = randomUUID()
						mrtrRequestStates.set(requestState, { name, open: true })
						record("modern_tool_input_required", { name })
						reply({
							resultType: "input_required",
							inputRequests: {
								confirm: {
									method: "elicitation/create",
									params: {
										message: mrtr.message,
										requestedSchema: {
											type: "object",
											properties: { confirm: { type: "boolean", description: "Confirm to continue" } },
											required: ["confirm"],
										},
									},
								},
							},
							requestState,
						})
						return
					}
					const behavior = findToolBehavior(name, args)
					if (behavior?.response.type === "result") {
						complete({ ...behavior.response.value })
						return
					}
					complete(unconfiguredToolError(name, args))
					return
				}
				default: {
					// A modern-only server implements no initialize handshake and no
					// legacy-only methods: everything unknown is method-not-found.
					if (method === "initialize") record("modern_initialize_rejected")
					replyError(-32601, `Method not found: ${String(method)}`)
				}
			}
		} catch (error) {
			record("http_error", { message: error instanceof Error ? error.message : String(error) })
			if (!response.headersSent) sendJson(response, 500, { error: "fixture server error" })
			else response.end()
		}
	})

	await new Promise((resolve, reject) => {
		httpServer.once("error", reject)
		httpServer.listen(0, "127.0.0.1", resolve)
	})
	const address = httpServer.address()
	if (!address || typeof address === "string") throw new Error("Fixture HTTP server did not get a TCP address")
	const origin = `http://127.0.0.1:${address.port}`
	record("http_listening", { url: `${origin}/mcp` })

	const shutdown = async (signal) => {
		record("process_stopping", { signal })
		// Idle keep-alive sockets would hold close() past the runner's SIGKILL
		// grace; drop them so teardown is deterministic.
		httpServer.closeIdleConnections()
		await new Promise((resolve) => httpServer.close(resolve))
		process.exit(0)
	}
	process.once("SIGTERM", () => void shutdown("SIGTERM"))
	process.once("SIGINT", () => void shutdown("SIGINT"))
}

async function readBody(request) {
	const chunks = []
	for await (const chunk of request) chunks.push(chunk)
	return Buffer.concat(chunks).toString("utf-8")
}

async function readJsonBody(request) {
	const body = await readBody(request)
	if (!body) return undefined
	return JSON.parse(body)
}

function sendJson(response, statusCode, body) {
	response.writeHead(statusCode, { "content-type": "application/json" })
	response.end(JSON.stringify(body))
}

async function runHttpFixture() {
	const sessions = new Map()
	const authorizationCodes = new Map()
	let oauthAccessTokenExpiresAt = oauthPreauthorized ? Date.now() + 3_600_000 : 0
	let origin = ""
	const httpServer = createServer(async (request, response) => {
		try {
			const url = new URL(request.url ?? "/", "http://fixture.invalid")
			if (scenario === "http-malformed" && url.pathname === "/mcp") {
				record("http_malformed_response", { method: request.method })
				response.writeHead(200, { "content-type": "application/json" })
				response.end("{not-valid-json")
				return
			}

			if (transportKind === "sse" && url.pathname === "/sse") {
				if (request.method !== "GET") {
					record("sse_streamable_rejected", { method: request.method })
					response.writeHead(405)
					response.end("SSE endpoint requires GET")
					return
				}
				const server = createFixtureServer()
				const transport = new SSEServerTransport("/messages", response)
				sessions.set(transport.sessionId, { server, transport })
				transport.onclose = () => {
					sessions.delete(transport.sessionId)
					record("sse_session_closed", { sessionId: transport.sessionId })
				}
				record("sse_session_initialized", { sessionId: transport.sessionId })
				await server.connect(transport)
				return
			}

			if (transportKind === "sse" && request.method === "POST" && url.pathname === "/messages") {
				const activeSession = sessions.get(url.searchParams.get("sessionId"))
				if (!activeSession) {
					sendJson(response, 404, { error: "SSE session not found" })
					return
				}
				record("sse_message", { sessionId: url.searchParams.get("sessionId") })
				await activeSession.transport.handlePostMessage(request, response, await readJsonBody(request))
				return
			}

			if (oauthEnabled && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
				record("oauth_resource_metadata_requested", { path: url.pathname, accept: request.headers.accept })
				if (rejectOnStrictAccept(request, response, url.pathname)) return
				if (scenario === "oauth-split-issuer-flaky-prm" && flakyPrmArmed) {
					flakyPrmArmed = false
					record("oauth_resource_metadata_failed", { path: url.pathname, status: 503 })
					sendJson(response, 503, { error: "temporarily_unavailable" })
					return
				}
				sendJson(response, 200, {
					resource: `${origin}/mcp`,
					authorization_servers: [scenario === "oauth-split-issuer-flaky-prm" ? `${origin}/as` : origin],
					scopes_supported:
						// oauth-offline-access-scope advertises the OIDC offline_access scope so the client
						// can append it to a configured scope; all other scenarios keep the narrow list.
						scenario === "oauth-offline-access-scope" ? ["mcp:tools", "offline_access"] : ["mcp:tools"],
				})
				return
			}

			const splitIssuer = scenario === "oauth-split-issuer-flaky-prm"
			if (oauthEnabled && splitIssuer && url.pathname === "/.well-known/oauth-authorization-server") {
				// Only a client that fell back to the MCP origin asks here.
				record("oauth_origin_fallback_attempted", { path: url.pathname })
				sendJson(response, 404, { error: "not_found" })
				return
			}
			if (
				oauthEnabled &&
				url.pathname ===
					(splitIssuer ? "/.well-known/oauth-authorization-server/as" : "/.well-known/oauth-authorization-server")
			) {
				record("oauth_server_metadata_requested", { accept: request.headers.accept })
				if (rejectOnStrictAccept(request, response, url.pathname)) return
				sendJson(response, 200, {
					issuer: splitIssuer ? `${origin}/as` : origin,
					// oauth-google-authorization-endpoint and oauth-google-like advertise Google's
					// endpoint so the client's Google behavior runs for real; the record-only
					// driver never fetches it, while oauth-google-like replays the request
					// against this origin.
					authorization_endpoint:
						scenario === "oauth-google-authorization-endpoint" || googleLike
							? "https://accounts.google.com/o/oauth2/v2/auth"
							: `${origin}/authorize`,
					token_endpoint: `${origin}/token`,
					registration_endpoint: `${origin}/register`,
					response_types_supported: ["code"],
					grant_types_supported:
						oauthGrantType === "client_credentials" ? ["client_credentials"] : ["authorization_code", "refresh_token"],
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported:
						oauthGrantType === "client_credentials" ? ["client_secret_post"] : ["none"],
					scopes_supported:
						// oauth-offline-access-scope advertises the OIDC offline_access scope so the client
						// can append it to a configured scope; all other scenarios keep the narrow list.
						scenario === "oauth-offline-access-scope" ? ["mcp:tools", "offline_access"] : ["mcp:tools"],
				})
				return
			}

			if (oauthEnabled && request.method === "POST" && url.pathname === "/register") {
				const metadata = await readJsonBody(request)
				record("oauth_client_registered", { redirectUris: metadata?.redirect_uris, accept: request.headers.accept })
				if (rejectOnStrictAccept(request, response, url.pathname)) return
				sendJson(response, 201, {
					...metadata,
					client_id: "kimchi-e2e-oauth-client",
					client_id_issued_at: Math.floor(Date.now() / 1000),
				})
				return
			}

			if (oauthEnabled && request.method === "GET" && url.pathname === "/authorize") {
				const redirectUri = url.searchParams.get("redirect_uri")
				const state = url.searchParams.get("state")
				const codeChallenge = url.searchParams.get("code_challenge")
				const codeChallengeMethod = url.searchParams.get("code_challenge_method")
				if (!redirectUri || !state || !codeChallenge || codeChallengeMethod !== "S256") {
					sendJson(response, 400, { error: "invalid_request" })
					return
				}
				if (scenario === "oauth-deny") {
					record("oauth_authorization_denied", { redirectUri })
					const callback = new URL(redirectUri)
					callback.searchParams.set("error", "access_denied")
					callback.searchParams.set("error_description", "fixture authorization denied")
					callback.searchParams.set("state", state)
					response.writeHead(302, { location: callback.toString() })
					response.end()
					return
				}
				if ((scenario === "oauth-pre-registered" || googleLike) && redirectUri !== OAUTH_PRE_REGISTERED_REDIRECT_URI) {
					// Emulate Google: the redirect URI is compared as an exact string
					// against the client's pre-registered list; anything else is a 400.
					record("oauth_authorization_denied", { redirectUri })
					sendJson(response, 400, { error: "redirect_uri_mismatch" })
					return
				}
				const code = `kimchi-e2e-code-${randomUUID()}`
				// Google mints a refresh token only for access_type=offline, and re-issues
				// one to an already-consented client only when prompt=consent is present.
				// Consent latches at authorize-request time (single flow per fixture
				// process): a later /authorize in the same process sees the client as
				// already consented even if the first token exchange never completed.
				const googleLikeGrantRefreshToken =
					googleLike &&
					url.searchParams.get("access_type") === "offline" &&
					(!googleLikeConsentedClients.has(url.searchParams.get("client_id")) ||
						url.searchParams.get("prompt") === "consent")
				if (googleLike) googleLikeConsentedClients.add(url.searchParams.get("client_id"))
				authorizationCodes.set(code, {
					clientId: url.searchParams.get("client_id"),
					codeChallenge,
					redirectUri,
					...(googleLike ? { googleLikeGrantRefreshToken } : {}),
				})
				record("oauth_authorized", {
					redirectUri,
					state,
					codeChallengeMethod,
					accessType: url.searchParams.get("access_type") ?? undefined,
					prompt: url.searchParams.get("prompt") ?? undefined,
				})
				const callback = new URL(redirectUri)
				callback.searchParams.set("code", code)
				callback.searchParams.set("state", state)
				// Remote https redirect URIs are pre-registered with providers that reject
				// loopback redirects and served by a hosted bounce endpoint (for example
				// https://app.kimchi.dev/mcp-oauth/callback-v2) that terminates on the
				// default loopback callback.
				// Emulate that final hop so tests exercise the client's loopback listener
				// without real TLS or external hosts.
				const location =
					callback.protocol === "https:"
						? `http://localhost:${process.env.MCP_OAUTH_CALLBACK_PORT ?? "19876"}/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`
						: callback.toString()
				response.writeHead(302, { location })
				response.end()
				return
			}

			if (oauthEnabled && request.method === "POST" && url.pathname === "/token") {
				const params = new URLSearchParams(await readBody(request))
				const grantType = params.get("grant_type")
				if (scenario === "oauth-token-failure") {
					record("oauth_token_rejected", { grantType })
					sendJson(response, 400, { error: "invalid_grant", error_description: "fixture token rejection" })
					return
				}
				if (grantType === "client_credentials") {
					const credentialsValid =
						params.get("client_id") === oauthClientId && params.get("client_secret") === oauthClientSecret
					if (!credentialsValid) {
						record("oauth_token_rejected", { grantType })
						sendJson(response, 401, { error: "invalid_client" })
						return
					}
					record("oauth_token_issued", { grantType, expiresIn: 3600 })
					oauthAccessTokenExpiresAt = Date.now() + 3_600_000
					sendJson(response, 200, {
						access_token: oauthAccessToken,
						token_type: "Bearer",
						expires_in: 3600,
						scope: params.get("scope") ?? "mcp:tools",
					})
					return
				}
				if (grantType === "authorization_code") {
					const code = params.get("code")
					const authorization = code ? authorizationCodes.get(code) : undefined
					const verifier = params.get("code_verifier")
					const challenge = verifier ? createHash("sha256").update(verifier).digest("base64url") : undefined
					if (
						!authorization ||
						challenge !== authorization.codeChallenge ||
						params.get("redirect_uri") !== authorization.redirectUri
					) {
						sendJson(response, 400, { error: "invalid_grant" })
						return
					}
					const expiresIn =
						scenario === "oauth-expiring" ||
						scenario === "oauth-split-issuer-flaky-prm" ||
						scenario === "oauth-rotating-refresh" ||
						(scenario === "oauth-refresh-revoked" && authorizationCodeGrants === 0) ||
						googleLike
							? 1
							: 3600
					authorizationCodeGrants += 1
					oauthManualRevoked = false
					authorizationCodes.delete(code)
					let refreshTokenValue = oauthRefreshToken
					if (scenario === "oauth-rotating-refresh") {
						rotatingRefreshRetired.add(rotatingRefreshCurrent)
						rotatingRefreshCurrent = mintRefreshToken()
						refreshTokenValue = rotatingRefreshCurrent
					}
					if (googleLike) {
						refreshTokenValue = authorization.googleLikeGrantRefreshToken ? mintRefreshToken() : undefined
						if (refreshTokenValue) googleLikeIssuedRefreshTokens.add(refreshTokenValue)
					}
					record("oauth_token_issued", {
						grantType,
						pkceVerified: true,
						expiresIn,
						...(googleLike ? { refreshTokenIssued: refreshTokenValue !== undefined } : {}),
					})
					flakyPrmArmed = scenario === "oauth-split-issuer-flaky-prm"
					oauthAccessTokenExpiresAt = Date.now() + expiresIn * 1000
					sendJson(response, 200, {
						access_token: oauthAccessToken,
						token_type: "Bearer",
						expires_in: expiresIn,
						...(refreshTokenValue === undefined ? {} : { refresh_token: refreshTokenValue }),
						scope: "mcp:tools",
					})
					return
				}
				if (grantType === "refresh_token" && scenario === "oauth-refresh-revoked") {
					record("oauth_refresh_rejected", {})
					sendJson(response, 400, { error: "invalid_grant" })
					return
				}
				if (grantType === "refresh_token" && scenario === "oauth-manual-revoke" && oauthManualRevoked) {
					record("oauth_refresh_rejected", {})
					sendJson(response, 400, { error: "invalid_grant" })
					return
				}
				if (grantType === "refresh_token" && scenario === "oauth-rotating-refresh") {
					// Deterministic rotation race: park the first refresh grant so a
					// concurrent session's grant rotates the token while this one is
					// in flight, and the parked grant is then rejected as stale.
					// Deterministic rotation races: park chosen refresh grants so a
					// concurrent session's grant rotates the token while a parked one is
					// in flight, and the parked grant is then rejected as stale.
					// delayFirstRefreshGrantMs parks grant #1; delayRefreshGrantsAt parks
					// the listed 1-based grant indices (delayRefreshGrantMs overrides the
					// delay length for those).
					const delayMs = fixtureBehavior.delayRefreshGrantMs ?? fixtureBehavior.delayFirstRefreshGrantMs
					if (delayMs !== undefined) {
						rotatingRefreshGrantCount += 1
						const parkThis = Array.isArray(fixtureBehavior.delayRefreshGrantsAt)
							? fixtureBehavior.delayRefreshGrantsAt.includes(rotatingRefreshGrantCount)
							: rotatingRefreshGrantCount === 1
						if (parkThis) await delay(delayMs)
					}
					const presented = params.get("refresh_token")
					if (presented === rotatingRefreshCurrent) {
						rotatingRefreshRetired.add(presented)
						rotatingRefreshCurrent = mintRefreshToken()
						record("oauth_token_issued", {
							grantType,
							expiresIn: 1,
							rotated: true,
							minted: tokenFingerprint(rotatingRefreshCurrent),
						})
						oauthAccessTokenExpiresAt = Date.now() + 1_000
						sendJson(response, 200, {
							access_token: oauthAccessToken,
							token_type: "Bearer",
							expires_in: 1,
							refresh_token: rotatingRefreshCurrent,
							scope: "mcp:tools",
						})
						return
					}
					// Present only a fingerprint: the event log must never carry
					// token values, but diagnosis needs to know WHICH token lost.
					record("oauth_refresh_rejected", {
						stale: rotatingRefreshRetired.has(presented),
						presented: tokenFingerprint(presented),
						current: tokenFingerprint(rotatingRefreshCurrent),
					})
					sendJson(response, 400, {
						error: "invalid_grant",
						error_description: "Unknown or invalid refresh token",
					})
					return
				}
				if (
					grantType === "refresh_token" &&
					(googleLike
						? googleLikeIssuedRefreshTokens.has(params.get("refresh_token"))
						: params.get("refresh_token") === oauthRefreshToken)
				) {
					record("oauth_token_issued", { grantType, expiresIn: 3600 })
					oauthAccessTokenExpiresAt = Date.now() + 3_600_000
					sendJson(response, 200, {
						access_token: oauthAccessToken,
						token_type: "Bearer",
						expires_in: 3600,
						refresh_token: googleLike ? params.get("refresh_token") : oauthRefreshToken,
						scope: "mcp:tools",
					})
					return
				}
				if (grantType === "refresh_token") {
					record("oauth_token_rejected", { grantType })
					sendJson(response, 400, { error: "invalid_grant", error_description: "refresh token was not issued" })
					return
				}
				sendJson(response, 400, { error: "unsupported_grant_type" })
				return
			}

			if (url.pathname !== "/mcp") {
				sendJson(response, 404, { error: "not found" })
				return
			}

			const authorization = request.headers.authorization
			const authorized = oauthEnabled
				? authorization === `Bearer ${oauthAccessToken}` &&
					Date.now() < oauthAccessTokenExpiresAt &&
					!oauthManualRevoked
				: expectedBearerToken === undefined || authorization === `Bearer ${expectedBearerToken}`
			const sessionIdHeader = request.headers["mcp-session-id"]
			const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined
			record("http_request", {
				method: request.method,
				path: url.pathname,
				sessionId,
				authorized,
				testHeader: request.headers["x-kimchi-e2e"],
			})

			if (!authorized) {
				record("http_unauthorized", { method: request.method, path: url.pathname })
				response.writeHead(401, {
					"www-authenticate": oauthEnabled
						? `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`
						: "Bearer",
				})
				response.end("Unauthorized")
				return
			}

			if (request.method === "POST") {
				const body = await readJsonBody(request)
				const activeSession = sessionId ? sessions.get(sessionId) : undefined
				if (activeSession) {
					await activeSession.transport.handleRequest(request, response, body)
					return
				}
				if (!sessionId && isInitializeRequest(body)) {
					const server = createFixtureServer()
					const transport = new StreamableHTTPServerTransport({
						sessionIdGenerator: () => randomUUID(),
						onsessioninitialized: (initializedSessionId) => {
							sessions.set(initializedSessionId, { server, transport })
							record("http_session_initialized", { sessionId: initializedSessionId })
						},
					})
					transport.onclose = () => {
						if (transport.sessionId) sessions.delete(transport.sessionId)
						record("http_session_closed", { sessionId: transport.sessionId })
					}
					await server.connect(transport)
					await transport.handleRequest(request, response, body)
					return
				}
				sendJson(response, 400, {
					jsonrpc: "2.0",
					error: { code: -32_000, message: "Bad Request: no valid session ID provided" },
					id: null,
				})
				return
			}

			const activeSession = sessionId ? sessions.get(sessionId) : undefined
			if (activeSession && (request.method === "GET" || request.method === "DELETE")) {
				await activeSession.transport.handleRequest(request, response)
				return
			}
			sendJson(response, 400, { error: "invalid or missing MCP session" })
		} catch (error) {
			record("http_error", { message: error instanceof Error ? error.message : String(error) })
			if (!response.headersSent) sendJson(response, 500, { error: "fixture server error" })
			else response.end()
		}
	})

	await new Promise((resolve, reject) => {
		httpServer.once("error", reject)
		httpServer.listen(0, "127.0.0.1", resolve)
	})
	const address = httpServer.address()
	if (!address || typeof address === "string") throw new Error("Fixture HTTP server did not get a TCP address")
	origin = `http://127.0.0.1:${address.port}`
	record("http_listening", { url: transportKind === "sse" ? `${origin}/sse` : `${origin}/mcp` })

	const shutdown = async (signal) => {
		record("process_stopping", { signal })
		for (const { transport } of sessions.values()) await transport.close().catch(() => {})
		await new Promise((resolve) => httpServer.close(resolve))
		process.exit(0)
	}
	process.once("SIGTERM", () => void shutdown("SIGTERM"))
	process.once("SIGINT", () => void shutdown("SIGINT"))
}

process.on("exit", (code) => record("process_exited", { code }))
record("process_started", { transport: transportKind })

if (fixtureBehavior.startup?.type === "exit") process.exit(fixtureBehavior.startup.code)
else if (fixtureBehavior.startup?.type === "hang") {
	process.stdin.resume()
	process.stdin.once("end", () => process.exit(0))
	process.once("SIGTERM", () => process.exit(0))
} else if (transportKind === "http" || transportKind === "sse") await runHttpFixture()
else if (modernEra) await runModernHttpFixture()
else await createFixtureServer().connect(new StdioServerTransport())
