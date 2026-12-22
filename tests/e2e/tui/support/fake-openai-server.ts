import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { zstdDecompressSync } from "node:zlib"
import type { VerifyApiKeyResponse } from "../../../../src/api/organizations.js"

export interface FakeModel {
	slug: string
	displayName: string
	provider?: string
	reasoning?: boolean
	input?: ("text" | "image")[]
	contextWindow?: number
	maxTokens?: number
	/** Optional description served by /v1/models/metadata (the /model table's DESCRIPTION column). */
	description?: string
	/** Extra fields merged verbatim into this model's /v1/models/metadata entry
	 * (e.g. deprecation protocol fields: deprecated_at, replacement_model). */
	metadata?: Record<string, unknown>
}

export interface FakeToolCall {
	id?: string
	index?: number
	type?: "function"
	function: {
		name: string
		arguments: string
	}
}

export interface FakeResponseRequest {
	method: string
	url: string
	headers: Record<string, string | string[] | undefined>
	body: unknown
}

export interface FakeResponseScript {
	/** Optional predicate that reserves this script for matching chat requests. */
	match?: (request: FakeResponseRequest) => boolean
	/** Raw streamed deltas for tests that need exact SSE chunk boundaries. */
	rawDeltas?: { delta: Record<string, unknown>; delayMs?: number }[]
	/** Final streamed finish reason. Defaults to the existing tool-call-aware value.
	 *  `content_filter` simulates a gateway guardrail refusing the request. */
	finishReason?: "stop" | "length" | "tool_calls" | "content_filter"
	/** Guardrail stop details written flat on the content_filter finish chunk —
	 *  the guardrail proxy's refusal shape (guardrail_name, flagged_checks). */
	guardrailRefusal?: { guardrail_name: string; flagged_checks: string[] }
	/** Text chunks emitted as `delta.content` (the visible assistant response). */
	stream?: string[]
	/**
	 * Reasoning chunks emitted as `delta.reasoning_content` BEFORE `stream`.
	 * The upstream `openai-completions` provider maps these to `thinking_start`
	 * / `thinking_delta` / `thinking_end` events, which trigger the cooking
	 * animation's re-arm during reasoning.
	 */
	thinking?: string[]
	/** Per-chunk delay for `stream` chunks. Defaults to `delayMs`. */
	textDelayMs?: number
	/** Per-chunk delay for `thinking` chunks. Defaults to `delayMs`. */
	thinkingDelayMs?: number
	/** Fallback delay applied to both `thinking` and `stream` chunks. */
	delayMs?: number
	toolCalls?: FakeToolCall[]
	/**
	 * After emitting all `thinking` chunks, keep the SSE response open without
	 * writing anything further until the client disconnects. Simulates a
	 * provider stream stalling mid-reasoning (thinking stays active client-side).
	 */
	stallAfterThinking?: boolean
	closeSocketAfterChunks?: number
	status?: number
	body?: unknown
	headers?: Record<string, string>
	/** Route this script to the subagent queue (consumed by subagent requests). */
	forSubagent?: boolean
	/**
	 * Send an SSE chunk with `finish_reason: "error"` and the given error
	 * message, simulating a provider-side error stop reason. The provider
	 * surfaces this as `output.errorMessage`, which flows through to
	 * `message_end` / `showError`. Use instead of `status: 500` when the test
	 * needs the raw error string (e.g. vLLM internals) to reach the
	 * classifier — HTTP 500 bodies are not included in the SDK's error
	 * message.
	 */
	streamError?: string
	/** Token usage reported in the final SSE chunk's `usage` field.
	 * The openai-completions provider reads `prompt_tokens` and
	 * `completion_tokens` to compute `totalTokens` on the assistant message.
	 * Without this, the session has no usage data and compaction gates
	 * (which read `totalTokens`) see 0 tokens. Defaults to a small value. */
	usage?: { prompt_tokens: number; completion_tokens: number }
	/**
	 * Concrete model id reported in the response `model` field instead of the
	 * requested id — simulates a backend-routed virtual model (auto-beta) that
	 * stamps the real pick. When set, the SSE chunk/body `model` differs from
	 * the request's `model`, so pi-ai populates `AssistantMessage.responseModel`.
	 */
	responseModel?: string
	/** Hold this response open — no headers, no body — until the promise
	 * resolves. Test-controlled gate for asserting mid-request process state
	 * (e.g. a CLI must stay alive and unfinished while a compaction
	 * summarization call is in flight). The request is recorded before the
	 * hold, so tests can wait on its arrival and then assert liveness.
	 * This is a deterministic hold, not a stall simulation — see
	 * `stallAfterThinking` for that. */
	holdUntil?: Promise<unknown>
}

export interface RecordedRequest extends FakeResponseRequest {
	aborted: boolean
	/** Wall-clock time when the fake provider finished reading the request body. */
	receivedAt: number
}

export interface FakeOpenAiServer {
	baseUrl: string
	requests: RecordedRequest[]
	stop(): Promise<void>
}

interface StartFakeOpenAiServerOptions {
	account?: VerifyApiKeyResponse
	/** Billed rows for one `kimchi-request:<id>` tag, read on every lookup so a test can change them. */
	billingRows?: (tag: string) => { id: string; totalPrice: string | null }[]
	rejectedApiKeys?: string[]
	/** Serve a successful fake OAuth refresh used by startup discovery tests. */
	refreshedOAuthAccessToken?: string
	models?: FakeModel[]
	responses: FakeResponseScript[]
	/** Opt in to deterministic local embeddings for memory-edit tests. */
	enableMemoryEmbeddings?: boolean
	/** Hold the embedding request whose body contains this text, for in-flight UI assertions. */
	memoryEmbeddingHold?: { inputIncludes: string; until: Promise<unknown> }
	creditsResponses?: unknown[]
	budgetResponses?: unknown[]
	/** Org policy served on the platform endpoints the harness queries at startup
	 *  (api-keys:verify + settings:resolve). Undefined = those endpoints 404, so
	 *  the policy fetch fails as unreachable and the harness fails open. */
	policy?: FakeOrgPolicy
	/** Serve workspace-tokens:verifyKey. It resolves the org named by the
	 *  X-CastAi-Organization-Id header, like the real API, else the default org.
	 *  Other workspace routes keep the default 404 and are still recorded. */
	workspaceApi?: { defaultOrganizationId: string }
	/** Handle additional HTTP routes before the built-in fake endpoints. Return true when handled. */
	httpHandler?: (req: IncomingMessage, res: ServerResponse, body: unknown) => boolean
}

/** Org policy served by the fake platform endpoints; `modes: undefined` means "no modes field". */
export interface FakeOrgPolicy {
	modes:
		| {
				plan: boolean
				default: boolean
				auto: boolean
				yolo: boolean
		  }
		| undefined
	/** Usage reporting directive; undefined omits the field from settings:resolve. */
	usageReporting?: "USER_CHOICE" | "FORCE_ON" | "FORCE_OFF"
	/** Resource directives keyed by the harness resource ID. */
	resources?: Record<string, "ON" | "OFF" | "FORCE_ON" | "FORCE_OFF">
	/** Fully resolved prompt storage and its server-reported provenance. */
	promptStorage?: { enabled: boolean; source: "ORGANIZATION" | "TEAM" | "USER" | "API_KEY" }
}

export const DEFAULT_MODEL: Required<FakeModel> = {
	slug: "basic",
	displayName: "Fake Basic",
	provider: "openai",
	reasoning: false,
	input: ["text"],
	contextWindow: 8192,
	maxTokens: 1024,
	description: "",
	metadata: {},
}

/** Fill every optional field of a partial model spec from DEFAULT_MODEL. */
export function withModelDefaults(model: FakeModel): Required<FakeModel> {
	return {
		slug: model.slug,
		displayName: model.displayName,
		provider: model.provider ?? DEFAULT_MODEL.provider,
		reasoning: model.reasoning ?? DEFAULT_MODEL.reasoning,
		input: model.input ?? DEFAULT_MODEL.input,
		contextWindow: model.contextWindow ?? DEFAULT_MODEL.contextWindow,
		maxTokens: model.maxTokens ?? DEFAULT_MODEL.maxTokens,
		description: model.description ?? "",
		metadata: model.metadata ?? {},
	}
}

export function resolveModels(models: FakeModel[] | undefined): Required<FakeModel>[] {
	const list = models && models.length > 0 ? models : [DEFAULT_MODEL]
	return list.map(withModelDefaults)
}

export async function startFakeOpenAiServer(options: StartFakeOpenAiServerOptions): Promise<FakeOpenAiServer> {
	const requests: RecordedRequest[] = []
	const sockets = new Set<Socket>()
	const models = resolveModels(options.models)
	const mainQueue: FakeResponseScript[] = []
	const subagentQueue: FakeResponseScript[] = []
	for (const script of options.responses) {
		if (script.forSubagent === true) {
			subagentQueue.push(script)
		} else {
			mainQueue.push(script)
		}
	}
	const creditsQueue = [...(options.creditsResponses ?? [])]
	const budgetQueue = [...(options.budgetResponses ?? [])]
	let lastCreditsResponse: unknown
	let lastBudgetResponse: unknown

	const server = createServer(async (req, res) => {
		const body = await readJsonBody(req)
		const request: FakeResponseRequest = {
			method: req.method ?? "GET",
			url: req.url ?? "/",
			headers: req.headers,
			body,
		}
		const recorded: RecordedRequest = {
			...request,
			aborted: false,
			receivedAt: Date.now(),
		}
		req.on("aborted", () => {
			recorded.aborted = true
		})
		res.on("close", () => {
			if (!res.writableEnded) recorded.aborted = true
		})
		requests.push(recorded)

		if (options.httpHandler?.(req, res, body)) return

		try {
			if (options.rejectedApiKeys?.some((key) => req.headers.authorization === `Bearer ${key}`)) {
				writeJson(res, 401, { error: "Invalid API key" })
				return
			}
			if (req.method === "POST" && req.url === "/ai-optimizer/v1beta/api-keys:verify" && options.account) {
				writeJson(
					res,
					req.headers.authorization === "Bearer fake" ? 200 : 401,
					req.headers.authorization === "Bearer fake" ? options.account : { error: "Invalid fixture key" },
				)
				return
			}
			if (
				req.method === "GET" &&
				options.account &&
				options.billingRows &&
				req.url?.startsWith(`/ai-optimizer/v1beta/organizations/${options.account.organizationId}/llm-requests?`)
			) {
				const authorized = req.headers.authorization === "Bearer fake"
				const tag = new URL(req.url, "http://fake").searchParams.get("tags") ?? ""
				writeJson(
					res,
					authorized ? 200 : 401,
					authorized ? { items: options.billingRows(tag) } : { error: "Invalid fixture key" },
				)
				return
			}
			if (
				req.method === "POST" &&
				req.url === "/ai-optimizer/v1beta/workspace-tokens:verifyKey" &&
				options.workspaceApi
			) {
				const orgHeader = req.headers["x-castai-organization-id"]
				const organizationId =
					typeof orgHeader === "string" && orgHeader ? orgHeader : options.workspaceApi.defaultOrganizationId
				writeJson(res, 200, { organizationId, userId: "fake-user" })
				return
			}
			if (req.method === "POST" && req.url === "/oauth/token" && options.refreshedOAuthAccessToken) {
				writeJson(res, 200, { access_token: options.refreshedOAuthAccessToken, expires_in: 3600 })
				return
			}
			if (req.method === "GET" && req.url?.startsWith("/v1/models/metadata")) {
				writeJson(res, 200, {
					models: models.map((model) => ({
						slug: model.slug,
						display_name: model.displayName,
						provider: model.provider,
						reasoning: model.reasoning,
						input_modalities: model.input,
						is_serverless: true,
						limits: {
							context_window: model.contextWindow,
							max_output_tokens: model.maxTokens,
						},
						...(model.description ? { description: model.description } : {}),
						...model.metadata,
					})),
				})
				return
			}

			if (options.enableMemoryEmbeddings === true && req.method === "POST" && req.url?.endsWith("/embeddings")) {
				if (options.memoryEmbeddingHold && JSON.stringify(body).includes(options.memoryEmbeddingHold.inputIncludes)) {
					await options.memoryEmbeddingHold.until
				}
				if (res.destroyed || res.writableEnded) return
				writeJson(res, 200, {
					object: "list",
					data: [{ object: "embedding", embedding: [1, ...Array.from({ length: 1023 }, () => 0)], index: 0 }],
					model: "fake-embedding",
					usage: { prompt_tokens: 1, total_tokens: 1 },
				})
				return
			}

			if (req.method === "GET" && req.url?.startsWith("/v1/credits")) {
				const credits = creditsQueue.shift() ?? lastCreditsResponse ?? { serverless: false }
				lastCreditsResponse = credits
				writeJson(res, 200, credits)
				return
			}

			if (req.method === "GET" && req.url?.startsWith("/v1/budget")) {
				if (budgetQueue.length === 0 && lastBudgetResponse === undefined) {
					writeJson(res, 404, { error: "Budget endpoint is not supported by this fake proxy" })
					return
				}
				const budget = budgetQueue.shift() ?? lastBudgetResponse
				lastBudgetResponse = budget
				writeJson(res, 200, budget)
				return
			}

			if (
				options.policy !== undefined &&
				req.method === "POST" &&
				req.url?.startsWith("/ai-optimizer/v1beta/api-keys:verify")
			) {
				writeJson(res, 200, { organizationId: "org-e2e" })
				return
			}

			if (options.policy !== undefined && req.method === "GET" && req.url?.includes("/settings:resolve")) {
				const modes = options.policy.modes
				const usageReporting = options.policy.usageReporting
				const promptStorage = options.policy.promptStorage
				writeJson(res, 200, {
					settings: {
						// protojson omits false bools; `default` is a proto reserved-ish
						// name carried as default_mode in snake_case.
						...(modes
							? {
									kimchiAllowedPermissionModes: {
										...(modes.plan ? { plan: true } : {}),
										...(modes.default ? { default_mode: true } : {}),
										...(modes.auto ? { auto: true } : {}),
										...(modes.yolo ? { yolo: true } : {}),
									},
								}
							: {}),
						...(usageReporting ? { kimchiUsageReporting: `KIMCHI_USAGE_REPORTING_${usageReporting}` } : {}),
						...(promptStorage
							? {
									promptStorageEnabled: promptStorage.enabled,
									promptStorageSource: `PROMPT_STORAGE_SOURCE_${promptStorage.source}`,
								}
							: {}),
						...(options.policy.resources
							? {
									kimchiResources: Object.fromEntries(
										Object.entries(options.policy.resources).map(([id, value]) => [
											id,
											`KIMCHI_RESOURCE_POLICY_${value}`,
										]),
									),
								}
							: {}),
					},
				})
				return
			}

			if (req.method === "POST" && req.url?.startsWith("/openai/v1/chat/completions")) {
				const script = pickResponseScript(request, mainQueue, subagentQueue)
				if (script.holdUntil) {
					await script.holdUntil
					// The client may disconnect while held (cancellation, process exit).
					// Writing afterwards would throw; there is nobody left to answer.
					if (res.destroyed || res.writableEnded) return
				}
				await writeChatCompletion(res, script, body)
				return
			}

			// Responses routes: the ChatGPT-subscription route (pi's openai-codex provider,
			// zstd-compressed request) and the native OpenAI one. Both reply with Responses-style SSE.
			if (req.method === "POST" && /^\/openai\/v1\/(codex\/)?responses/.test(req.url ?? "")) {
				const script = pickResponseScript(request, mainQueue, subagentQueue)
				writeCodexResponse(res, script, body)
				return
			}

			writeJson(res, 404, { error: `Unhandled fake OpenAI route: ${req.method} ${req.url}` })
		} catch (error) {
			if (!res.headersSent) {
				writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
			} else {
				res.destroy(error instanceof Error ? error : new Error(String(error)))
			}
		}
	})
	server.on("connection", (socket) => {
		sockets.add(socket)
		socket.on("close", () => sockets.delete(socket))
	})

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject)
			resolve()
		})
	})

	const address = server.address()
	if (!address || typeof address === "string") {
		await closeServer(server, sockets)
		throw new Error("Fake OpenAI server did not bind to a TCP port")
	}

	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		requests,
		stop: () => closeServer(server, sockets),
	}
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = []
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
	}
	if (chunks.length === 0) return undefined
	let bytes = Buffer.concat(chunks)
	if (req.headers["content-encoding"] === "zstd") bytes = zstdDecompressSync(bytes)
	const raw = bytes.toString("utf-8")
	try {
		return JSON.parse(raw)
	} catch {
		return raw
	}
}

async function writeChatCompletion(res: ServerResponse, script: FakeResponseScript, body: unknown): Promise<void> {
	if (script.status && script.status >= 400) {
		writeJson(res, script.status, script.body ?? { error: "scripted fake model error" }, script.headers)
		return
	}

	const request = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
	const model = typeof request.model === "string" ? request.model : DEFAULT_MODEL.slug
	const responseModel = script.responseModel ?? model
	if (request.stream === false) {
		writeJson(
			res,
			200,
			{
				id: "chatcmpl_fake",
				object: "chat.completion",
				created: unixNow(),
				model: responseModel,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: (script.stream ?? []).join("") },
						finish_reason: "stop",
					},
				],
			},
			script.headers,
		)
		return
	}

	res.writeHead(200, {
		...script.headers,
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	})

	// Emit one chunk envelope; only `choices` varies between chunks.
	const chunk = (choices: unknown[]) =>
		writeSse(res, {
			id: "chatcmpl_fake",
			object: "chat.completion.chunk",
			created: unixNow(),
			model: responseModel,
			choices,
		})

	let emitted = 0
	chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }])

	for (const text of script.thinking ?? []) {
		const delay = script.thinkingDelayMs ?? script.delayMs
		if (delay) await sleep(delay)
		chunk([{ index: 0, delta: { reasoning_content: text }, finish_reason: null }])
		emitted += 1
		if (script.closeSocketAfterChunks && emitted >= script.closeSocketAfterChunks) {
			res.destroy()
			return
		}
	}

	if (script.stallAfterThinking) {
		await new Promise<void>((resolve) => res.once("close", resolve))
		return
	}

	for (const raw of script.rawDeltas ?? []) {
		if (raw.delayMs) await sleep(raw.delayMs)
		chunk([{ index: 0, delta: raw.delta, finish_reason: null }])
	}

	for (const text of script.stream ?? []) {
		const delay = script.textDelayMs ?? script.delayMs
		if (delay) await sleep(delay)
		chunk([{ index: 0, delta: { content: text }, finish_reason: null }])
		emitted += 1
		if (script.closeSocketAfterChunks && emitted >= script.closeSocketAfterChunks) {
			res.destroy()
			return
		}
	}

	// Substitute dynamic ids from previous tool results into scripted tool args.
	const agentId = extractAgentId(body)
	const bashHandles = extractBashHandles(body)
	const firstMcpTool = extractFirstMcpTool(body)
	for (const toolCall of script.toolCalls ?? []) {
		const fn = { ...toolCall.function }
		if (agentId) fn.arguments = fn.arguments.replaceAll("__AGENT_ID__", agentId)
		// Most recent handle first, the one before it second (cohort tests).
		if (bashHandles[0]) fn.arguments = fn.arguments.replaceAll("__BASH_HANDLE__", bashHandles[0])
		if (bashHandles[1]) fn.arguments = fn.arguments.replaceAll("__BASH_HANDLE_2__", bashHandles[1])
		if (firstMcpTool) fn.arguments = fn.arguments.replaceAll("__MCP_FIRST_TOOL__", firstMcpTool)
		chunk([
			{
				index: 0,
				delta: {
					tool_calls: [
						{
							index: toolCall.index ?? 0,
							id: toolCall.id ?? "call_fake",
							type: toolCall.type ?? "function",
							function: fn,
						},
					],
				},
				finish_reason: null,
			},
		])
	}

	// If the script simulates a provider-side error stop reason, emit an
	// SSE chunk with finish_reason: "error" and the raw error string in the
	// delta. pi-ai maps this to stopReason: "error" with errorMessage set to
	// the raw string, which flows through to message_end / showError. This is
	// the path that carries the actual error text (e.g. vLLM internals).
	if (script.streamError) {
		chunk([{ index: 0, delta: { content: script.streamError }, finish_reason: "error" }])
		res.write("data: [DONE]\n\n")
		res.end()
		return
	}

	const finalChunk: Record<string, unknown> = {
		index: 0,
		delta: {},
		finish_reason: script.finishReason ?? (script.toolCalls?.length ? "tool_calls" : "stop"),
	}
	if (script.usage) {
		writeSse(res, {
			id: "chatcmpl_fake",
			object: "chat.completion.chunk",
			created: unixNow(),
			model: responseModel,
			choices: [finalChunk],
			usage: {
				prompt_tokens: script.usage.prompt_tokens,
				completion_tokens: script.usage.completion_tokens,
			},
		})
	} else if (script.guardrailRefusal) {
		writeSse(res, {
			id: "chatcmpl_fake",
			object: "chat.completion.chunk",
			created: unixNow(),
			model: responseModel,
			choices: [finalChunk],
			guardrail_name: script.guardrailRefusal.guardrail_name,
			flagged_checks: script.guardrailRefusal.flagged_checks,
		})
	} else {
		chunk([finalChunk])
	}
	res.write("data: [DONE]\n\n")
	res.end()
}

/** Pull the background bash process handle from a prior bash tool result. */
function extractBashHandles(body: unknown): string[] {
	const messages = asRecord(body).messages
	if (!Array.isArray(messages)) return []
	// Distinct handles, most recent first: __BASH_HANDLE__ is the latest,
	// __BASH_HANDLE_2__ the one before it (multi-process cohort tests).
	const handles: string[] = []
	for (const message of [...messages].reverse()) {
		const record = asRecord(message)
		if (record.role !== "tool") continue
		const text = readMessageContent(record.content)
		// The background bash result carries the handle identity in its
		// facts block (` handle: <uuid>`).
		for (const match of text.matchAll(/ handle: ([0-9a-fA-F-]{8,})/g)) {
			if (match[1] && !handles.includes(match[1])) handles.push(match[1])
		}
	}
	return handles
}

/** Pull the Agent id from prior Agent tool output (`Agent ID: <id>` or `agent_id`). */
function extractAgentId(body: unknown): string | undefined {
	const messages = asRecord(body).messages
	if (Array.isArray(messages)) {
		for (const message of [...messages].reverse()) {
			const fromMessage = extractAgentIdFromValue(message)
			if (fromMessage) return fromMessage
			const content = asRecord(message).content
			const fromContent = extractAgentIdFromText(readMessageContent(content))
			if (fromContent) return fromContent
		}
	}
	return extractAgentIdFromText(JSON.stringify(body ?? ""))
}

/** Pull the first namespaced MCP tool from a prior gateway connect/list result. */
function extractFirstMcpTool(body: unknown): string | undefined {
	return JSON.stringify(body ?? "").match(/-\s*(conformance_[A-Za-z0-9_.-]+)/)?.[1]
}

function extractAgentIdFromValue(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = extractAgentIdFromValue(item)
			if (found) return found
		}
		return undefined
	}
	const record = asRecord(value)
	for (const key of ["agent_id", "agentId"]) {
		const found = parseAgentId(record[key])
		if (found) return found
	}
	return undefined
}

function readMessageContent(content: unknown): string {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	return content
		.map((part) => {
			if (typeof part === "string") return part
			const record = asRecord(part)
			return typeof record.text === "string" ? record.text : ""
		})
		.join("\n")
}

function extractAgentIdFromText(text: string): string | undefined {
	return text.match(/Agent ID:\s*([0-9a-fA-F-]{8,})/)?.[1] ?? text.match(/agent_?id[\\"\s:]+([0-9a-fA-F-]{8,})/i)?.[1]
}

function parseAgentId(value: unknown): string | undefined {
	return typeof value === "string" && /^[0-9a-fA-F-]{8,}$/.test(value) ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

/**
 * Route explicit child-session requests and legacy prompt-marked subagents
 * to the subagent response queue.
 */
const REPLACE_MODE_SUBAGENT_HEADER = "You are a kimchi coding agent sub-agent."

function isSubagentRequest(request: FakeResponseRequest): boolean {
	if (request.headers["x-parent-session-id"] !== undefined) return true
	const messages = asRecord(request.body).messages
	if (!Array.isArray(messages)) return false
	return messages.some((message) => {
		const record = asRecord(message)
		if (record.role !== "system") return false
		const content = readMessageContent(record.content)
		return content.includes("<inherited_system_prompt>") || content.includes(REPLACE_MODE_SUBAGENT_HEADER)
	})
}

/**
 * Select the next scripted response, preferring the subagent queue for
 * subagent requests and the main queue otherwise. Falls back to the other
 * queue when the chosen one is empty to avoid hangs if scripted counts are
 * slightly off. When `subagentQueue` is empty this reduces to the legacy
 * single-queue behaviour.
 */
function pickResponseScript(
	request: FakeResponseRequest,
	mainQueue: FakeResponseScript[],
	subagentQueue: FakeResponseScript[],
): FakeResponseScript {
	const useSubagent = subagentQueue.length > 0 && isSubagentRequest(request)
	const primary = useSubagent ? subagentQueue : mainQueue
	const fallback = useSubagent ? mainQueue : subagentQueue
	return (
		takeResponseScript(primary, request) ??
		takeResponseScript(fallback, request) ?? {
			stream: [isWorkMatchingRequest(request) ? '{"decision":"unknown"}' : "fake response"],
		}
	)
}

/** Latest main-agent chat request, excluding auxiliary calls that carry no tools. */
export function latestAgentChatRequest(requests: readonly FakeResponseRequest[]): FakeResponseRequest | undefined {
	return requests
		.filter(
			(request) =>
				request.url.endsWith("/chat/completions") &&
				request.body !== null &&
				typeof request.body === "object" &&
				"tools" in request.body &&
				Array.isArray(request.body.tools),
		)
		.at(-1)
}

/** Separate matching calls must not consume a scripted assistant turn. */
export function isWorkMatchingRequest(request: FakeResponseRequest): boolean {
	const body = request.body
	if (!body || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages)) return false
	const first = body.messages[0]
	return (
		(first?.role === "system" || first?.role === "developer") &&
		typeof first.content === "string" &&
		/^(Decide whether a user's new message|Compare a new user message|Read a new user's message)/.test(first.content)
	)
}

function takeResponseScript(queue: FakeResponseScript[], request: FakeResponseRequest): FakeResponseScript | undefined {
	const matched = queue.findIndex((script) => script.match?.(request))
	const index =
		matched >= 0 ? matched : isWorkMatchingRequest(request) ? -1 : queue.findIndex((script) => !script.match)
	return index >= 0 ? queue.splice(index, 1)[0] : undefined
}

function unixNow(): number {
	return Math.floor(Date.now() / 1000)
}

function writeCodexResponse(res: ServerResponse, script: FakeResponseScript, body: unknown): void {
	const request = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
	const model = typeof request.model === "string" ? request.model : DEFAULT_MODEL.slug
	const text = (script.stream ?? ["fake response"]).join("")
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
	const response = (status: string, output: unknown[]) => ({
		id: "resp_fake",
		object: "response",
		model,
		status,
		output,
		usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
	})
	const item = (status: string, content: unknown[]) => ({
		type: "message",
		id: "msg_fake",
		role: "assistant",
		status,
		content,
	})
	const toolCalls = script.toolCalls ?? []
	const output: unknown[] = []
	writeSse(res, { type: "response.created", response: response("in_progress", []) })
	// A script with tool calls and no text is a tool-only turn; every other script answers with text.
	if (script.stream || toolCalls.length === 0) {
		const outputIndex = output.length
		writeSse(res, { type: "response.output_item.added", output_index: outputIndex, item: item("in_progress", []) })
		writeSse(res, {
			type: "response.content_part.added",
			item_id: "msg_fake",
			output_index: outputIndex,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		})
		writeSse(res, {
			type: "response.output_text.delta",
			item_id: "msg_fake",
			output_index: outputIndex,
			content_index: 0,
			delta: text,
		})
		const done = item("completed", [{ type: "output_text", text, annotations: [] }])
		writeSse(res, { type: "response.output_item.done", output_index: outputIndex, item: done })
		output.push(done)
	}
	for (const [index, toolCall] of toolCalls.entries()) {
		const outputIndex = output.length
		const callId = toolCall.id ?? `call_fake_${index}`
		const functionCall = (arguments_: string) => ({
			type: "function_call",
			id: `fc_${callId}`,
			call_id: callId,
			name: toolCall.function.name,
			arguments: arguments_,
		})
		writeSse(res, { type: "response.output_item.added", output_index: outputIndex, item: functionCall("") })
		const done = functionCall(toolCall.function.arguments)
		writeSse(res, { type: "response.output_item.done", output_index: outputIndex, item: done })
		output.push(done)
	}
	writeSse(res, { type: "response.completed", response: response("completed", output) })
	res.end()
}

function writeSse(res: ServerResponse, event: unknown): void {
	res.write(`data: ${JSON.stringify(event)}\n\n`)
}

function writeJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
	res.writeHead(status, { ...headers, "Content-Type": "application/json" })
	res.end(JSON.stringify(body))
}

function closeServer(server: Server, sockets: Set<Socket>): Promise<void> {
	for (const socket of sockets) socket.destroy()
	return new Promise((resolve, reject) => {
		server.close((error) => {
			if (error) reject(error)
			else resolve()
		})
	})
}
