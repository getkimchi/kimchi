/**
 * Memory backend construction: Mem0 OSS with the SQLite vector store
 * (hybrid BM25 + entity + semantic retrieval) and remote embeddings via
 * the kimchi gateway.
 *
 * The SQLite store is what makes mem0's TS SDK do hybrid retrieval — the
 * langchain adapter is semantic-only (see docs/memory-extension.md). The
 * store and mem0's history manager both require better-sqlite3, which does
 * not load under Bun; the shims/better-sqlite3 package (pnpm override)
 * provides it over bun:sqlite.
 *
 * Constructing a backend requires the Bun runtime (bun:sqlite through the
 * shim); vitest on Node can still import this module and test the config
 * builders — same pattern as src/integrations/cursor.ts. The Bun-runtime
 * acceptance check is `pnpm run memory:check` (backend.check.ts).
 */
import { join } from "node:path"
import type { Memory as Mem0Memory, MemoryConfig } from "mem0ai/oss"
import {
	GATEWAY_ORGANIZATION_HEADER,
	gatewayAuthHeaders,
	resolveGatewayCredentials,
} from "../../auth/gateway-credentials.js"
import { type KimchiConfig, loadConfig } from "../../config.js"
import { defaultMemoryDir, MEMORY_REQUEST_TIMEOUT_MS } from "./config.js"
import { mergeRecallSignal } from "./deadline.js"
import type { SharedEmbedder } from "./embedder.js"
import { type MemoryMetadata, readMemoryMetadata } from "./metadata.js"
import { PROJECT_SEGMENT_RE, sanitizeScopeId } from "./scope.js"

/**
 * Thrown when neither a configured API key nor an SSO credential in
 * auth.json can drive the memory gateway calls. Shared by every memory
 * entry point so the message is authored once; mentions both auth
 * paths — the old text misdirected SSO users to the API-key setup.
 */
export const MEMORY_CREDENTIALS_ERROR =
	"memory backend requires gateway credentials — set KIMCHI_API_KEY or run `kimchi setup` (API key), or sign in with Kimchi SSO"

export const MEMORY_EMBEDDING_MODEL = "bge-m3"
export const MEMORY_EMBEDDING_DIMS = 1024

/** One mem0 search hit, narrowed to the fields memory consumers read. */
export interface Mem0SearchHit {
	id: string
	memory: string
	score?: number
	metadata?: MemoryMetadata
}

/**
 * mem0's search returns either a bare array or { results: [...] } depending
 * on the version and call path — unwrap and field-filter once, at every
 * call site, so a mem0 response-shape change is fixed in one place. Hits
 * without an id or memory are dropped (an id-less hit can never be deleted
 * or superseded anyway).
 */
export function normalizeMem0SearchResults(raw: unknown): Mem0SearchHit[] {
	const list = (Array.isArray(raw) ? raw : ((raw as { results?: unknown } | undefined)?.results ?? [])) as Array<{
		id?: string
		memory?: string
		score?: number
		metadata?: unknown
	}>
	return list
		.filter(
			(r): r is { id: string; memory: string; score?: number; metadata?: unknown } =>
				typeof r.id === "string" && typeof r.memory === "string",
		)
		.map((r) => ({
			id: r.id,
			memory: r.memory,
			...(r.score !== undefined ? { score: r.score } : {}),
			...(r.metadata !== undefined ? { metadata: readMemoryMetadata(r.metadata, r.memory) } : {}),
		}))
}

/**
 * Extraction model — resolved against the gateway's live model list at
 * capture-worker start (models deprecate; per-user gateway access varies).
 * deepseek-v4.1-flash-1214 succeeds the previous benchmark-validated
 * extraction model, and the flash tier keeps capture latency low.
 */
export const EXTRACTION_MODEL = "deepseek-v4.1-flash-1214"

/** Options for {@link resolveExtractionModel}. */
export interface ExtractionModelOptions {
	/** Injectable for tests. */
	fetchImpl?: typeof fetch
	/** The config-file override (memoryExtraction.model). When set it is
	 * authoritative: returned without querying the gateway's model list —
	 * the user explicitly chose it. */
	configuredModel?: string
}

/**
 * Resolve the extraction model: the config-file override
 * (memoryExtraction.model in ~/.config/kimchi/config.json) wins;
 * otherwise deepseek-v4.1-flash when it's on the gateway's model list (one
 * cheap call). If the list itself is unreachable, use it anyway — a
 * likely-right model beats failing capture entirely. Throws when the list
 * is reachable and deepseek-v4.1-flash is not on it.
 *
 * Deliberately NOT routed through the auto router: benchmarking showed the
 * router picks models suited to conversation, not to strict-JSON extraction
 * at temperature 0.
 */
export async function resolveExtractionModel(
	gateway: { baseURL: string; apiKey: string; organizationId?: string },
	options: ExtractionModelOptions = {},
): Promise<string> {
	if (options.configuredModel) return options.configuredModel
	const fetchImpl = options.fetchImpl ?? fetch
	const available = await fetchAvailableModelIds(gateway, fetchImpl)
	if (available === undefined) {
		return EXTRACTION_MODEL
	}
	if (available.has(EXTRACTION_MODEL)) return EXTRACTION_MODEL
	throw new Error(
		`extraction model ${EXTRACTION_MODEL} is not on the gateway's model list — the gateway must serve it for memory capture, or set memoryExtraction.model in the kimchi config`,
	)
}

/** The gateway's model ids, or undefined when the list is unreachable. */
async function fetchAvailableModelIds(
	gateway: { baseURL: string; apiKey: string; organizationId?: string },
	fetchImpl: typeof fetch,
): Promise<Set<string> | undefined> {
	try {
		const response = await fetchImpl(
			new URL("models", gateway.baseURL.endsWith("/") ? gateway.baseURL : `${gateway.baseURL}/`),
			{ headers: gatewayAuthHeaders({ token: gateway.apiKey, organizationId: gateway.organizationId }) },
		)
		if (!response.ok) return undefined
		const body = (await response.json()) as { data?: Array<{ id?: string }> }
		return new Set((body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string"))
	} catch {
		// Unreachable list — the resolution degrades to the preferences.
		return undefined
	}
}

import { elapsedRequestMs, requestCancellationMetadata } from "./timing.js"
import { recordUsage } from "./usage-ledger.js"

export const MEMORY_EMBEDDING_TAG = "memory:embedding"

/**
 * Interceptor state, refreshed on every tagEmbeddingRequests call: the
 * SSO org header comes and goes with the login method (re-login to an API
 * key in the same process must stop adding it), while the wrapper itself
 * stays installed (the OpenAI SDK captures the fetch reference at client
 * construction — reinstalling would strand already-constructed clients).
 * Module-level because globalThis.fetch is module-level; the two move
 * together. The org header matches what models.json stamps on every
 * Kimchi provider for SSO, so pre-stamped requests keep their value.
 */
let gatewayInterceptorState: { origin: string | undefined; organizationId: string | undefined } = {
	origin: undefined,
	organizationId: undefined,
}

/**
 * Tag the OpenAI embedder's gateway requests for usage tracking, and
 * carry the SSO organization routing header. mem0's OpenAI embedder/LLM
 * support neither extra body fields nor custom headers through config
 * (the constructor only picks apiKey and baseURL), so the tag is injected
 * by wrapping globalThis.fetch — narrowly: only /embeddings requests to
 * the kimchi gateway get the tag added to their JSON body, in the same
 * payload field the /tags extension sets on session LLM requests, so
 * billing attributes memory traffic through one mechanism. Requests are
 * matched by origin so a request to any other host never receives our
 * usage-tracking tag. Idempotent (won't double-wrap). Applied at every
 * backend creation since the OpenAI SDK may capture the fetch reference at
 * client construction.
 */
export function tagEmbeddingRequests(gatewayBaseUrl: string, organizationId?: string): void {
	gatewayInterceptorState = { origin: requestOrigin(gatewayBaseUrl), organizationId }
	const current = globalThis.fetch as typeof fetch & { _memoryGatewayIntercepted?: boolean }
	if (current._memoryGatewayIntercepted) return
	const original = globalThis.fetch
	const intercepted: typeof fetch & { _memoryGatewayIntercepted?: boolean } = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input?.url ?? "")
		const state = gatewayInterceptorState
		if (!state.origin || requestOrigin(url) !== state.origin) return original(input, init)
		const startedAt = performance.now()
		const providedSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
		let signal = mergeRecallSignal(providedSignal)
		// Headers: only the SSO org routing value, only when missing — a
		// models.json-stamped provider request keeps its own (identical) value.
		let headers: Headers | undefined
		if (state.organizationId) {
			headers = new Headers(init?.headers)
			if (!headers.has(GATEWAY_ORGANIZATION_HEADER)) headers.set(GATEWAY_ORGANIZATION_HEADER, state.organizationId)
		}
		// The embedding model id from the tagged request body (the local usage
		// ledger row's model field).
		let embeddingModel: string | undefined
		if (url.includes("/embeddings")) {
			// The OpenAI SDK default is a ~10-minute per-attempt timeout and
			// mem0's embedder constructor never sets one (see OpenAIEmbedder in
			// mem0ai/oss), and the SDK *does* pass its per-request signal — so
			// MERGE, don't replace (the bound needs to win over the default,
			// and replacing would break the SDK's own retry semantics). One
			// hung gateway socket otherwise parks a capture drain for tens of
			// minutes — long past any external driver abort point. Scope
			// the bound to embedding requests only: gateway session LLM traffic
			// on the same origin needs its longer stream budgets.
			signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(MEMORY_REQUEST_TIMEOUT_MS)])
		}
		if (url.includes("/embeddings") && init?.body) {
			let body: (Record<string, unknown> & { tags?: string[] }) | undefined
			try {
				body = JSON.parse(String(init.body)) as Record<string, unknown> & { tags?: string[] }
			} catch {
				// Not a JSON body — use the original payload below.
			}
			if (body) {
				const tags = Array.isArray(body.tags) ? [...body.tags] : []
				if (!tags.includes(MEMORY_EMBEDDING_TAG)) tags.push(MEMORY_EMBEDDING_TAG)
				if (typeof body.model === "string") embeddingModel = body.model
				const taggedBody = JSON.stringify({ ...body, tags })
				try {
					const response = await (headers
						? original(input, { ...init, headers, body: taggedBody, signal })
						: original(input, { ...init, body: taggedBody, signal }))
					return recordEmbeddingUsage(url, embeddingModel, response, elapsedRequestMs(startedAt))
				} catch (error) {
					logEmbeddingNetworkError(embeddingModel, error, startedAt)
				}
			}
		}
		try {
			const response = await (headers
				? original(input, { ...init, headers, signal })
				: original(input, { ...init, signal }))
			return recordEmbeddingUsage(url, embeddingModel, response, elapsedRequestMs(startedAt))
		} catch (error) {
			if (url.includes("/embeddings")) logEmbeddingNetworkError(embeddingModel, error, startedAt)
			throw error
		}
	}
	intercepted._memoryGatewayIntercepted = true
	globalThis.fetch = intercepted
}

function requestOrigin(url: string): string | undefined {
	try {
		return new URL(url).origin
	} catch {
		return undefined
	}
}

/** Storage paths live in config.ts (config is backend's dependency direction); re-exported for existing importers. */
export { defaultMemoryDir, memoryDbPath } from "./config.js"

/** Record the local usage-ledger row for a gateway embedding response.
 * Usage is read from a CLONE so the SDK's consumer still gets the body;
 * the clone is read asynchronously so the interceptor never blocks the
 * embedding on ledger I/O. Fail-soft by contract (see usage-ledger.ts):
 * recording must never break an embedding. */
function recordEmbeddingUsage(
	url: string,
	model: string | undefined,
	response: Response,
	durationMs: number,
): Response {
	if (!url.includes("/embeddings")) return response
	if (!response.ok) {
		recordUsage({ kind: "embedding", model, failed: true, durationMs })
		return response
	}
	response
		.clone()
		.json()
		.then((parsed) => {
			const usage = parsed as { usage?: { prompt_tokens?: number; total_tokens?: number } }
			recordUsage({ kind: "embedding", model, inputTokens: usage.usage?.prompt_tokens, durationMs })
		})
		.catch(() => {
			// Non-JSON or unreadable clone — nothing to record; the original
			// response is returned intact either way.
		})
	return response
}

function logEmbeddingNetworkError(model: string | undefined, error: unknown, startedAt: number): void {
	recordUsage({
		kind: "embedding",
		model,
		failed: true,
		durationMs: elapsedRequestMs(startedAt),
		...requestCancellationMetadata(error),
	})
}

/**
 * Per-project store path: `projects/<owner>/<name>/memory.db` under the
 * memory root. Project scope ids are `owner/name` segments — validated by
 * sanitizeScopeId (the strict personal regex does not allow slashes).
 */
export function projectDbPath(scopeId: string): string {
	const sanitized = sanitizeScopeId(scopeId)
	if (!sanitized) {
		throw new Error(`invalid project scope id: ${JSON.stringify(scopeId)} (allowed segments: ${PROJECT_SEGMENT_RE})`)
	}
	return join(defaultMemoryDir(), "projects", ...sanitized.split("/"), "memory.db")
}

/**
 * History DB path: the same .kimchi memory directory as the vector store.
 * mem0's default is a cwd-relative memory.db — unconfigured, concurrent
 * sessions collide on it and local runs litter the cwd.
 */
export function historyDbPath(dbPath: string): string {
	return dbPath.endsWith(".db") ? `${dbPath.slice(0, -3)}-history.db` : `${dbPath}-history.db`
}

export interface MemoryEndpointConfig {
	baseURL: string
	apiKey: string
	model: string
}

/** Embedding endpoint plus its vector dimension (the two must move together). */
export interface EmbeddingEndpointConfig extends MemoryEndpointConfig {
	dims: number
}

/**
 * Embedding endpoint: the kimchi gateway with the open-weight model
 * (bge-m3 at 1024 dims) as the default. The model and dimensions are
 * user-configurable via the config file (memoryEmbedding.model /
 * memoryEmbedding.dims in ~/.config/kimchi/config.json); env-var
 * configuration was deliberately removed. The pair must move together — the
 * vector store schema is built from the dims. Programmatic overrides
 * (tests, check scripts) win per-field.
 */
export function resolveEmbeddingEndpoint(
	override: Partial<MemoryEndpointConfig> | undefined,
	gateway: { baseURL: string; apiKey: string },
	config?: { memoryEmbedding?: { model?: string; dims?: number } },
): EmbeddingEndpointConfig {
	const configModel =
		typeof config?.memoryEmbedding?.model === "string" && config.memoryEmbedding.model.length > 0
			? config.memoryEmbedding.model
			: undefined
	return {
		baseURL: override?.baseURL ?? gateway.baseURL,
		apiKey: override?.apiKey ?? gateway.apiKey,
		model: override?.model ?? configModel ?? MEMORY_EMBEDDING_MODEL,
		dims: config?.memoryEmbedding?.dims ?? MEMORY_EMBEDDING_DIMS,
	}
}

export interface MemoryBackendOptions {
	/** SQLite database path for the vector store (see memoryDbPath). */
	dbPath: string
	/** Embedding endpoint override — tests point this at a local stub. */
	embedder?: Partial<MemoryEndpointConfig>
	/** Extraction LLM override — tests point this at a local stub. */
	llm?: Partial<MemoryEndpointConfig>
	/**
	 * A shared deduping embedder (embedder.ts) — several backends created with
	 * the same instance embed each query once instead of once per store. Wins
	 * over the endpoint config when set.
	 */
	sharedEmbedder?: SharedEmbedder
}

function resolveEndpoint(
	override: Partial<MemoryEndpointConfig> | undefined,
	gateway: { baseURL: string; apiKey: string },
	defaultModel: string,
): MemoryEndpointConfig {
	return {
		baseURL: override?.baseURL ?? gateway.baseURL,
		apiKey: override?.apiKey ?? gateway.apiKey,
		model: override?.model ?? defaultModel,
	}
}

/**
 * Build the mem0 MemoryConfig for a backend. Pure — safe to call under
 * vitest on Node.
 */
export function buildMemoryConfig(options: MemoryBackendOptions, config: KimchiConfig = loadConfig()): MemoryConfig {
	// Pure (never throws): a credential-less resolution yields apiKey "",
	// the same keyless shape builders produced from a key-free config.
	const gateway = { baseURL: config.llmEndpoint, apiKey: resolveGatewayCredentials(config).token }
	const embedder = resolveEmbeddingEndpoint(options.embedder, gateway, config)
	const llm = resolveEndpoint(options.llm, gateway, config.memoryExtraction?.model ?? EXTRACTION_MODEL)
	return {
		// A shared embedder rides in through the langchain provider — mem0's
		// LangchainEmbedder delegates to any embedQuery/embedDocuments object,
		// letting several stores share one deduping gateway client.
		//
		// The embedder config deliberately carries no embeddingDims: the OpenAI
		// `dimensions` request parameter is a Matryoshka truncation control,
		// and bge-m3 rejects it outright ("does not support Matryoshka
		// embeddings; dimensions must be unset"). The model's native output
		// already matches the store schema, so the configured dims size the
		// vector store only — they are never sent to the API.
		embedder: options.sharedEmbedder
			? { provider: "langchain", config: { model: options.sharedEmbedder } }
			: {
					provider: "openai",
					config: {
						model: embedder.model,
						baseURL: embedder.baseURL,
						apiKey: embedder.apiKey,
					},
				},
		llm: {
			provider: "openai",
			config: {
				model: llm.model,
				apiKey: llm.apiKey,
				baseURL: llm.baseURL,
				// mem0's OpenAILLM/OpenAIStructuredLLM thread config.timeout into
				// the SDK client (see mem0ai/oss); same bound as the fetch
				// interceptor for the embedder path.
				timeout: MEMORY_REQUEST_TIMEOUT_MS,
			},
		},
		vectorStore: {
			provider: "memory",
			config: {
				dbPath: options.dbPath,
				dimension: embedder.dims,
			},
		},
		historyStore: {
			provider: "sqlite",
			config: {
				historyDbPath: historyDbPath(options.dbPath),
			},
		},
	}
}

/**
 * Disable mem0's OSS PostHog telemetry. Must run before the FIRST import of
 * mem0ai/oss — the flag is read once at module scope. Must be called by
 * every entry point that imports mem0 directly (backend.check.ts, the
 * capture worker).
 */
export function disableMem0Telemetry(): void {
	if (process.env.MEM0_TELEMETRY === undefined) {
		process.env.MEM0_TELEMETRY = "false"
	}
}

/**
 * Whether the operator explicitly disabled mem0's telemetry. One encoding of
 * the parse so the sites cannot drift: mem0 itself treats the env as off only
 * when it lowercases to exactly "false" (no trim, no truthy aliases) — "0",
 * "no", or " FALSE " all mean ON to mem0, so they must mean ON here too.
 */
export function mem0TelemetryDisabled(): boolean {
	return process.env.MEM0_TELEMETRY?.toLowerCase() === "false"
}

/** The id stamped on a telemetry-disabled instance (never leaves the machine). */
export const LOCAL_TELEMETRY_ID = "kimchi-local"

/**
 * Stop mem0's first call from writing its telemetry id into the store.
 *
 * mem0 resolves a telemetry id lazily and persists it (DELETE + INSERT on the
 * vector store's migrations table) synchronously on the calling thread. With
 * telemetry off the id is never used, but the write still runs, and when
 * another process (a capture worker, a second session) holds the store's
 * write lock the SQLite busy_timeout (5 s) freezes the whole event loop —
 * measured as a 5 s stall on the first search of a session. Setting a
 * non-default id makes mem0 skip the lookup and the write.
 *
 * Must run in the same tick as `new Memory(...)`: mem0 starts its async init
 * in the constructor and reads the id after its first await, so assigning
 * after any await is too late. An explicit MEM0_TELEMETRY opt-in keeps mem0's
 * own id, so an operator's analytics stay distinct per install.
 */
export function skipTelemetryIdWrite(memory: { telemetryId: string }): void {
	if (!mem0TelemetryDisabled()) return
	memory.telemetryId = LOCAL_TELEMETRY_ID
}

/**
 * Construct the memory backend. Requires the Bun runtime (the SQLite store
 * loads better-sqlite3, which resolves to our bun:sqlite shim). The
 * mem0ai import is dynamic so the heavy dependency surface loads only
 * when memory is actually used.
 */
export async function createMemoryBackend(
	options: MemoryBackendOptions,
	config: KimchiConfig = loadConfig(),
): Promise<Mem0Memory> {
	// Configured API key or the SSO credential in auth.json
	// (src/auth/gateway-credentials.ts) — both endpoints share the one
	// credential source; an explicit per-endpoint override can still win.
	const credentials = resolveGatewayCredentials(config)
	const gateway = { baseURL: config.llmEndpoint, apiKey: credentials.token }
	const embedder = resolveEmbeddingEndpoint(options.embedder, gateway, config)
	const llm = resolveEndpoint(options.llm, gateway, config.memoryExtraction?.model ?? EXTRACTION_MODEL)
	if (!embedder.apiKey || !llm.apiKey) {
		throw new Error(MEMORY_CREDENTIALS_ERROR)
	}
	// mem0's OSS telemetry phones home to PostHog unless MEM0_TELEMETRY is
	// "false" when the module loads. Memory content and usage must not
	// egress to third parties. An explicitly set value wins, so an operator
	// who opts in deliberately keeps it.
	disableMem0Telemetry()
	tagEmbeddingRequests(config.llmEndpoint, credentials.organizationId)
	const { Memory } = await import("mem0ai/oss")
	const memory = new Memory(buildMemoryConfig(options, config))
	skipTelemetryIdWrite(memory)
	return memory
}
