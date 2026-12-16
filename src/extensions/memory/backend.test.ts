import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type KimchiConfig, loadConfig } from "../../config.js"
import {
	buildMemoryConfig,
	createMemoryBackend,
	defaultMemoryDir,
	disableMem0Telemetry,
	EXTRACTION_MODEL,
	historyDbPath,
	LOCAL_TELEMETRY_ID,
	MEMORY_CREDENTIALS_ERROR,
	MEMORY_EMBEDDING_DIMS,
	MEMORY_EMBEDDING_MODEL,
	memoryDbPath,
	normalizeMem0SearchResults,
	projectDbPath,
	resolveExtractionModel,
	skipTelemetryIdWrite,
	tagEmbeddingRequests,
} from "./backend.js"
import { MEMORY_REQUEST_TIMEOUT_MS } from "./config.js"
import { RecallDeadline, withRecallDeadline } from "./deadline.js"
import type { SharedEmbedder } from "./embedder.js"
import { usageLedgerPath } from "./usage-ledger.js"

function testConfig(overrides: Partial<KimchiConfig> = {}): KimchiConfig {
	return {
		apiKey: "test-key",
		agentConfigDir: "/agent-config-dir",
		region: "us",
		selfHostedEndpoints: undefined,
		llmEndpoint: "https://gateway.test/openai/v1",
		customLlmEndpoint: undefined,
		maxToolResultChars: 10_000,
		mcpSearchLimit: 5,
		mcpSearch: {
			strategy: "bm25",
			bm25K1: 1.2,
			bm25B: 0.75,
			fieldWeights: { name: 6, description: 2, schemaKey: 1 },
		},
		onboarding: {},
		deviceId: "",
		...overrides,
	}
}

describe("memory search result lifecycle metadata", () => {
	it("preserves valid metadata and validates untrusted payloads", () => {
		const [row] = normalizeMem0SearchResults({
			results: [
				{
					id: "h1",
					memory: "a probable adapter mismatch",
					score: 0.6,
					metadata: { kind: "hypothesis", confidence: 0.4 },
				},
			],
		})
		expect(row).toMatchObject({
			id: "h1",
			memory: "a probable adapter mismatch",
			metadata: { kind: "hypothesis", confidence: 0.4, derived: true, canonical: false },
		})
		const [legacy] = normalizeMem0SearchResults([{ id: "legacy", memory: "an old fact" }])
		expect(legacy).toEqual({ id: "legacy", memory: "an old fact" })
		const [unknown] = normalizeMem0SearchResults([
			{ id: "unknown", memory: "an old fact", metadata: { kind: "whatever" } },
		])
		expect(unknown?.metadata?.kind).toBe("unclassified")
	})
})

describe("buildMemoryConfig", () => {
	it("wires the gateway endpoints by default", () => {
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig())
		expect(config.embedder.provider).toBe("openai")
		expect(config.embedder.config.model).toBe(MEMORY_EMBEDDING_MODEL)
		expect(config.embedder.config.baseURL).toBe("https://gateway.test/openai/v1")
		expect(config.embedder.config.apiKey).toBe("test-key")
		expect(config.llm.provider).toBe("openai")
		expect(config.llm.config.model).toBe(EXTRACTION_MODEL)
		expect(config.llm.config.apiKey).toBe("test-key")
		expect(config.vectorStore.provider).toBe("memory")
		expect(config.vectorStore.config.dbPath).toBe("/tmp/mem.db")
	})

	it("caps the mem0 llm request with MEMORY_REQUEST_TIMEOUT_MS", () => {
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig())
		expect(config.llm.config.timeout).toBe(MEMORY_REQUEST_TIMEOUT_MS)
	})

	it("uses the user-configured llmEndpoint when set", () => {
		const config = buildMemoryConfig(
			{ dbPath: "/tmp/mem.db" },
			testConfig({ llmEndpoint: "https://private.test/v1", customLlmEndpoint: "https://private.test/v1" }),
		)
		expect(config.embedder.config.baseURL).toBe("https://private.test/v1")
		expect(config.llm.config.baseURL).toBe("https://private.test/v1")
	})

	it("endpoint overrides replace only their endpoint", () => {
		const config = buildMemoryConfig(
			{
				dbPath: "/tmp/mem.db",
				embedder: { baseURL: "http://127.0.0.1:9/v1", apiKey: "stub-key", model: "stub-model" },
			},
			testConfig(),
		)
		expect(config.embedder.config.baseURL).toBe("http://127.0.0.1:9/v1")
		expect(config.embedder.config.apiKey).toBe("stub-key")
		expect(config.embedder.config.model).toBe("stub-model")
		// LLM untouched — still gateway-wired.
		expect(config.llm.config.baseURL).toBe("https://gateway.test/openai/v1")
		expect(config.llm.config.apiKey).toBe("test-key")
	})

	it("a shared embedder rides in through the langchain provider", () => {
		const shared: SharedEmbedder = {
			embedQuery: async () => [1, 2, 3],
			embedDocuments: async (texts) => texts.map(() => [1, 2, 3]),
		}
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db", sharedEmbedder: shared }, testConfig())
		// mem0's LangchainEmbedder delegates to any embedQuery/embedDocuments
		// object passed as config.model — the seam that lets several stores
		// share one deduping gateway client.
		expect(config.embedder.provider).toBe("langchain")
		expect(config.embedder.config.model).toBe(shared)
		// The store schema still needs the resolved dimension.
		expect(config.vectorStore.config.dimension).toBe(MEMORY_EMBEDDING_DIMS)
	})

	it("mem0 itself accepts the langchain-provider config around a shared embedder", async () => {
		const shared: SharedEmbedder = {
			embedQuery: async (text) => [text.length],
			embedDocuments: async (texts) => texts.map((t) => [t.length]),
		}
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db", sharedEmbedder: shared }, testConfig())
		// The remaining untested hops, exercised against the real mem0 module
		// (importable under Node; only `new Memory(...)` needs Bun/SQLite, and
		// the full search path was live-verified via kimchi-tmux): the config
		// shape must survive mem0's zod validation, and EmbedderFactory must
		// construct a LangchainEmbedder that delegates to the plain object —
		// a rejection in either place would only surface at runtime in Bun,
		// degrading the whole memory feature to searcherFailed.
		disableMem0Telemetry()
		const { MemoryConfigSchema, EmbedderFactory } = await import("mem0ai/oss")
		const parsed = MemoryConfigSchema.parse(config)
		expect(parsed.embedder.provider).toBe("langchain")
		const embedder = EmbedderFactory.create(parsed.embedder.provider, parsed.embedder.config)
		await expect(embedder.embed("probe")).resolves.toEqual([5])
		await expect(embedder.embedBatch(["ab", "cde"])).resolves.toEqual([[2], [3]])
	})

	it("sizes the store schema only — the embeddings API never gets a dimensions param", () => {
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig())
		// bge-m3 rejects the OpenAI `dimensions` (Matryoshka) request
		// parameter; its native output already matches the store schema.
		expect(config.embedder.config.embeddingDims).toBeUndefined()
		expect(config.vectorStore.config.dimension).toBe(MEMORY_EMBEDDING_DIMS)
	})

	it("pins the history store next to the vector store, never cwd", () => {
		const config = buildMemoryConfig({ dbPath: "/tmp/scope/memory.db" }, testConfig())
		expect(config.historyStore?.provider).toBe("sqlite")
		expect(config.historyStore?.config.historyDbPath).toBe("/tmp/scope/memory-history.db")
	})
})

describe("embedding endpoint configuration", () => {
	// The env knobs (MEMORY_EMBEDDING_* and the third-party provider key)
	// were removed — the model and dims come from the kimchi config file
	// (memoryEmbedding.model / .dims) or stay pinned.
	// This guards that leftover env from old setups neither redirects nor
	// breaks anything.
	it("ignores leftover MEMORY_EMBEDDING_* / third-party env from old setups", () => {
		process.env.MEMORY_EMBEDDING_MODEL = "text-embedding-3-large"
		process.env.MEMORY_EMBEDDING_BASE_URL = "https://provider.test/api/v1"
		process.env.MEMORY_EMBEDDING_API_KEY = "stale-key"
		process.env.MEMORY_EMBEDDING_DIMS = "3072"
		process.env.OLD_PROVIDER_API_KEY = "stale-key"
		try {
			const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig())
			expect(config.embedder.config.baseURL).toBe("https://gateway.test/openai/v1")
			expect(config.embedder.config.apiKey).toBe("test-key")
			expect(config.embedder.config.model).toBe(MEMORY_EMBEDDING_MODEL)
			expect(config.embedder.config.embeddingDims).toBeUndefined()
			expect(config.vectorStore.config.dimension).toBe(MEMORY_EMBEDDING_DIMS)
		} finally {
			delete process.env.MEMORY_EMBEDDING_MODEL
			delete process.env.MEMORY_EMBEDDING_BASE_URL
			delete process.env.MEMORY_EMBEDDING_API_KEY
			delete process.env.MEMORY_EMBEDDING_DIMS
			delete process.env.OLD_PROVIDER_API_KEY
		}
	})

	it("applies memoryEmbedding.model and .dims from the config file", () => {
		const config = buildMemoryConfig(
			{ dbPath: "/tmp/mem.db" },
			testConfig({ memoryEmbedding: { model: "text-embedding-3-large", dims: 3072 } }),
		)
		expect(config.embedder.config.model).toBe("text-embedding-3-large")
		expect(config.embedder.config.embeddingDims).toBeUndefined()
		expect(config.vectorStore.config.dimension).toBe(3072)
		// The gateway base URL and key are unchanged.
		expect(config.embedder.config.baseURL).toBe("https://gateway.test/openai/v1")
		expect(config.embedder.config.apiKey).toBe("test-key")
	})

	it("applies memoryExtraction.model to the mem0 llm config", () => {
		const config = buildMemoryConfig(
			{ dbPath: "/tmp/mem.db" },
			testConfig({ memoryExtraction: { model: "glm-5.3-flash" } }),
		)
		expect(config.llm.config.model).toBe("glm-5.3-flash")
		// The embedder is untouched by the extraction setting.
		expect(config.embedder.config.model).toBe(MEMORY_EMBEDDING_MODEL)
	})

	it("falls back to the pinned defaults without the config section", () => {
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig())
		expect(config.embedder.config.model).toBe(MEMORY_EMBEDDING_MODEL)
		expect(config.embedder.config.embeddingDims).toBeUndefined()
		expect(config.vectorStore.config.dimension).toBe(MEMORY_EMBEDDING_DIMS)
	})

	it("programmatic overrides win over the config file per-field", () => {
		const config = buildMemoryConfig(
			{ dbPath: "/tmp/mem.db", embedder: { model: "stub-model" } },
			testConfig({ memoryEmbedding: { model: "text-embedding-3-large", dims: 3072 } }),
		)
		expect(config.embedder.config.model).toBe("stub-model")
		// Dims have no programmatic seam — the config file still supplies them
		// (to the vector store schema; never to the API request).
		expect(config.embedder.config.embeddingDims).toBeUndefined()
		expect(config.vectorStore.config.dimension).toBe(3072)
	})
})

describe("config-file values reach the memory backend", () => {
	it("loadConfig output feeds buildMemoryConfig's embedder and store schema", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "kimchi-memcfg-"))
		const configPath = join(tempDir, "config.json")
		try {
			writeFileSync(
				configPath,
				JSON.stringify({
					apiKey: "file-key",
					memoryEmbedding: { model: "text-embedding-3-large", dims: 3072 },
					memoryExtraction: { model: "glm-5.3-flash" },
				}),
			)
			// The full chain a real session runs: the config file is loaded,
			// and the loaded config feeds the backend construction.
			const loaded = loadConfig({ configPath })
			const memConfig = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, loaded)
			expect(memConfig.embedder.config.model).toBe("text-embedding-3-large")
			expect(memConfig.embedder.config.embeddingDims).toBeUndefined()
			expect(memConfig.vectorStore.config.dimension).toBe(3072)
			expect(memConfig.llm.config.model).toBe("glm-5.3-flash")
		} finally {
			rmSync(tempDir, { recursive: true, force: true })
		}
	})
})

describe("memory paths", () => {
	it("scopes databases under the kimchi memory dir", () => {
		expect(memoryDbPath("personal")).toBe(join(defaultMemoryDir(), "personal", "memory.db"))
		expect(defaultMemoryDir()).toBe(join(homedir(), ".config", "kimchi", "memory"))
	})

	it("rejects path-escaping scope ids", () => {
		expect(() => memoryDbPath("personal/../../evil")).toThrow(/invalid memory scope id/)
		expect(() => memoryDbPath("../evil")).toThrow(/invalid memory scope id/)
		expect(() => memoryDbPath("")).toThrow(/invalid memory scope id/)
	})

	it("derives the history db path from any db filename", () => {
		expect(historyDbPath("/a/b/memory.db")).toBe("/a/b/memory-history.db")
		expect(historyDbPath("/tmp/mem.db")).toBe("/tmp/mem-history.db")
		expect(historyDbPath("/tmp/nosuffix")).toBe("/tmp/nosuffix-history.db")
	})

	it("places project stores under projects/<owner>/<name>/", () => {
		expect(projectDbPath("castai/kimchi")).toBe(`${defaultMemoryDir()}/projects/castai/kimchi/memory.db`)
		expect(projectDbPath("myrepo")).toBe(`${defaultMemoryDir()}/projects/myrepo/memory.db`)
	})

	it("rejects invalid project scope ids", () => {
		expect(() => projectDbPath("../evil")).toThrow(/invalid project scope id/)
		expect(() => projectDbPath("a/b/c/d/e")).toThrow(/invalid project scope id/)
		expect(() => projectDbPath("")).toThrow(/invalid project scope id/)
	})
})

describe("createMemoryBackend", () => {
	it("rejects with a clear error when no gateway credential resolves", async () => {
		// Isolate from the ambient agent dir — a developer shell's real login
		// (auth.json) is a valid credential source since the SSO fix.
		const emptyAgentDir = mkdtempSync(join(tmpdir(), "memory-no-agent-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", emptyAgentDir)
		try {
			await expect(createMemoryBackend({ dbPath: "/tmp/mem.db" }, testConfig({ apiKey: "" }))).rejects.toThrow(
				MEMORY_CREDENTIALS_ERROR,
			)
		} finally {
			vi.unstubAllEnvs()
			rmSync(emptyAgentDir, { recursive: true, force: true })
		}
	})

	it("requires the Bun runtime when constructing under Node (vitest)", async () => {
		// The SQLite store constructs better-sqlite3, which resolves to
		// shims/better-sqlite3 — loadable under Node, but it can only
		// construct databases under Bun (bun:sqlite). This asserts the
		// clear-error contract; the real round-trip is backend.check.ts
		// under `pnpm run memory:check`.
		await expect(createMemoryBackend({ dbPath: "/tmp/mem.db" }, testConfig())).rejects.toThrow(
			/Bun runtime \(bun:sqlite\)/,
		)
	})

	describe("mem0 telemetry opt-out", () => {
		const restore = (prev: string | undefined): void => {
			if (prev === undefined) {
				delete process.env.MEM0_TELEMETRY
			} else {
				process.env.MEM0_TELEMETRY = prev
			}
		}

		it("disables mem0 PostHog telemetry by default (set before the module loads)", async () => {
			const prev = process.env.MEM0_TELEMETRY
			delete process.env.MEM0_TELEMETRY
			try {
				// Rejects under Node (Bun runtime guard), but the env guard is
				// applied before the dynamic import — the side effect we assert.
				await createMemoryBackend({ dbPath: "/tmp/mem.db" }, testConfig()).catch(() => {})
				expect(process.env.MEM0_TELEMETRY).toBe("false")
			} finally {
				restore(prev)
			}
		})

		it("preserves an explicit MEM0_TELEMETRY value", async () => {
			const prev = process.env.MEM0_TELEMETRY
			process.env.MEM0_TELEMETRY = "true"
			try {
				await createMemoryBackend({ dbPath: "/tmp/mem.db" }, testConfig()).catch(() => {})
				expect(process.env.MEM0_TELEMETRY).toBe("true")
			} finally {
				restore(prev)
			}
		})
	})
	describe("skipTelemetryIdWrite", () => {
		afterEach(() => {
			vi.unstubAllEnvs()
		})

		it("stamps a local id when telemetry is disabled, so mem0 never writes one into the store", () => {
			vi.stubEnv("MEM0_TELEMETRY", "false")
			const memory = { telemetryId: "anonymous" }
			skipTelemetryIdWrite(memory)
			expect(memory.telemetryId).toBe(LOCAL_TELEMETRY_ID)
			// mem0 only looks up (and persists) an id for these two values.
			expect(["anonymous", "anonymous-supabase", ""]).not.toContain(memory.telemetryId)
		})

		it("leaves mem0's own id flow alone when the operator opted in to telemetry", () => {
			vi.stubEnv("MEM0_TELEMETRY", "true")
			const memory = { telemetryId: "anonymous" }
			skipTelemetryIdWrite(memory)
			expect(memory.telemetryId).toBe("anonymous")
		})
	})

	describe("tagEmbeddingRequests", () => {
		it("tags gateway /embeddings requests only — custom endpoints stay untouched", async () => {
			const originalFetch = globalThis.fetch
			const seen: Array<{ url: string; body: Record<string, unknown> }> = []
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				seen.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
				return new Response("{}", { status: 200 })
			})
			try {
				tagEmbeddingRequests("https://gw.test/v1")
				tagEmbeddingRequests("https://gw.test/v1") // idempotent — no double-wrap
				await globalThis.fetch("https://gw.test/v1/embeddings", {
					method: "POST",
					headers: { authorization: "Bearer k" },
					body: JSON.stringify({ input: ["text"], model: "bge-m3" }),
				})
				await globalThis.fetch("https://other-origin.test/api/v1/embeddings", {
					method: "POST",
					headers: { authorization: "Bearer k" },
					body: JSON.stringify({ input: ["text"], model: "openai/text-embedding-3-small" }),
				})
				await globalThis.fetch("https://gw.test/v1/models", { method: "GET" })
				expect(seen).toHaveLength(3)
				// The gateway embeddings request got the tag
				expect(seen[0]?.body.tags).toEqual(["memory:embedding"])
				// A non-gateway origin never receives the usage-tracking tag
				expect(seen[1]?.body.tags).toBeUndefined()
				// The models request is untouched
				expect(seen[2]?.body.tags).toBeUndefined()
			} finally {
				globalThis.fetch = originalFetch
			}
		})

		it("merges a caller-held abort signal with the timeout (AbortSignal.any semantics)", async () => {
			const originalFetch = globalThis.fetch
			let captured: RequestInit | undefined
			globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				captured = init
				return new Response("{}", { status: 200 })
			})
			try {
				tagEmbeddingRequests("https://gw.test/merge/v1")
				const caller = new AbortController()
				await globalThis.fetch("https://gw.test/merge/v1/embeddings", {
					method: "POST",
					body: JSON.stringify({ input: ["x"], model: "bge-m3" }),
					signal: caller.signal,
				})
				// (a) an embeddings request gets a merged signal (never undefined)
				expect(captured?.signal).toBeDefined()
				// (b) the merged signal is not the bare caller signal
				expect(captured?.signal === caller.signal).toBe(false)
				// (c) caller abort propagates through the merge
				caller.abort()
				expect(captured?.signal?.aborted).toBe(true)
			} finally {
				globalThis.fetch = originalFetch
			}
		})

		it("cancels only its own request-scoped recall signal", async () => {
			const originalFetch = globalThis.fetch
			const seen: RequestInit[] = []
			globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(init ?? {})
				return new Response("{}", { status: 200 })
			})
			const own = new RecallDeadline({ scheduledStep: "own", generation: 1, timeoutMs: 100 })
			const peer = new RecallDeadline({ scheduledStep: "peer", generation: 2, timeoutMs: 100 })
			try {
				tagEmbeddingRequests("https://gw.test/scoped/v1")
				const request = (deadline: RecallDeadline): Promise<Response> =>
					withRecallDeadline(deadline, () =>
						globalThis.fetch("https://gw.test/scoped/v1/embeddings", { method: "POST", body: "{}" }),
					)
				await request(own)
				await request(peer)
				own.cancel("droppedStale")
				expect(seen[0]?.signal?.aborted).toBe(true)
				expect(seen[1]?.signal?.aborted).toBe(false)
			} finally {
				own.dispose()
				peer.dispose()
				globalThis.fetch = originalFetch
			}
		})

		it("gateway /embeddings gets the merged signal even with no caller signal; non-embeddings keeps init untouched", async () => {
			const originalFetch = globalThis.fetch
			const seen: Array<{ url: string; init: RequestInit | undefined }> = []
			globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				seen.push({ url: String(input), init })
				return new Response("{}", { status: 200 })
			})
			try {
				tagEmbeddingRequests("https://gw.test/nosig/v1")
				await globalThis.fetch("https://gw.test/nosig/v1/embeddings", {
					method: "POST",
					body: JSON.stringify({ input: ["x"], model: "bge-m3" }),
				})
				await globalThis.fetch("https://gw.test/nosig/v1/models")
				// (d) embeddings without caller signal gets a timeout signal
				expect(seen[0]?.init?.signal).toBeDefined()
				expect(seen[0]?.init?.signal?.aborted).toBe(false)
				// Non-embeddings request passes through with no added signal
				expect(seen[1]?.init?.signal).toBeUndefined()
			} finally {
				globalThis.fetch = originalFetch
			}
		})

		it("records a usage-ledger embedding row without consuming the response body", async () => {
			const originalFetch = globalThis.fetch
			globalThis.fetch = vi.fn(
				async () =>
					new Response(JSON.stringify({ data: [], usage: { prompt_tokens: 7, total_tokens: 7 } }), {
						status: 200,
					}),
			)
			try {
				tagEmbeddingRequests("https://gw.test/v1")
				const returned = await globalThis.fetch("https://gw.test/v1/embeddings", {
					method: "POST",
					headers: { authorization: "Bearer k" },
					body: JSON.stringify({ input: ["text"], model: "bge-m3" }),
				})
				// The SDK's consumer can still read the body — the ledger row read
				// a clone, not the response itself.
				const body = (await returned.json()) as { usage?: { prompt_tokens?: number } }
				expect(body.usage?.prompt_tokens).toBe(7)
			} finally {
				globalThis.fetch = originalFetch
			}
			// The row lands (the clone read is asynchronous — give it a beat).
			await new Promise((resolve) => setTimeout(resolve, 20))
			const lines = readFileSync(usageLedgerPath(), "utf-8")
				.split("\n")
				.filter((line) => line.length > 0)
			const row = JSON.parse(lines[lines.length - 1] ?? "") as Record<string, unknown>
			expect(row).toMatchObject({ kind: "embedding", model: "bge-m3", inputTokens: 7 })
		})
	})
})

describe("embedding request timing", () => {
	it("exposes the current duplicate embedding fallback while preserving its original rejection", async () => {
		const originalFetch = globalThis.fetch
		let requests = 0
		const error = new Error("connection closed")
		globalThis.fetch = vi.fn(async () => {
			requests += 1
			throw error
		})
		const path = usageLedgerPath()
		const before = (existsSync(path) ? readFileSync(path, "utf-8") : "").split("\n").filter((line) => line.length > 0)
		try {
			tagEmbeddingRequests("https://gw.test/v1")
			await expect(
				globalThis.fetch("https://gw.test/v1/embeddings", {
					method: "POST",
					headers: { authorization: "Bearer k" },
					body: JSON.stringify({ model: "bge-m3", input: ["text"] }),
				}),
			).rejects.toBe(error)
		} finally {
			globalThis.fetch = originalFetch
		}
		expect(requests).toBe(2)
		const rows = readFileSync(path, "utf-8")
			.split("\n")
			.filter((line) => line.length > 0)
			.map((line) => JSON.parse(line) as { failed?: boolean; durationMs?: number })
		expect(rows).toHaveLength(before.length + 2)
		for (const row of rows.slice(-2)) expect(row).toMatchObject({ failed: true, durationMs: expect.any(Number) })
	})
})

describe("resolveExtractionModel", () => {
	const gateway = { baseURL: "https://gw.test/v1", apiKey: "k" }
	const okModels = (ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 })

	it("resolves deepseek flash when it is on the gateway list", async () => {
		const fetchImpl = vi
			.fn()
			.mockImplementation(() => Promise.resolve(okModels(["deepseek-v4.1-flash-1214", "glm-5.3-flash", "kimi-k3"])))
		expect(await resolveExtractionModel(gateway, { fetchImpl })).toBe(EXTRACTION_MODEL)
	})

	it("the config-file model is authoritative — no gateway query", async () => {
		const fetchImpl = vi.fn()
		expect(await resolveExtractionModel(gateway, { fetchImpl, configuredModel: "glm-5.3-flash" })).toBe("glm-5.3-flash")
		expect(fetchImpl).not.toHaveBeenCalled()
	})

	it("uses deepseek flash when the model list is unreachable", async () => {
		const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(new Response("boom", { status: 503 })))
		expect(await resolveExtractionModel(gateway, { fetchImpl })).toBe(EXTRACTION_MODEL)
	})

	it("throws a clear error when deepseek flash is unavailable", async () => {
		const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(okModels(["glm-5.3-flash", "kimi-k3"])))
		await expect(resolveExtractionModel(gateway, { fetchImpl })).rejects.toThrow(/is not on the gateway's model list/)
	})
})

describe("resolveExtractionModel no longer calls the auto router", () => {
	const gateway = { baseURL: "https://gw.test/v1", apiKey: "k" }
	const okModels = (ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 })

	it("resolves without any auto-router call", async () => {
		const fetchImpl = vi.fn().mockImplementation(() => Promise.resolve(okModels(["deepseek-v4.1-flash-1214"])))
		expect(await resolveExtractionModel(gateway, { fetchImpl })).toBe("deepseek-v4.1-flash-1214")
		for (const [input] of fetchImpl.mock.calls) {
			expect(String(input)).not.toContain("/v1/route")
		}
	})
})

describe("gateway credential resolution (SSO)", () => {
	let agentDir: string

	function seedAuth(contents: unknown): void {
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify(contents))
	}

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "memory-oauth-"))
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", agentDir)
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(agentDir, { recursive: true, force: true })
	})

	it("buildMemoryConfig falls back to the stored OAuth credential when no API key is configured", () => {
		seedAuth({ "kimchi-dev": { type: "oauth", access: "oauth-access", refresh: "r", orgId: "org-1" } })
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig({ apiKey: "" }))
		expect(config.embedder.config.apiKey).toBe("oauth-access")
		expect(config.llm.config.apiKey).toBe("oauth-access")
	})

	it("buildMemoryConfig prefers the configured API key over the stored OAuth credential", () => {
		seedAuth({ "kimchi-dev": { type: "oauth", access: "oauth-access", refresh: "r", orgId: "org-1" } })
		const config = buildMemoryConfig({ dbPath: "/tmp/mem.db" }, testConfig({ apiKey: "config-key" }))
		expect(config.embedder.config.apiKey).toBe("config-key")
	})

	it("createMemoryBackend throws the shared credentials error with neither key nor SSO login", async () => {
		await expect(createMemoryBackend({ dbPath: "/tmp/mem.db" }, testConfig({ apiKey: "" }))).rejects.toThrow(
			MEMORY_CREDENTIALS_ERROR,
		)
	})
})

describe("tagEmbeddingRequests organization header", () => {
	function stubFetch(): Array<{ url: string; headers: Headers; body?: string }> {
		const seen: Array<{ url: string; headers: Headers; body?: string }> = []
		globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			seen.push({
				url: String(input),
				headers: new Headers(init?.headers),
				body: init?.body ? String(init.body) : undefined,
			})
			return new Response("{}", { status: 200 })
		})
		return seen
	}

	it("adds the SSO org header on gateway-origin requests, honoring a pre-stamped one", async () => {
		const originalFetch = globalThis.fetch
		const seen = stubFetch()
		try {
			tagEmbeddingRequests("https://gw.test/v1", "org-7")
			await globalThis.fetch("https://gw.test/v1/chat/completions", { method: "POST", body: "{}" })
			await globalThis.fetch("https://gw.test/v1/embeddings", {
				method: "POST",
				headers: { "X-CastAi-Organization-Id": "org-stamped" },
				body: JSON.stringify({ input: ["t"] }),
			})
			await globalThis.fetch("https://other-origin.test/v1/embeddings", { method: "POST", body: "{}" })
			expect(seen[0]?.headers.get("x-castai-organization-id")).toBe("org-7")
			// pre-stamped (models.json provider headers) is never clobbered
			expect(seen[1]?.headers.get("x-castai-organization-id")).toBe("org-stamped")
			// other origins are untouched
			expect(seen[2]?.headers.get("x-castai-organization-id")).toBeNull()
			// the embeddings tag still rides along
			expect(JSON.parse(seen[1]?.body ?? "{}").tags).toEqual(["memory:embedding"])
		} finally {
			globalThis.fetch = originalFetch
		}
	})

	it("refreshes state per install call — a later key-based creation stops adding the header", async () => {
		const originalFetch = globalThis.fetch
		const seen = stubFetch()
		try {
			tagEmbeddingRequests("https://gw.test/v1", "org-7")
			tagEmbeddingRequests("https://gw.test/v1") // same wrapper, state now org-less
			await globalThis.fetch("https://gw.test/v1/chat/completions", { method: "POST", body: "{}" })
			expect(seen[0]?.headers.get("x-castai-organization-id")).toBeNull()
		} finally {
			globalThis.fetch = originalFetch
		}
	})
})
