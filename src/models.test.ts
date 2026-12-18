import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { oauthCredentialFingerprint } from "./auth/refresh-aware-credential.js"
import { OAuthTokenError } from "./cli-auth/oauth.js"
import { isCredentialStale, markCredentialStale, resetCredentialStalenessForTests } from "./credential-staleness.js"
import { AUTO_MODEL_DESCRIPTION } from "./extensions/auto-model/constants.js"
import { ModelRegistry } from "./extensions/orchestration/model-registry/model-registry.js"
import { modelDeprecationsPath, readModelDeprecations } from "./model-deprecation.js"
import {
	__clearModelDescriptionsForTest,
	__clearModelThinkingLevelsForTest,
	__resetModelConfigRefreshForTest,
	buildModelsConfig,
	clearExperimentalApiKey,
	discoverModelsConfig,
	EXPERIMENTAL_API_KEY_PLACEHOLDER,
	getModelDescription,
	getModelLabel,
	getModelThinkingEngageable,
	getModelThinkingLevels,
	getModelVirtualIdentity,
	injectExperimentalProvider,
	isTransientModelsError,
	MODELS_STORE_MALFORMED_MESSAGE,
	ModelsFetchError,
	ModelsJsonValidationError,
	readExperimentalModels,
	refreshModelConfigForLookup,
	registerAutoDescriptionFallback,
	registerDeprecationMarkers,
	registerModelDescription,
	registerModelInfoFromProviders,
	updateModelsConfig,
} from "./models.js"
import { fakeOAuthDeps } from "./modes/acp/ext-methods/oauth-test-utils.js"

// loadConfig() reads the launch-time global config (real HOME). Pin it without
// a region so endpoint derivation (experimental provider, metadata defaults)
// resolves the US URLs regardless of the developer machine's config.
vi.mock("./config.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./config.js")>()
	return {
		...actual,
		// A vi.fn so individual tests can override one call (e.g. the refresh
		// helper's unreadable-config guard).
		loadConfig: vi.fn(
			() =>
				({ apiKey: process.env.KIMCHI_API_KEY ?? "", region: undefined }) as unknown as ReturnType<
					typeof actual.loadConfig
				>,
		),
	}
})

const KIMI: unknown = {
	slug: "kimi-k2.5",
	display_name: "Kimi K2.5",
	provider: "ai-enabler",
	reasoning: true,
	input_modalities: ["text", "image"],
	is_serverless: true,
	limits: { context_window: 262144, max_output_tokens: 262144 },
	// Deliberately unsorted: the CLI must normalize to canonical rank order.
	thinking_levels: ["low", "off", "max", "high"],
}

const GLM: unknown = {
	slug: "glm-5-fp8",
	display_name: "GLM-5 FP8",
	provider: "ai-enabler",
	reasoning: true,
	input_modalities: ["text"],
	is_serverless: true,
	limits: { context_window: 202752, max_output_tokens: 202752 },
	// Curated without `off`: no-thinking is not part of this model's menu.
	thinking_levels: ["low", "high", "max"],
}

const MINIMAX: unknown = {
	slug: "minimax-m3",
	display_name: "MiniMax M3",
	provider: "ai-enabler",
	reasoning: true,
	input_modalities: ["text"],
	is_serverless: true,
	limits: { context_window: 202752, max_output_tokens: 202752 },
	// Curated-none: thinking exists but offers no distinct levels — the
	// backend serves the explicit empty array (omitzero), distinct from an
	// uncurated model's absent field.
	thinking_levels: [],
}

const HAIKU_45_CURATED_NONE: unknown = {
	slug: "claude-haiku-4-5",
	display_name: "Claude Haiku 4.5",
	provider: "anthropic",
	reasoning: true,
	input_modalities: ["text"],
	is_serverless: false,
	limits: { context_window: 200_000, max_output_tokens: 32_000 },
	// Curated-none on a native anthropic model routed via /v1/messages.
	thinking_levels: [],
}

const GPT_51_CURATED_NONE: unknown = {
	slug: "gpt-5.1",
	display_name: "GPT-5.1",
	provider: "openai",
	reasoning: true,
	input_modalities: ["text"],
	is_serverless: true,
	limits: { context_window: 400_000, max_output_tokens: 128_000 },
	// Curated-none on a Responses-API model.
	thinking_levels: [],
}

const SONNET_46: unknown = {
	slug: "claude-sonnet-4-6",
	display_name: "",
	provider: "anthropic",
	reasoning: true,
	input_modalities: ["text", "image"],
	is_serverless: false,
	limits: { context_window: 1_000_000, max_output_tokens: 128_000 },
	// No thinking_levels: the model thinks (reasoning) but the catalog has no
	// discrete levels for it — the THINKING cell falls back to `on`.
}

const OPUS_46: unknown = {
	slug: "claude-opus-4-6",
	display_name: "",
	provider: "anthropic",
	reasoning: true,
	input_modalities: ["text", "image"],
	is_serverless: false,
	limits: { context_window: 1_000_000, max_output_tokens: 128_000 },
}

const CUSTOM_PROVIDER = {
	baseUrl: "https://custom.example/v1",
	apiKey: "custom-key",
	api: "openai-completions",
	authHeader: true,
	models: [
		{
			id: "custom-model",
			name: "Custom Model",
			reasoning: false,
			input: ["text"],
			contextWindow: 8192,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
	],
}

describe("updateModelsConfig", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-models-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempDir)
		vi.stubGlobal("fetch", vi.fn())
		resetCredentialStalenessForTests()
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	})

	// 401 on refresh = dead key, not absent (presence can't tell);
	// auth_status must read logged-out for it.
	describe("credential staleness signaling", () => {
		it("marks the api key stale when the refresh is rejected with 401", async () => {
			vi.mocked(fetch).mockResolvedValueOnce({
				ok: false,
				status: 401,
				statusText: "Unauthorized",
			} as Response)

			// No cache on disk → updateModelsConfig rethrows; the stale mark
			// must survive either path.
			await updateModelsConfig(modelsJsonPath, "dead-key", { sleep: async () => {} }).catch(() => {})

			expect(isCredentialStale("dead-key", "kimchi-dev")).toBe(true)
			// Unrelated keys are untouched.
			expect(isCredentialStale("some-other-key", "kimchi-dev")).toBe(false)
		})

		it("preflights the current OAuth credential instead of reusing a failure from the previous credential", async () => {
			const authPath = join(tempDir, "auth.json")
			const previous = { type: "oauth", access: "old-bearer", refresh: "old-grant", expires: Date.now() - 1 }
			const replacement = {
				...previous,
				access: "new-bearer",
				refresh: "new-grant",
				expires: Date.now() + 3_600_000,
				orgId: "new-org",
			}
			writeFileSync(authPath, JSON.stringify({ "kimchi-dev": replacement }), { mode: 0o600 })
			vi.mocked(fetch).mockResolvedValue(Response.json({ models: [KIMI] }))
			const { installOAuth } = fakeOAuthDeps()

			await expect(
				discoverModelsConfig(modelsJsonPath, "", {
					allowCachedFallback: false,
					refreshOAuth: {
						authPath,
						installOAuth,
						preflight: {
							authPath,
							fingerprint: oauthCredentialFingerprint(previous),
							error: new ModelsError("oauth", "Refresh failed", {
								cause: new OAuthTokenError("Refresh token rejected", { code: "invalid_grant", status: 400 }),
							}),
						},
					},
				}),
			).resolves.toMatchObject({ refreshed: true })
			expect(fetch).toHaveBeenCalledExactlyOnceWith(
				expect.any(String),
				expect.objectContaining({
					headers: expect.objectContaining({
						Authorization: "Bearer new-bearer",
						"X-CastAi-Organization-Id": "new-org",
					}),
				}),
			)
			expect(isCredentialStale(replacement.access, "kimchi-dev")).toBe(false)
		})

		it("does not mark on non-auth failures (500) — a login pane cannot fix those", async () => {
			vi.mocked(fetch).mockResolvedValueOnce({
				ok: false,
				status: 500,
				statusText: "Internal Server Error",
			} as Response)

			await updateModelsConfig(modelsJsonPath, "some-key", { sleep: async () => {} }).catch(() => {})

			expect(isCredentialStale("some-key", "kimchi-dev")).toBe(false)
		})

		// Re-login success wipes all marks (fresh key + revived OAuth).
		it("clears all staleness marks for kimchi-dev when a refresh succeeds", async () => {
			markCredentialStale("dead-key", "kimchi-dev")
			markCredentialStale(undefined, "kimchi-dev")
			vi.mocked(fetch).mockResolvedValueOnce({
				ok: true,
				json: async () => ({ models: [KIMI] }),
			} as Response)

			await updateModelsConfig(modelsJsonPath, "fresh-key", { sleep: async () => {} })

			resetCredentialStalenessForTests()
			expect(isCredentialStale("dead-key", "kimchi-dev")).toBe(false)
			expect(isCredentialStale(undefined, "kimchi-dev")).toBe(false)
		})
	})

	it("writes feed chatgpt entries as kimchi-dev/openai-codex and drops them (and the legacy hardcoded block) when the feed has none", async () => {
		const chatgpt = { ...(KIMI as object), slug: "gpt-5.5", provider: "chatgpt" }
		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI, chatgpt] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })
		let written = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(written.providers["kimchi-dev/openai-codex"].models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5"])

		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })
		written = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(written.providers["kimchi-dev/openai-codex"]).toBeUndefined()
		expect(written.providers["kimchi-dev"]).toBeDefined()
	})

	it("drops a cached block still named openai-codex on refresh", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		config.providers["openai-codex"] = { api: "openai-codex-responses", models: [{ id: "gpt-5.5", name: "GPT-5.5" }] }
		writeFileSync(modelsJsonPath, JSON.stringify(config))

		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })

		expect(JSON.parse(readFileSync(modelsJsonPath, "utf-8")).providers["openai-codex"]).toBeUndefined()
	})

	it("does not resurrect a cached openai-codex block when the refresh fails, but keeps the kimchi-dev/openai-codex rows", async () => {
		const chatgpt = { ...(KIMI as object), slug: "gpt-5.5", provider: "chatgpt" }
		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI, chatgpt] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		config.providers["openai-codex"] = { api: "openai-codex-responses", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] }
		writeFileSync(modelsJsonPath, JSON.stringify(config))
		vi.mocked(fetch).mockRejectedValue(new Error("network down"))

		const result = await discoverModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })

		expect(result.refreshed).toBe(false)
		expect(result.providers["openai-codex"]).toBeUndefined()
		expect(result.providers["kimchi-dev/openai-codex"].models?.map((m) => m.id)).toEqual(["gpt-5.5"])
		expect(result.models.map((m) => m.slug)).not.toContain("gpt-5.4")
	})

	it("keeps an old Codex login's models out of the gateway blocks when the refresh fails", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models: [KIMI] }) } as Response)
		await updateModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		// Shape the pre-gateway Codex login wrote: pi's hardcoded models, no feed provider.
		config.providers["openai-codex"] = {
			baseUrl: "https://chatgpt.com/backend-api",
			api: "openai-codex-responses",
			models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoning: true, input: ["text"], contextWindow: 1, maxTokens: 1 }],
		}
		writeFileSync(modelsJsonPath, JSON.stringify(config))
		vi.mocked(fetch).mockRejectedValue(new Error("network down"))

		const result = await discoverModelsConfig(modelsJsonPath, "key", { sleep: async () => {} })

		expect(result.refreshed).toBe(false)
		expect(result.models.map((m) => m.slug)).not.toContain("gpt-5.4")
		const blockModels = Object.values(result.providers).flatMap((p) => (p.models ?? []).map((m) => m.id))
		expect(blockModels).not.toContain("gpt-5.4")
	})

	it("maps each metadata field into the pi-mono model config", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].apiKey).toBe("$KIMCHI_API_KEY")
		expect(config.providers["kimchi-dev"].models).toEqual([
			{
				id: "kimi-k2.5",
				name: "Kimi K2.5",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 262144,
				maxTokens: 262144,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				provider: "ai-enabler",
				thinkingLevelMap: { off: "none", max: "max", minimal: null, medium: null, xhigh: null },
				// Curated levels persist for the /model and list_models displays.
				thinkingLevels: ["off", "low", "high", "max"],
			},
		])
	})

	it("passes input_modalities through directly", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [GLM] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models[0].input).toEqual(["text"])
	})

	it("routes Anthropic models through the native messages API", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [SONNET_46] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev/anthropic"]).toBeDefined()
		expect(config.providers["kimchi-dev/anthropic"].api).toBe("anthropic-messages")
		expect(config.providers["kimchi-dev/anthropic"].baseUrl).toBe("https://llm.kimchi.dev/anthropic")

		const model = config.providers["kimchi-dev/anthropic"].models[0]
		const upstream = ANTHROPIC_MODELS["claude-sonnet-4-6"]
		expect(model.compat).toEqual(upstream.compat)
		expect(model.thinkingLevelMap).toEqual(upstream.thinkingLevelMap)
	})

	it("leaves compat unset for anthropic models not in the upstream catalog", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				models: [
					{
						slug: "claude-unknown-9",
						display_name: "Claude Unknown 9",
						provider: "anthropic",
						reasoning: true,
						input_modalities: ["text", "image"],
						is_serverless: false,
						limits: { context_window: 1_000_000, max_output_tokens: 128_000 },
					},
				],
			}),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const model = config.providers["kimchi-dev/anthropic"].models[0]
		expect(model).not.toHaveProperty("compat")
		expect(model).not.toHaveProperty("thinkingLevelMap")
	})

	it("sets X-Provider-Type header at the provider level for all kimchi providers", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [SONNET_46, KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		// base kimchi-dev provider routes ai-enabler models
		expect(config.providers["kimchi-dev"].headers["X-Provider-Type"]).toBe("ai-enabler")
		expect(config.providers["kimchi-dev"].headers["User-Agent"]).toMatch(/^kimchi\//)

		// anthropic sub-provider has the header
		expect(config.providers["kimchi-dev/anthropic"].headers["X-Provider-Type"]).toBe("anthropic")
	})

	it("sets no compat for kimi-* ai-enabler models (in-band tools unsupported by the gateway)", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		// Verified against the live gateway (2026-09-30): the ai-enabler path
		// rejects upstream's content-less in-band system message with HTTP 400
		// and silently drops in-band tools even when content is present. Until
		// the gateway honors them, deferredToolsMode would break every stamped
		// reveal — see the note in metadataToModel.
		expect(config.providers["kimchi-dev"].models[0]).not.toHaveProperty("compat")
	})

	it("does not set compat for non-kimi non-claude ai-enabler models", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [GLM] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models[0]).not.toHaveProperty("compat")
	})

	it("maps ai-enabler thinking levels required by the upstream selector", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const model = config.providers["kimchi-dev"].models[0]
		expect(model.thinkingLevelMap).toEqual({
			off: "none",
			max: "max",
			minimal: null,
			medium: null,
			xhigh: null,
		})
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"])
	})

	it("routes claude-* models from non-anthropic providers through openai-completions with compat flags", async () => {
		const CLAUDE_ON_AZURE: unknown = {
			slug: "claude-sonnet-4-6",
			display_name: "",
			provider: "azure_ai",
			reasoning: true,
			input_modalities: ["text", "image"],
			is_serverless: false,
			limits: { context_window: 1_000_000, max_output_tokens: 128_000 },
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [CLAUDE_ON_AZURE] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev/azure_ai"]).toBeDefined()
		expect(config.providers["kimchi-dev/azure_ai"].api).toBe("openai-completions")
		expect(config.providers["kimchi-dev/azure_ai"].baseUrl).toBe("https://llm.kimchi.dev/openai/v1")
		expect(config.providers["kimchi-dev/azure_ai"].models[0].compat).toEqual({
			supportsReasoningEffort: false,
			cacheControlFormat: "anthropic",
			supportsUsageInStreaming: true,
		})
	})

	it("splits ai-enabler models into kimchi-dev and non-ai-enabler models into kimchi-dev/{provider}", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [OPUS_46, GLM, SONNET_46, KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(Object.keys(config.providers)).toEqual(["kimchi-dev", "kimchi-dev/anthropic"])

		// ai-enabler models stay in kimchi-dev
		const devIds = config.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)
		expect(devIds).toEqual(["glm-5-fp8", "kimi-k2.5"])

		// anthropic models go to kimchi-dev/anthropic
		const anthropicIds = config.providers["kimchi-dev/anthropic"].models.map((m: { id: string }) => m.id)
		expect(anthropicIds).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"])

		// kimchi-dev stays on openai-completions; anthropic moves to messages
		expect(config.providers["kimchi-dev"].api).toBe("openai-completions")
		expect(config.providers["kimchi-dev/anthropic"].api).toBe("anthropic-messages")
		expect(config.providers["kimchi-dev/anthropic"].baseUrl).toBe("https://llm.kimchi.dev/anthropic")
	})

	it("uses correct URL, Authorization header, and timeout", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "my-api-key")

		expect(fetch).toHaveBeenCalledWith(
			"https://llm.kimchi.dev/v1/models/metadata?include_in_cli=true",
			expect.objectContaining({
				headers: { Authorization: "Bearer my-api-key" },
				signal: expect.any(AbortSignal),
			}),
		)
	})

	it("uses a provided Kimchi endpoint for metadata fetch and kimchi-dev baseUrl", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "my-api-key", { endpoint: "https://custom.kimchi.example/" })

		expect(fetch).toHaveBeenCalledWith(
			"https://custom.kimchi.example/v1/models/metadata?include_in_cli=true",
			expect.objectContaining({
				headers: { Authorization: "Bearer my-api-key" },
			}),
		)
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].baseUrl).toBe("https://custom.kimchi.example/openai/v1")
	})

	it("returns discovered metadata when fetch succeeds", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, GLM] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		expect(result.models.map((m) => m.slug)).toEqual(["glm-5-fp8", "kimi-k2.5"])
	})

	it("preserves user-added providers when updating models.json", async () => {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers: { custom: { models: [] } } }))
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key", { endpoint: "https://custom.kimchi.example" })

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)).toEqual(["kimi-k2.5"])
		expect(config.providers["kimchi-dev"].baseUrl).toBe("https://custom.kimchi.example/openai/v1")
		expect(config.providers.custom).toEqual({ models: [] })
	})

	it("includes models from non-kimchi providers in the returned list", async () => {
		const OPENAI_MODEL = {
			id: "gpt-4",
			name: "GPT-4",
			reasoning: false,
			input: ["text"],
			contextWindow: 8192,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			provider: "openai",
		}

		writeFileSync(modelsJsonPath, JSON.stringify({ providers: { openai: { models: [OPENAI_MODEL] } } }))
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const slugs = result.models.map((m) => m.slug)
		expect(slugs).toContain("kimi-k2.5")
		expect(slugs).toContain("gpt-4")
	})

	it("reads subscription provider models from existing models.json on startup", async () => {
		const OPENAI_MODEL = {
			id: "o1-pro",
			name: "o1 Pro",
			reasoning: false,
			input: ["text"],
			contextWindow: 200000,
			maxTokens: 100000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			provider: "openai",
		}

		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://llm.kimchi.dev",
						apiKey: "$KIMCHI_API_KEY",
						api: "openai-completions",
						models: [OPENAI_MODEL],
					},
					openai: {
						models: [OPENAI_MODEL],
					},
				},
			}),
		)

		// API returns a different Kimchi model
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const slugs = result.models.map((m) => m.slug)
		expect(slugs).toContain("kimi-k2.5") // from API
		expect(slugs).toContain("o1-pro") // from cached providers

		const written = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(written.providers.openai.models).toHaveLength(1)
	})

	it("throws after exhausting retries on network errors when no cache exists", async () => {
		vi.mocked(fetch).mockRejectedValue(new Error("network error"))
		const error = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} }).catch((e) => e)

		expect(error).toBeInstanceOf(ModelsFetchError)
		expect(isTransientModelsError(error)).toBe(true)
		expect((error as Error).message).toContain("network error")
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it("retries a network error and succeeds on a later attempt", async () => {
		vi.mocked(fetch)
			.mockRejectedValueOnce(new Error("ECONNREFUSED"))
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ models: [KIMI] }),
			} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} })

		expect(fetch).toHaveBeenCalledTimes(2)
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("retries a timeout error and succeeds on a later attempt", async () => {
		vi.mocked(fetch)
			.mockRejectedValueOnce(new Error("The operation timed out."))
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ models: [KIMI] }),
			} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} })

		expect(fetch).toHaveBeenCalledTimes(2)
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("retries a 200 response with an unparseable body and succeeds on a later attempt", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce({
				ok: true,
				headers: { get: () => null },
				json: async () => {
					throw new SyntaxError("Unexpected token < in JSON at position 0")
				},
			} as unknown as Response)
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ models: [KIMI] }),
			} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} })

		expect(fetch).toHaveBeenCalledTimes(2)
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("classifies a persistent unparseable body as transient after exhausting retries", async () => {
		vi.mocked(fetch).mockResolvedValue({
			ok: true,
			headers: { get: () => null },
			json: async () => {
				throw new SyntaxError("Unexpected end of JSON input")
			},
		} as unknown as Response)

		const error = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} }).catch((e) => e)

		expect(error).toBeInstanceOf(ModelsFetchError)
		expect(isTransientModelsError(error)).toBe(true)
		expect((error as Error).message).toContain("Failed to parse models response")
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it("throws on non-ok response when no cached config exists", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: "Unauthorized",
		} as Response)
		await expect(updateModelsConfig(modelsJsonPath, "bad-key")).rejects.toThrow(
			"Failed to fetch models: 401 Unauthorized",
		)
	})

	it("retries a transient 429 and succeeds on a later attempt", async () => {
		vi.mocked(fetch)
			.mockResolvedValueOnce({
				ok: false,
				status: 429,
				statusText: "Too Many Requests",
				headers: { get: () => null },
			} as unknown as Response)
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({ models: [KIMI] }),
			} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} })

		expect(fetch).toHaveBeenCalledTimes(2)
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("classifies a persistent 429 as transient after exhausting retries", async () => {
		vi.mocked(fetch).mockResolvedValue({
			ok: false,
			status: 429,
			statusText: "Too Many Requests",
			headers: { get: () => null },
		} as unknown as Response)

		const error = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} }).catch((e) => e)

		expect(isTransientModelsError(error)).toBe(true)
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it("classifies a 401 as a non-transient error and does not retry", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: false,
			status: 401,
			statusText: "Unauthorized",
		} as Response)

		const error = await updateModelsConfig(modelsJsonPath, "bad-key").catch((e) => e)

		expect(error).toBeInstanceOf(ModelsFetchError)
		expect(isTransientModelsError(error)).toBe(false)
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it("classifies a 403 as a non-transient error and does not retry", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: false,
			status: 403,
			statusText: "Forbidden",
		} as Response)

		const error = await updateModelsConfig(modelsJsonPath, "scopeless-key").catch((e) => e)

		expect(error).toBeInstanceOf(ModelsFetchError)
		expect(isTransientModelsError(error)).toBe(false)
		expect((error as Error).message).toContain("403")
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it("throws on unexpected response shape when no cached config exists", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ data: "unexpected" }),
		} as Response)
		await expect(updateModelsConfig(modelsJsonPath, "test-key")).rejects.toThrow(
			"Unexpected response shape from models API",
		)
	})

	it("throws when API returns empty list and no cached config exists", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [] }),
		} as Response)
		await expect(updateModelsConfig(modelsJsonPath, "test-key")).rejects.toThrow("API returned empty model list")
	})

	it("falls back to cached metadata and non-kimchi providers when fetch fails", async () => {
		const OPENAI_MODEL = {
			id: "gpt-4",
			name: "GPT-4",
			reasoning: false,
			input: ["text"],
			contextWindow: 8192,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			provider: "openai",
		}

		// Seed a successful fetch so the cache is populated.
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, SONNET_46] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		config.providers.openai = { models: [OPENAI_MODEL] }
		writeFileSync(modelsJsonPath, JSON.stringify(config))
		vi.mocked(fetch).mockRejectedValueOnce(new Error("network down"))

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		// Cache round-trip loses is_serverless, so all entries land in the
		// non-serverless group and order alphabetically.
		expect(result.models.map((m) => m.slug)).toEqual(["claude-sonnet-4-6", "gpt-4", "kimi-k2.5"])
	})

	it("falls back to cached metadata after exhausting network retries", async () => {
		const OPENAI_MODEL = {
			id: "gpt-4",
			name: "GPT-4",
			reasoning: false,
			input: ["text"],
			contextWindow: 8192,
			maxTokens: 4096,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			provider: "openai",
		}

		// Seed cache with a successful fetch
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, SONNET_46] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		config.providers.openai = { models: [OPENAI_MODEL] }
		writeFileSync(modelsJsonPath, JSON.stringify(config))
		vi.mocked(fetch).mockClear()

		// All retry attempts fail — proves fallback works after retry exhaustion
		vi.mocked(fetch).mockRejectedValue(new Error("network down"))

		const result = await updateModelsConfig(modelsJsonPath, "test-key", { sleep: async () => {} })

		// Cache + custom provider are returned (alphabetical within the
		// non-serverless group — is_serverless is not persisted).
		expect(result.models.map((m) => m.slug)).toEqual(["claude-sonnet-4-6", "gpt-4", "kimi-k2.5"])
		// Confirms retry exhaustion actually happened (3 attempts, no success)
		expect(fetch).toHaveBeenCalledTimes(3)
	})

	it("falls back to cached metadata when API returns empty list", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("falls back to cached Kimchi models after a 401 without custom providers", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(Response.json({ models: [KIMI] }))
		await updateModelsConfig(modelsJsonPath, "saved-key")
		const original = readFileSync(modelsJsonPath, "utf-8")
		vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401, statusText: "Unauthorized" }))
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const result = await updateModelsConfig(modelsJsonPath, "rejected-key")
		expect(result.models.map((model) => model.slug)).toEqual(["kimi-k2.5"])
		expect(isCredentialStale("rejected-key", "kimchi-dev")).toBe(true)
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("401 Unauthorized"))
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(original)
	})

	it.each([false, true])("preserves custom providers after a Kimchi 401 (Kimchi cache=%s)", async (withKimchiCache) => {
		if (withKimchiCache) {
			vi.mocked(fetch).mockResolvedValueOnce(Response.json({ models: [KIMI] }))
			await updateModelsConfig(modelsJsonPath, "saved-key")
		}
		const config = withKimchiCache ? JSON.parse(readFileSync(modelsJsonPath, "utf-8")) : { providers: {} }
		config.providers.custom = CUSTOM_PROVIDER
		writeFileSync(modelsJsonPath, JSON.stringify(config))
		const original = readFileSync(modelsJsonPath, "utf-8")
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401, statusText: "Unauthorized" }))

		const result = await updateModelsConfig(modelsJsonPath, "expired-kimchi-key")

		expect(result.models.map((model) => model.slug)).toContain("custom-model")
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("401 Unauthorized"))
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(original)
	})

	describe("user-added models in models.json", () => {
		const writeCustomModels = (providers: Record<string, unknown[]>) => {
			const blocks = Object.fromEntries(
				Object.entries(providers).map(([id, models]) => [
					id,
					{ baseUrl: "http://localhost:1234/v1", api: "openai-completions", apiKey: "unused", models },
				]),
			)
			writeFileSync(modelsJsonPath, JSON.stringify({ providers: blocks }))
		}

		it("uses the id as the name when a custom model has no name", async () => {
			writeCustomModels({ "my-local": [{ id: "my-model" }] })

			const result = await updateModelsConfig(modelsJsonPath, "")

			expect(result.models).toEqual([expect.objectContaining({ slug: "my-model", display_name: "my-model" })])
			// The orchestration registry is where a nameless model used to crash startup.
			expect(() => new ModelRegistry(result.models)).not.toThrow()
		})

		it("names the file, provider, model and field when a custom model has no id", async () => {
			writeCustomModels({ "my-local": [{ name: "No Id" }] })

			const error = await updateModelsConfig(modelsJsonPath, "").catch((err: unknown) => err)

			expect(error).toBeInstanceOf(ModelsJsonValidationError)
			expect((error as Error).message).toBe(
				`Invalid custom model in models.json:\n  - provider "my-local", model #1: missing required field "id"\n\nFile: ${modelsJsonPath}`,
			)
		})

		it("reports every invalid custom model before any network call", async () => {
			writeCustomModels({
				"my-local": [{ id: "ok" }, { id: 42 }],
				other: [{ id: "named", name: 5 }],
			})

			const error = await updateModelsConfig(modelsJsonPath, "test-key").catch((err: unknown) => err)

			expect(error).toBeInstanceOf(ModelsJsonValidationError)
			const message = (error as Error).message
			expect(message).toContain('provider "my-local", model #2: field "id":')
			expect(message).toContain('provider "other", model "named" (#1): field "name":')
			expect(message).not.toContain('model "ok"')
			expect(fetch).not.toHaveBeenCalled()
		})
	})

	it("rejects invalid credentials during strict discovery even when custom providers exist", async () => {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers: { custom: CUSTOM_PROVIDER } }))
		const original = readFileSync(modelsJsonPath, "utf-8")
		vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401, statusText: "Unauthorized" }))

		await expect(
			updateModelsConfig(modelsJsonPath, "rejected-key", { allowCachedFallback: false }),
		).rejects.toMatchObject({ status: 401 })
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(original)
	})

	it("does not overwrite cached models.json when fetch fails", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		const original = readFileSync(modelsJsonPath, "utf-8")
		vi.mocked(fetch).mockRejectedValueOnce(new Error("network down"))
		await updateModelsConfig(modelsJsonPath, "test-key")

		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(original)
	})

	it("does not persist an endpoint override into models.json when the refresh fails (no global pollution)", async () => {
		// Seed the cache via a successful gateway fetch → baseUrl = gateway on disk.
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		const original = readFileSync(modelsJsonPath, "utf-8")

		// A project-local override whose metadata endpoint is unreachable → fall back to cache.
		vi.mocked(fetch).mockRejectedValue(new Error("network down"))
		await updateModelsConfig(modelsJsonPath, "test-key", {
			endpoint: "https://project-override.example",
			sleep: async () => {},
		})

		// models.json is a GLOBAL file; a project-local llmEndpoint must never be written into it.
		// The override is applied in-memory by the login extension, so the file stays byte-for-byte
		// and keeps pointing at the gateway. Guards the disk-write regression from #814.
		const after = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(after.providers["kimchi-dev"].baseUrl).toBe("https://llm.kimchi.dev/openai/v1")
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(original)
	})

	it("prefixes a scheme-less endpoint with https:// for the metadata URL and kimchi-dev baseUrl", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key", { endpoint: "example.com" })

		// A bare "example.com" would otherwise be an invalid request URL that the HTTP layer
		// silently drops, falling back to the gateway (the original #814 bug).
		expect(fetch).toHaveBeenCalledWith(
			"https://example.com/v1/models/metadata?include_in_cli=true",
			expect.objectContaining({ headers: { Authorization: "Bearer test-key" } }),
		)
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].baseUrl).toBe("https://example.com/openai/v1")
	})

	it("creates nested directories if they do not exist", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		const nestedPath = join(tempDir, "a", "b", "models.json")
		await updateModelsConfig(nestedPath, "test-key")

		expect(existsSync(nestedPath)).toBe(true)
	})

	it("returns non-kimchi provider models without fetching when apiKey is empty", async () => {
		const OPENAI_MODEL = {
			id: "gpt-4o",
			name: "GPT-4o",
			reasoning: false,
			input: ["text", "image"],
			contextWindow: 128000,
			maxTokens: 16384,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			provider: "openai",
		}
		writeFileSync(modelsJsonPath, JSON.stringify({ providers: { openai: { models: [OPENAI_MODEL] } } }))

		const result = await updateModelsConfig(modelsJsonPath, "")

		expect(result.models.map((m) => m.slug)).toEqual(["gpt-4o"])
		expect(fetch).not.toHaveBeenCalled()
	})

	it("returns empty models without fetching when apiKey is empty and no cache exists", async () => {
		const result = await updateModelsConfig(modelsJsonPath, "")

		expect(result).toEqual({ models: [] })
		expect(fetch).not.toHaveBeenCalled()
		expect(existsSync(modelsJsonPath)).toBe(false)
	})

	it("filters out sunset models from models.json and returned list", async () => {
		const sunsetModel = {
			slug: "old-model",
			display_name: "Old Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
			sunset_at: "2020-01-01T00:00:00Z",
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, sunsetModel] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const writtenIds = config.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)
		expect(writtenIds).toEqual(["kimi-k2.5"])
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("warns when all API models are sunset", async () => {
		const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
		const sunsetModel = {
			slug: "old-model",
			display_name: "Old Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
			sunset_at: "2020-01-01T00:00:00Z",
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [sunsetModel] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		expect(consoleWarnSpy).toHaveBeenCalledWith(
			expect.stringContaining("All models from the API are deprecated or sunset"),
		)
		expect(result.models).toHaveLength(0)
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models).toHaveLength(0)
		consoleWarnSpy.mockRestore()
	})

	it("throws without changing models.json when strict fresh discovery finds no active Kimchi models", async () => {
		const existingConfig = {
			providers: {
				openai: { models: [{ id: "gpt-4o", name: "GPT-4o", provider: "openai" }] },
				"kimchi-dev": { models: [{ id: "old-kimchi", name: "Old Kimchi", provider: "ai-enabler" }] },
			},
		}
		writeFileSync(modelsJsonPath, JSON.stringify(existingConfig, null, "\t"), "utf-8")
		const before = readFileSync(modelsJsonPath, "utf-8")
		const sunsetModel = {
			slug: "old-model",
			display_name: "Old Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
			sunset_at: "2020-01-01T00:00:00Z",
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [sunsetModel] }),
		} as Response)

		await expect(updateModelsConfig(modelsJsonPath, "test-key", { requireActiveModels: true })).rejects.toThrow(
			"No active Kimchi models are available for this API key",
		)

		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(before)
	})

	it("treats models without deprecation fields as active", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models).toHaveLength(1)
		expect(result.models.map((m) => m.slug)).toEqual(["kimi-k2.5"])
	})

	it("preserves deprecated models in models.json and returned list", async () => {
		const deprecatedModel = {
			slug: "deprecated-model",
			display_name: "Deprecated Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
			deprecated_at: "2099-01-01T00:00:00Z",
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, deprecatedModel] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const writtenIds = config.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)
		expect(writtenIds).toContain("deprecated-model")
		expect(result.models.map((m) => m.slug)).toContain("deprecated-model")
	})

	it("keeps announced and past-deprecated models until sunset, drops only sunset, and persists deprecation to the sidecar", async () => {
		const freshModel = {
			slug: "fresh-model",
			display_name: "Fresh Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
		}
		const announcedModel = {
			slug: "old-model",
			display_name: "Old Model",
			provider: "ai-enabler",
			reasoning: false,
			input_modalities: ["text"],
			is_serverless: true,
			limits: { context_window: 100_000, max_output_tokens: 4096 },
			deprecated_at: "2099-01-01T00:00:00Z",
			replacement_model: "new-model",
		}
		// Past deprecated_at, future sunset_at: still listed and served
		// (proxy translates to the replacement), so the harness keeps it.
		const pastDeprecatedModel = {
			...announcedModel,
			slug: "in-window-model",
			deprecated_at: "2020-01-01T00:00:00Z",
			sunset_at: "2099-01-01T00:00:00Z",
		}
		const sunsetModel = { ...announcedModel, slug: "gone-model", sunset_at: "2020-01-01T00:00:00Z" }
		// Sunset-only record (vendor retirement, no announced deprecation):
		// joins the de-emphasized tail with the deprecated entries.
		const retiringModel = {
			...announcedModel,
			slug: "aaa-retiring-model",
			deprecated_at: undefined,
			replacement_model: undefined,
			sunset_at: "2099-01-01T00:00:00Z",
		}
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [announcedModel, pastDeprecatedModel, sunsetModel, freshModel, retiringModel] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		// Announced models stay available with their deprecation fields intact.
		const model = result.models.find((m) => m.slug === "old-model")
		expect(model?.deprecated_at).toBe("2099-01-01T00:00:00Z")
		expect(model?.replacement_model).toBe("new-model")
		// Past-deprecated-but-not-sunset models stay listed (served until sunset).
		const inWindow = result.models.find((m) => m.slug === "in-window-model")
		expect(inWindow?.sunset_at).toBe("2099-01-01T00:00:00Z")
		// Entries with any deprecation signal (announced, past, or
		// sunset-only) sort after active ones, alphabetically within the group.
		const slugs = result.models.map((m) => m.slug)
		expect(slugs).toEqual(["fresh-model", "aaa-retiring-model", "in-window-model", "old-model"])
		// Past-sunset models are excluded from the active list.
		expect(result.models.some((m) => m.slug === "gone-model")).toBe(false)

		// Sidecar holds all entries: vanishing models keep replacement info.
		const sidecar = readModelDeprecations(modelsJsonPath)
		expect(sidecar.get("old-model")?.replacement_model).toBe("new-model")
		expect(sidecar.get("in-window-model")?.replacement_model).toBe("new-model")
		expect(sidecar.get("gone-model")?.replacement_model).toBe("new-model")
	})
})

describe("readExistingProviders strips kimchi-experimental", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-models-exp-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubGlobal("fetch", vi.fn())
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("clobbers kimchi-experimental on the next updateModelsConfig call", async () => {
		// Simulate a previous run that left kimchi-experimental in models.json
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"kimchi-experimental": {
						baseUrl: "https://llm.kimchi.dev/experimental/openai/v1",
						apiKey: "some-key",
						api: "openai-completions",
						authHeader: true,
						headers: {},
						models: [],
					},
				},
			}),
		)

		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-experimental"]).toBeUndefined()
	})
})

describe("injectExperimentalProvider", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-inject-exp-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubGlobal("fetch", vi.fn())
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("is a no-op when kimchi-dev is absent", () => {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers: {} }))
		injectExperimentalProvider(modelsJsonPath, "test-api-key")
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-experimental"]).toBeUndefined()
	})

	it("copies the kimchi-dev block with kimchi-experimental baseUrl", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")

		injectExperimentalProvider(modelsJsonPath, "test-api-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const dev = config.providers["kimchi-dev"]
		const exp = config.providers["kimchi-experimental"]

		expect(exp).toBeDefined()
		expect(exp.baseUrl).toBe("https://llm.kimchi.dev/experimental/openai/v1")
		expect(exp.apiKey).toBe(EXPERIMENTAL_API_KEY_PLACEHOLDER)
		expect(exp.api).toBe(dev.api)
		expect(exp.authHeader).toBe(dev.authHeader)
		expect(exp.models).toEqual(dev.models)
		// Indirection only: the raw passed key never lands in the file.
		expect(readFileSync(modelsJsonPath, "utf-8")).not.toContain("test-api-key")
	})

	it("preserves other providers when injecting", async () => {
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://llm.kimchi.dev/openai/v1",
						apiKey: "KIMCHI_API_KEY",
						api: "openai-completions",
						authHeader: true,
						headers: {},
						models: [],
					},
					"my-custom": { baseUrl: "https://custom.example.com", models: [] },
				},
			}),
		)

		injectExperimentalProvider(modelsJsonPath, "test-api-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["my-custom"]).toBeDefined()
		expect(config.providers["kimchi-experimental"]).toBeDefined()
	})

	it("is a no-op when models.json does not exist", () => {
		injectExperimentalProvider(modelsJsonPath, "test-api-key")
		expect(existsSync(modelsJsonPath)).toBe(false)
	})
})

describe("clearExperimentalApiKey", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-clear-exp-test-"))
		modelsJsonPath = join(tempDir, "models.json")
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
	})

	it("scrubs a legacy raw key to the placeholder and preserves every unrelated provider and field", async () => {
		const legacy = {
			providers: {
				"kimchi-dev": {
					baseUrl: "https://llm.kimchi.dev/openai/v1",
					apiKey: "$KIMCHI_API_KEY",
					api: "openai-completions",
					headers: { "User-Agent": "kimchi/test" },
					models: [{ id: "kimi-k2.5", name: "Kimi K2.5" }],
				},
				"kimchi-experimental": {
					baseUrl: "https://llm.kimchi.dev/experimental/openai/v1",
					apiKey: "fake-legacy-raw-key",
					api: "openai-completions",
					models: [{ id: "kimi-k2.5-exp", name: "Kimi K2.5 Exp" }],
				},
				"my-custom": {
					baseUrl: "https://custom.example.com",
					apiKey: "fake-unrelated-key",
					models: [{ id: "custom-model", name: "Custom" }],
				},
			},
		}
		writeFileSync(modelsJsonPath, JSON.stringify(legacy, null, 2))

		await clearExperimentalApiKey(modelsJsonPath)

		const after = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(after.providers["kimchi-experimental"].apiKey).toBe(EXPERIMENTAL_API_KEY_PLACEHOLDER)
		expect(after.providers["kimchi-experimental"].baseUrl).toBe("https://llm.kimchi.dev/experimental/openai/v1")
		expect(after.providers["kimchi-experimental"].models).toEqual(legacy.providers["kimchi-experimental"].models)
		expect(after.providers["kimchi-dev"]).toEqual(legacy.providers["kimchi-dev"])
		expect(after.providers["my-custom"]).toEqual(legacy.providers["my-custom"])
		// No residue anywhere in the file — a restart with no explicit login
		// has no offline path back to the removed raw key.
		expect(readFileSync(modelsJsonPath, "utf-8")).not.toContain("fake-legacy-raw-key")
	})

	it("preserves a restricted 0600 file mode while scrubbing the raw experimental key", async () => {
		const legacy = {
			providers: {
				"kimchi-dev": {
					baseUrl: "https://llm.kimchi.dev/openai/v1",
					apiKey: "$KIMCHI_API_KEY",
					api: "openai-completions",
					models: [{ id: "kimi-k2.5", name: "Kimi K2.5" }],
				},
				"kimchi-experimental": {
					baseUrl: "https://llm.kimchi.dev/experimental/openai/v1",
					apiKey: "fake-legacy-raw-key",
					api: "openai-completions",
					models: [{ id: "kimi-k2.5-exp", name: "Kimi K2.5 Exp" }],
				},
				"my-custom": {
					baseUrl: "https://custom.example.com",
					apiKey: "fake-unrelated-key",
					models: [{ id: "custom-model", name: "Custom" }],
				},
			},
		}
		writeFileSync(modelsJsonPath, JSON.stringify(legacy, null, 2))
		chmodSync(modelsJsonPath, 0o600)

		await clearExperimentalApiKey(modelsJsonPath)

		const after = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(after.providers["kimchi-experimental"].apiKey).toBe(EXPERIMENTAL_API_KEY_PLACEHOLDER)
		expect(after.providers["kimchi-experimental"].baseUrl).toBe("https://llm.kimchi.dev/experimental/openai/v1")
		expect(after.providers["kimchi-experimental"].models).toEqual(legacy.providers["kimchi-experimental"].models)
		expect(after.providers["kimchi-dev"]).toEqual(legacy.providers["kimchi-dev"])
		expect(after.providers["my-custom"]).toEqual(legacy.providers["my-custom"])
		expect(readFileSync(modelsJsonPath, "utf-8")).not.toContain("fake-legacy-raw-key")
		// The atomic replace must not loosen the caller-tightened mode to the
		// umask-derived default (commonly 0644), which would expose the
		// unrelated provider keys left behind in the same file.
		expect(statSync(modelsJsonPath).mode & 0o777).toBe(0o600)
	})

	it("fails closed on a corrupted 0600 store with the fixed secret-free error, no rewrite, and no mode change", async () => {
		const content = '{ "providers": { "kimchi-experimental": { "apiKey": "fake-legacy-raw-key", "baseUrl": "h'
		writeFileSync(modelsJsonPath, content)
		chmodSync(modelsJsonPath, 0o600)

		const error = await clearExperimentalApiKey(modelsJsonPath).then(
			() => undefined,
			(err: unknown) => err,
		)
		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toBe(MODELS_STORE_MALFORMED_MESSAGE)
		expect((error as Error).message).not.toContain("fake-legacy-raw-key")

		// No rewrite and no mode change on failure.
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(content)
		expect(statSync(modelsJsonPath).mode & 0o777).toBe(0o600)
	})

	it.each([
		["missing file", undefined],
		["empty file", ""],
		["whitespace-only file", "   \n\t"],
		["absent experimental block", JSON.stringify({ providers: { "kimchi-dev": { apiKey: "fake-dev-key" } } })],
		["non-object experimental block", JSON.stringify({ providers: { "kimchi-experimental": "legacy" } })],
		[
			"experimental block without an apiKey field",
			JSON.stringify({ providers: { "kimchi-experimental": { baseUrl: "https://x" } } }),
		],
	])("is a no-op for %s", async (_description, content) => {
		if (content !== undefined) writeFileSync(modelsJsonPath, content)
		await clearExperimentalApiKey(modelsJsonPath)
		expect(existsSync(modelsJsonPath)).toBe(content !== undefined)
		if (content !== undefined) expect(readFileSync(modelsJsonPath, "utf-8")).toBe(content)
	})

	it("is a no-op (no rewrite) when the key is already the placeholder", async () => {
		const content = JSON.stringify(
			{ providers: { "kimchi-experimental": { apiKey: EXPERIMENTAL_API_KEY_PLACEHOLDER, models: [] } } },
			null,
			2,
		)
		writeFileSync(modelsJsonPath, content)
		await clearExperimentalApiKey(modelsJsonPath)
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(content)
	})

	it.each([
		["truncated JSON", '{ "providers": { "kimchi-experimental": { "apiKey": "fake-raw'],
		["null document", "null"],
		["array document", "[]"],
		["string document", '"not a models store"'],
		["number document", "42"],
		["boolean document", "false"],
	])("fails closed on a malformed store (%s) with the fixed secret-free error and no rewrite", async (_description, content) => {
		writeFileSync(modelsJsonPath, content)
		await expect(clearExperimentalApiKey(modelsJsonPath)).rejects.toThrow(MODELS_STORE_MALFORMED_MESSAGE)
		expect(readFileSync(modelsJsonPath, "utf-8")).toBe(content)
	})
})

describe("embedding model filtering", () => {
	let tempDir: string
	let modelsJsonPath: string

	const EMBEDDING_MODEL: unknown = {
		slug: "text-embedding-3-small",
		display_name: "",
		provider: "openai",
		tool_call: false,
		reasoning: false,
		supports_images: false,
		input_modalities: ["text"],
		is_serverless: false,
		is_routable: false,
		limits: { context_window: 8191, max_output_tokens: 0 },
	}

	const GPT5: unknown = {
		slug: "gpt-5",
		display_name: "",
		provider: "openai",
		tool_call: true,
		reasoning: true,
		supports_images: true,
		input_modalities: ["text", "image"],
		is_serverless: false,
		is_routable: false,
		limits: { context_window: 272000, max_output_tokens: 128000 },
	}

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-embedding-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubGlobal("fetch", vi.fn())
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("filters out embedding models with max_output_tokens: 0", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, EMBEDDING_MODEL] }),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const writtenIds = config.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)
		expect(writtenIds).not.toContain("text-embedding-3-small")
	})

	it("preserves valid chat models alongside filtered embedding models", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI, GPT5, EMBEDDING_MODEL] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		const slugs = result.models.map((m) => m.slug)
		expect(slugs).toContain("kimi-k2.5")
		expect(slugs).toContain("gpt-5")
		expect(slugs).not.toContain("text-embedding-3-small")
	})

	it("handles response where all models are embeddings", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [EMBEDDING_MODEL] }),
		} as Response)

		const result = await updateModelsConfig(modelsJsonPath, "test-key")

		expect(result.models).toHaveLength(0)
		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(config.providers["kimchi-dev"].models).toHaveLength(0)
	})
})

describe("readExperimentalModels", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-read-exp-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubGlobal("fetch", vi.fn())
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.restoreAllMocks()
	})

	it("returns empty array when models.json does not exist", () => {
		expect(readExperimentalModels(modelsJsonPath)).toEqual([])
	})

	it("returns empty array when kimchi-experimental is absent", () => {
		writeFileSync(modelsJsonPath, JSON.stringify({ providers: { "kimchi-dev": { models: [] } } }))
		expect(readExperimentalModels(modelsJsonPath)).toEqual([])
	})

	it("returns ModelMetadata for each model in kimchi-experimental", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		await updateModelsConfig(modelsJsonPath, "test-key")
		injectExperimentalProvider(modelsJsonPath, "test-api-key")

		const result = readExperimentalModels(modelsJsonPath)
		expect(result).toHaveLength(1)
		expect(result[0].slug).toBe("kimi-k2.5")
	})
})

describe("model description registry (/model table DESCRIPTION column)", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-model-desc-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		__clearModelDescriptionsForTest()
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		__clearModelDescriptionsForTest()
	})

	it("prefixes descriptions with deprecation markers from the sidecar, without stacking", () => {
		// Real wall clock: deprecated 3 days ago, sunset 10 days out — the
		// "past deprecation, in window" state the picker marker exists for.
		const day = 86_400_000
		const deprecatedAt = new Date(Date.now() - 3 * day).toISOString()
		const sunsetAt = new Date(Date.now() + 10 * day).toISOString()
		writeFileSync(
			modelDeprecationsPath(modelsJsonPath),
			JSON.stringify({
				"kimi-k2.7": { deprecated_at: deprecatedAt, sunset_at: sunsetAt },
				"kimi-k3": {},
			}),
			"utf-8",
		)
		registerModelDescription("kimchi-dev/kimi-k2.7", "MoE coding model.")
		registerModelDescription("kimchi-dev/kimi-k3", "Newest Kimi generation.")
		registerDeprecationMarkers(modelsJsonPath)
		registerDeprecationMarkers(modelsJsonPath)
		expect(getModelDescription("kimchi-dev/kimi-k2.7")).toBe(
			`[Deprecated — retires ${sunsetAt.slice(0, 10)}] MoE coding model.`,
		)
		expect(getModelDescription("kimchi-dev/kimi-k3")).toBe("Newest Kimi generation.")
		expect(readModelDeprecations(modelsJsonPath).size).toBe(2)
	})

	it("registers the marker as the description when the model has none", () => {
		const day = 86_400_000
		writeFileSync(
			modelDeprecationsPath(modelsJsonPath),
			JSON.stringify({
				"kimi-k2.7": {
					deprecated_at: new Date(Date.now() - 3 * day).toISOString(),
					sunset_at: new Date(Date.now() + 10 * day).toISOString(),
				},
			}),
			"utf-8",
		)
		// kimi-k2.7 has no backend description — the common serverless case.
		registerDeprecationMarkers(modelsJsonPath)
		expect(getModelDescription("kimchi-dev/kimi-k2.7")?.startsWith("[Deprecated — retires")).toBe(true)
		expect(getModelDescription("kimchi-experimental/kimi-k2.7")?.startsWith("[Deprecated — retires")).toBe(true)
	})

	it("does not mark other providers' rows that share the slug", () => {
		const day = 86_400_000
		writeFileSync(
			modelDeprecationsPath(modelsJsonPath),
			JSON.stringify({
				"kimi-k2.7": {
					deprecated_at: new Date(Date.now() - 3 * day).toISOString(),
					sunset_at: new Date(Date.now() + 10 * day).toISOString(),
				},
			}),
			"utf-8",
		)
		registerModelDescription("kimchi-dev/kimi-k2.7", "MoE coding model.")
		// Same model id under an unmanaged provider block: never marked.
		registerModelDescription("openai/kimi-k2.7", "OpenAI-hosted twin.")
		// Model id whose last segment coincides with the slug: never marked.
		registerModelDescription("openrouter/anthropic/kimi-k2.7", "Routed twin.")
		registerDeprecationMarkers(modelsJsonPath)
		expect(getModelDescription("kimchi-dev/kimi-k2.7")?.startsWith("[Deprecated")).toBe(true)
		expect(getModelDescription("openai/kimi-k2.7")).toBe("OpenAI-hosted twin.")
		expect(getModelDescription("openrouter/anthropic/kimi-k2.7")).toBe("Routed twin.")
	})

	it("drops the marker and ghost entries when the sidecar stops listing the model", () => {
		const day = 86_400_000
		writeFileSync(
			modelDeprecationsPath(modelsJsonPath),
			JSON.stringify({
				"kimi-k2.7": {
					deprecated_at: new Date(Date.now() - 3 * day).toISOString(),
					sunset_at: new Date(Date.now() + 10 * day).toISOString(),
				},
			}),
			"utf-8",
		)
		registerDeprecationMarkers(modelsJsonPath)
		expect(getModelDescription("kimchi-dev/kimi-k2.7")?.startsWith("[Deprecated")).toBe(true)

		// Model crossed into sunset / entry removed: re-registration must
		// clear the stale marker and remove the synthetic fallback keys.
		writeFileSync(modelDeprecationsPath(modelsJsonPath), JSON.stringify({}), "utf-8")
		registerDeprecationMarkers(modelsJsonPath)
		expect(getModelDescription("kimchi-dev/kimi-k2.7")).toBeUndefined()
		expect(getModelDescription("kimchi-experimental/kimi-k2.7")).toBeUndefined()
	})

	it("replaces fallback and stale descriptions on refresh and removes withdrawn descriptions", async () => {
		const metadata = (description?: string) => ({
			slug: "auto",
			display_name: "Auto",
			provider: "ai-enabler",
			reasoning: true,
			input_modalities: ["text", "image"],
			is_serverless: true,
			limits: { context_window: 262144, max_output_tokens: 32768 },
			description,
		})
		const fetchMock = vi.fn()
		vi.stubGlobal("fetch", fetchMock)
		for (const description of [undefined, "New backend description.", "Updated backend description.", undefined]) {
			fetchMock.mockResolvedValueOnce(Response.json({ models: [metadata(description)] }))
			await updateModelsConfig(modelsJsonPath, "test-key")
			expect(getModelDescription("kimchi-dev/auto")).toBe(description ?? AUTO_MODEL_DESCRIPTION)
		}
	})

	it("persists endpoint descriptions into models.json and registers them for the selector", async () => {
		vi.stubGlobal("fetch", vi.fn())
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				models: [
					{ ...(KIMI as Record<string, unknown>), description: "Flagship vision model." },
					{ ...(GLM as Record<string, unknown>) }, // no description
				],
			}),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const kimi = config.providers["kimchi-dev"].models.find((m: { id: string }) => m.id === "kimi-k2.5")
		const glm = config.providers["kimchi-dev"].models.find((m: { id: string }) => m.id === "glm-5-fp8")
		expect(kimi.description).toBe("Flagship vision model.")
		expect(glm.description).toBeUndefined()

		// Registry keyed by provider block + id — what the selector row sees.
		expect(getModelDescription("kimchi-dev/kimi-k2.5")).toBe("Flagship vision model.")
		expect(getModelDescription("kimchi-dev/glm-5-fp8")).toBeUndefined()
	})

	it("restores descriptions from the on-disk cache when offline (no API key)", async () => {
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://llm.kimchi.dev/openai/v1",
						apiKey: "$KIMCHI_API_KEY",
						api: "openai-completions",
						models: [
							{
								id: "kimi-k2.5",
								name: "Kimi K2.5",
								provider: "ai-enabler",
								reasoning: true,
								input: ["text", "image"],
								contextWindow: 262144,
								maxTokens: 32768,
								description: "Cached description.",
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						],
					},
				},
			}),
		)

		const result = await updateModelsConfig(modelsJsonPath, "")

		expect(getModelDescription("kimchi-dev/kimi-k2.5")).toBe("Cached description.")
		// modelToMetadata round-trips the description for the startup context.
		const model = (result.models as Array<{ slug: string; description?: string }>).find((m) => m.slug === "kimi-k2.5")
		expect(model?.description).toBe("Cached description.")
	})

	it("registers the Auto description as a fallback when serving the on-disk cache", async () => {
		writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"kimchi-dev": {
						baseUrl: "https://llm.kimchi.dev/openai/v1",
						models: [
							{
								id: "kimi-k2.5",
								name: "Kimi K2.5",
								provider: "ai-enabler",
								reasoning: true,
								input: ["text", "image"],
								contextWindow: 262144,
								maxTokens: 32768,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							},
						],
					},
				},
			}),
		)

		await updateModelsConfig(modelsJsonPath, "")

		expect(getModelDescription("kimchi-dev/auto")).toBe(AUTO_MODEL_DESCRIPTION)
		// Backend-owned catalog: the cache is served untouched — no virtual
		// auto is synthesized into models.json.
		const cached = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		expect(cached.providers["kimchi-dev"].models.map((m: { id: string }) => m.id)).toEqual(["kimi-k2.5"])
	})

	it("a backend-owned auto without a description still gets the fallback constant", async () => {
		vi.stubGlobal("fetch", vi.fn())
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				models: [
					{
						slug: "auto",
						display_name: "Auto (Kimchi Router)",
						provider: "ai-enabler",
						reasoning: true,
						input_modalities: ["text", "image"],
						is_serverless: true,
						limits: { context_window: 1_000_000, max_output_tokens: 16_384 },
					},
					{
						slug: "glm-5.3",
						display_name: "GLM 5.3",
						provider: "ai-enabler",
						reasoning: true,
						input_modalities: ["text"],
						is_serverless: true,
						limits: { context_window: 1_000_000, max_output_tokens: 16_384 },
					},
				],
			}),
		} as Response)

		// The backend owns the catalog: the fetched entry passes through
		// untouched and the registry fallback fills its missing description.
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const autos = config.providers["kimchi-dev"].models.filter((m: { id: string }) => m.id === "auto")
		expect(autos).toHaveLength(1)
		// The selector reads exactly this key.
		expect(getModelDescription("kimchi-dev/auto")).toBe(AUTO_MODEL_DESCRIPTION)
	})

	it("an endpoint-provided auto description wins over the fallback constant", async () => {
		vi.stubGlobal("fetch", vi.fn())
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({
				models: [
					{ ...(KIMI as Record<string, unknown>), slug: "auto", description: "Backend router with vision routing." },
				],
			}),
		} as Response)

		await updateModelsConfig(modelsJsonPath, "test-key")
		// The registry fallback must not override the endpoint-provided description.
		vi.restoreAllMocks()

		expect(getModelDescription("kimchi-dev/auto")).toBe("Backend router with vision routing.")
	})
})

describe("model thinking levels registry (/model table THINKING column)", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-thinking-levels-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		__clearModelDescriptionsForTest()
		__clearModelThinkingLevelsForTest()
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		__clearModelDescriptionsForTest()
		__clearModelThinkingLevelsForTest()
	})

	function fetchOnce(models: unknown[]): void {
		vi.stubGlobal("fetch", vi.fn())
		vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => ({ models }) } as Response)
	}

	it("persists curated levels into models.json in canonical order and registers them", async () => {
		fetchOnce([KIMI, GLM, MINIMAX, SONNET_46])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		// ai-enabler models land in the "kimchi-dev" block, anthropic ones in
		// the "kimchi-dev/anthropic" sub-block — search all kimchi-managed blocks.
		const byId = (id: string) =>
			Object.entries(config.providers)
				.filter(([name]) => name.startsWith("kimchi-dev"))
				.flatMap(([, provider]) => (provider as { models: Array<{ id: string; thinkingLevels?: string[] }> }).models)
				.find((m) => m.id === id)
		// Unsorted wire data is normalized to canonical rank order.
		expect(byId("kimi-k2.5")?.thinkingLevels).toEqual(["off", "low", "high", "max"])
		expect(byId("glm-5-fp8")?.thinkingLevels).toEqual(["low", "high", "max"])
		// Curated-none survives as the explicit empty array — the tri-state's
		// "thinking exists but offers no distinct levels".
		expect(byId("minimax-m3")?.thinkingLevels).toEqual([])
		// Absent field stays absent (uncurated), distinct from curated-none.
		expect(byId("claude-sonnet-4-6")?.thinkingLevels).toBeUndefined()

		// Registry keyed by provider block + id — what the selector row sees.
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off", "low", "high", "max"])
		expect(getModelThinkingLevels("kimchi-dev/glm-5-fp8")).toEqual(["low", "high", "max"])
		expect(getModelThinkingLevels("kimchi-dev/minimax-m3")).toEqual([])
		expect(getModelThinkingLevels("kimchi-dev/claude-sonnet-4-6")).toBeUndefined()

		// Thinking engageability follows the level map: curated models with a
		// map (gateway dialect) can engage /thinking; reasoning-inherent models
		// without one (KT) cannot.
		expect(getModelThinkingEngageable("kimchi-dev/kimi-k2.5")).toBe(true)
		expect(getModelThinkingEngageable("kimchi-dev/minimax-m3")).toBe(true)
	})

	it("stamps curated-none models so the wire carries no explicit effort", async () => {
		fetchOnce([KIMI, MINIMAX, HAIKU_45_CURATED_NONE, GPT_51_CURATED_NONE])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		const config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
		const byId = (id: string) =>
			Object.entries(config.providers)
				.filter(([name]) => name.startsWith("kimchi-dev"))
				.flatMap(
					([, provider]) =>
						(
							provider as {
								models: Array<{
									id: string
									compat?: Record<string, unknown>
									thinkingLevelMap?: Record<string, unknown>
								}>
							}
						).models,
				)
				.find((m) => m.id === id)

		// Curated and uncurated ai-enabler models keep their effort plumbing.
		expect(byId("kimi-k2.5")?.compat).toBeUndefined()
		// Curated-none on the openai-completions family: neither the per-level
		// branch nor the map's off fallback ("none" would disable thinking) —
		// reasoning_effort is absent from requests entirely.
		expect(byId("minimax-m3")?.compat).toMatchObject({ supportsReasoningEffort: false })
		// Native anthropic curated-none: thinking cannot be disabled (off: null)
		// and no mid-conversation effort messages — the request carries no
		// thinking parameter, so Claude decides (provider default).
		expect(byId("claude-haiku-4-5")?.thinkingLevelMap).toMatchObject({ off: null })
		expect(byId("claude-haiku-4-5")?.compat).toMatchObject({ supportsMidConvoEffort: false })
		// Responses-API curated-none: the "none" disable fallback is stamped
		// out too (gpt-5.1's map would otherwise send effort "none").
		expect(byId("gpt-5.1")?.thinkingLevelMap).toMatchObject({ off: null })
	})

	it("round-trips other-virtual identity through discovery and the cache", async () => {
		const family = {
			...(KIMI as Record<string, unknown>),
			slug: "family",
			display_name: "Family alias",
			virtual: "other",
		}
		fetchOnce([family])
		await updateModelsConfig(modelsJsonPath, "test-key")

		const cached = JSON.parse(readFileSync(modelsJsonPath, "utf-8")).providers["kimchi-dev"].models[0]
		expect(cached).toMatchObject({ id: "family", virtual: "other" })
		expect(cached).not.toHaveProperty("searchAliases")
		vi.restoreAllMocks()

		const result = await updateModelsConfig(modelsJsonPath, "")
		expect(result.models[0]).toMatchObject({ slug: "family", virtual: "other" })
		expect(result.models[0]).not.toHaveProperty("search_aliases")
	})

	it("clears other-virtual identity when a refresh withdraws it", () => {
		const provider = "metadata-withdrawal-test"
		const ref = `${provider}/family`
		registerModelInfoFromProviders({
			[provider]: {
				models: [{ id: "family", virtual: "other" }],
			},
		})
		expect(getModelVirtualIdentity(ref)).toBe("other")

		registerModelInfoFromProviders({ [provider]: { models: [{ id: "family" }] } })

		expect(getModelVirtualIdentity(ref)).toBeUndefined()
	})

	it("round-trips thinking_levels onto the cached ModelMetadata", async () => {
		fetchOnce([KIMI, MINIMAX])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		// Offline cache read (no API key) restores the field for the startup
		// context — populated levels and the curated-none empty array alike.
		const result = await updateModelsConfig(modelsJsonPath, "")
		const bySlug = (slug: string) =>
			(result.models as Array<{ slug: string; thinking_levels?: string[] }>).find((m) => m.slug === slug)
		expect(bySlug("kimi-k2.5")?.thinking_levels).toEqual(["off", "low", "high", "max"])
		expect(bySlug("minimax-m3")?.thinking_levels).toEqual([])
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off", "low", "high", "max"])
		expect(getModelThinkingLevels("kimchi-dev/minimax-m3")).toEqual([])
	})

	it("clears the registry entry on refresh when the model loses its levels", async () => {
		fetchOnce([KIMI])
		await updateModelsConfig(modelsJsonPath, "test-key")
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off", "low", "high", "max"])

		const { thinking_levels: _removedLevel, ...uncurated } = KIMI as Record<string, unknown>
		fetchOnce([uncurated])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toBeUndefined()
		// Absent levels persist as absent through the cache too.
		expect(
			JSON.parse(readFileSync(modelsJsonPath, "utf-8")).providers["kimchi-dev"].models[0].thinkingLevels,
		).toBeUndefined()
	})

	it('preserves a curated ["off"] (no-thinking) entry verbatim', async () => {
		fetchOnce([{ ...(KIMI as Record<string, unknown>), thinking_levels: ["off"] }])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		expect(JSON.parse(readFileSync(modelsJsonPath, "utf-8")).providers["kimchi-dev"].models[0].thinkingLevels).toEqual([
			"off",
		])
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off"])
	})

	it("updates description and thinking levels independently on refresh", async () => {
		fetchOnce([{ ...(KIMI as Record<string, unknown>), description: "First description." }])
		await updateModelsConfig(modelsJsonPath, "test-key")

		// Description-only refresh: levels survive.
		fetchOnce([{ ...(KIMI as Record<string, unknown>), description: "Second description." }])
		await updateModelsConfig(modelsJsonPath, "test-key")
		expect(getModelDescription("kimchi-dev/kimi-k2.5")).toBe("Second description.")
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off", "low", "high", "max"])

		// Description-only write (the Auto fallback) must not erase levels.
		registerAutoDescriptionFallback()
		expect(getModelThinkingLevels("kimchi-dev/kimi-k2.5")).toEqual(["off", "low", "high", "max"])

		vi.restoreAllMocks()
	})

	it("keeps the description registry a plain string map for direct readers", async () => {
		fetchOnce([{ ...(KIMI as Record<string, unknown>), description: "Flagship vision model." }])
		await updateModelsConfig(modelsJsonPath, "test-key")
		vi.restoreAllMocks()

		// The patched selector reads the process global directly and expects
		// string values.
		const globals = process as typeof process & { __kimchiModelDescriptions?: Map<string, string> }
		expect(globals.__kimchiModelDescriptions?.get("kimchi-dev/kimi-k2.5")).toBe("Flagship vision model.")
	})
})

describe("openai Responses API routing", () => {
	function openaiModel(slug: string, overrides: Partial<{ reasoning: boolean }> = {}): unknown {
		return {
			slug,
			display_name: slug,
			provider: "openai",
			reasoning: overrides.reasoning ?? true,
			input_modalities: ["text"],
			is_serverless: false,
			limits: { context_window: 128000, max_output_tokens: 16384 },
		}
	}

	function openaiProviderModels(models: unknown[]) {
		const { providers } = buildModelsConfig(models as never, "https://example.invalid")
		// upstream pi splits ProviderModelConfig into chat/image/classifier union
		// members; every model built here is a chat model, so narrow the array
		// elements to the chat shape.
		return (providers["kimchi-dev/openai"]?.models ?? []) as Array<Extract<ProviderModelConfig, { type?: "chat" }>>
	}

	it("routes Responses-capable OpenAI models through openai-responses", () => {
		const models = openaiProviderModels([
			openaiModel("gpt-5.6"),
			openaiModel("gpt-5.6-terra"),
			openaiModel("gpt-5.4-mini"),
			openaiModel("gpt-6-astra"),
			openaiModel("gpt-4o", { reasoning: false }),
			openaiModel("gpt-4.1-mini", { reasoning: false }),
			openaiModel("o4-mini"),
			openaiModel("o3-2025-04-16"),
		])
		expect(models).toHaveLength(8)
		for (const model of models) {
			expect(model.api).toBe("openai-responses")
		}
	})

	it("maps thinking off per model family — 'none' only where OpenAI accepts it", () => {
		const models = openaiProviderModels([
			openaiModel("o1"),
			openaiModel("o3"),
			openaiModel("o3-2025-04-16"),
			openaiModel("o3-mini"),
			openaiModel("o4-mini"),
			openaiModel("gpt-5"),
			openaiModel("gpt-5-2025-08-07"),
			openaiModel("gpt-5-mini"),
			openaiModel("gpt-5-nano"),
			openaiModel("gpt-5.1"),
			openaiModel("gpt-5.2"),
			openaiModel("gpt-5.4-mini"),
			openaiModel("gpt-5.6"),
			openaiModel("gpt-5.6-terra"),
			openaiModel("gpt-6-astra"),
		])
		expect(models).toHaveLength(15)
		for (const model of models) {
			expect(model.api).toBe("openai-responses")
		}
		// o-series: reasoning can be neither disabled nor minimized.
		for (const slug of ["o1", "o3", "o3-2025-04-16", "o3-mini", "o4-mini"]) {
			expect(models.find((m) => m.id === slug)?.thinkingLevelMap).toEqual({ off: null, minimal: null })
		}
		// base gpt-5 family: reasoning cannot be disabled.
		for (const slug of ["gpt-5", "gpt-5-2025-08-07", "gpt-5-mini", "gpt-5-nano"]) {
			expect(models.find((m) => m.id === slug)?.thinkingLevelMap).toEqual({ off: null })
		}
		// gpt-5.1+ / gpt-6 accept effort "none".
		for (const slug of ["gpt-5.1", "gpt-5.2", "gpt-5.4-mini", "gpt-5.6", "gpt-5.6-terra", "gpt-6-astra"]) {
			expect(models.find((m) => m.id === slug)?.thinkingLevelMap).toEqual({ off: "none" })
		}
	})

	it("keeps gpt-4o non-chat variants (audio/realtime/transcribe/tts) off the Responses route", () => {
		const models = openaiProviderModels([
			openaiModel("gpt-4o-audio-preview", { reasoning: false }),
			openaiModel("gpt-4o-mini-realtime-preview", { reasoning: false }),
			openaiModel("gpt-4o-transcribe", { reasoning: false }),
			openaiModel("gpt-4o-mini-tts", { reasoning: false }),
		])
		expect(models).toHaveLength(4)
		for (const model of models) {
			expect(model.api).toBeUndefined()
			expect(model.thinkingLevelMap).toBeUndefined()
		}
	})

	it("does not set a thinkingLevelMap on non-reasoning gated models", () => {
		const models = openaiProviderModels([openaiModel("gpt-4o", { reasoning: false })])
		expect(models[0]?.thinkingLevelMap).toBeUndefined()
	})

	it("keeps the OpenAI legacy tail and non-chat models on openai-completions", () => {
		const models = openaiProviderModels([
			openaiModel("gpt-3.5-turbo", { reasoning: false }),
			openaiModel("gpt-4", { reasoning: false }),
			openaiModel("gpt-4-turbo-2024-04-09", { reasoning: false }),
			openaiModel("gpt-audio", { reasoning: false }),
			openaiModel("text-embedding-3-small", { reasoning: false }),
			openaiModel("gpt-5-search-api"),
		])
		expect(models).toHaveLength(6)
		for (const model of models) {
			expect(model.api).toBeUndefined()
			expect(model.thinkingLevelMap).toBeUndefined()
		}
	})

	it("leaves per-model baseUrl unset so gated models inherit the provider's /openai/v1 base", () => {
		const models = openaiProviderModels([openaiModel("gpt-5.6")])
		expect(models[0]?.baseUrl).toBeUndefined()
	})

	it("warns when an OpenAI slug matches neither routing table (catalog lint)", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		const models = openaiProviderModels([
			openaiModel("o5"),
			openaiModel("gpt-3.5-turbo", { reasoning: false }),
			openaiModel("gpt-4o", { reasoning: false }),
		])
		expect(models).toHaveLength(3)
		// Unknown slug still routes via chat completions — the lint only warns.
		expect(models.find((m) => m.id === "o5")?.api).toBeUndefined()
		expect(warn).toHaveBeenCalledTimes(1)
		expect(warn.mock.calls[0]?.[0]).toContain("'o5'")
	})

	it("does not touch non-openai providers", () => {
		const { providers } = buildModelsConfig([KIMI, SONNET_46] as never, "https://example.invalid")
		const kimi = providers["kimchi-dev/ai-enabler"]?.models ?? []
		const claude = providers["kimchi-dev/anthropic"]?.models ?? []
		for (const model of [...kimi, ...claude]) {
			expect(model.api).toBeUndefined()
		}
	})
})

describe("curated thinking levels drive the engine thinkingLevelMap", () => {
	type ChatModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>

	function metadata(slug: string, thinkingLevels: string[] | undefined, provider = "ai-enabler"): unknown {
		return {
			slug,
			display_name: slug,
			provider,
			reasoning: true,
			input_modalities: ["text"],
			is_serverless: false,
			limits: { context_window: 128_000, max_output_tokens: 16_384 },
			...(thinkingLevels === undefined ? {} : { thinking_levels: thinkingLevels }),
		}
	}

	function providerModels(models: unknown[], block = "kimchi-dev"): ChatModelConfig[] {
		const { providers } = buildModelsConfig(models as never, "https://example.invalid")
		return (providers[block]?.models ?? []) as ChatModelConfig[]
	}

	function supportedLevels(model: ChatModelConfig): ModelThinkingLevel[] {
		// The engine derives capability from reasoning + thinkingLevelMap alone.
		return getSupportedThinkingLevels({
			...model,
			api: "openai-completions",
			provider: "kimchi-dev",
			baseUrl: "https://example.invalid/openai/v1",
		})
	}

	it("offers exactly the curated levels the engine supports", () => {
		// The curated empty array is the one asymmetry: thinking exists but no
		// distinct levels are reachable, so only the default (off) state survives.
		const fixtures = [
			{ curated: ["off", "low", "high", "max"], supported: ["off", "low", "high", "max"] },
			{ curated: ["low", "high", "max"], supported: ["low", "high", "max"] },
			{ curated: ["off", "medium", "high"], supported: ["off", "medium", "high"] },
			{ curated: [], supported: ["off"] },
		]
		for (const { curated, supported } of fixtures) {
			const [model] = providerModels([metadata("m", curated)])
			expect(supportedLevels(model)).toEqual(supported)
		}
	})

	it("nulls the levels the catalog omits while keeping base translations", () => {
		const [model] = providerModels([metadata("m", ["off", "low", "high", "max"])])
		expect(model.thinkingLevelMap).toEqual({
			off: "none",
			max: "max",
			minimal: null,
			medium: null,
			xhigh: null,
		})
	})

	it("makes curated xhigh selectable without offering it to uncurated models", () => {
		const [curated] = providerModels([metadata("m", ["high", "xhigh"])])
		expect(supportedLevels(curated)).toEqual(["high", "xhigh"])

		const [xhighOnly] = providerModels([metadata("m", ["xhigh"])])
		expect(supportedLevels(xhighOnly)).toEqual(["xhigh"])

		const [uncurated] = providerModels([metadata("m", undefined)])
		expect(supportedLevels(uncurated)).not.toContain("xhigh")
	})

	it("cannot disable thinking when the catalog does not curate off", () => {
		const [model] = providerModels([metadata("m", ["low", "high", "max"])])
		expect(model.thinkingLevelMap).toEqual({
			off: null,
			minimal: null,
			medium: null,
			xhigh: null,
			max: "max",
		})
	})

	it("suppresses reasoning_effort for the curated empty array only", () => {
		const [curatedNone] = providerModels([metadata("m", [])])
		expect(curatedNone.compat).toEqual({ supportsReasoningEffort: false })

		const [curated] = providerModels([metadata("m", ["low"])])
		expect(curated.compat).toBeUndefined()
	})

	it("treats a list of only unknown levels exactly like the curated empty array", () => {
		// The persisted thinkingLevels is the normalized list, so a fresh fetch must
		// already behave the way the models.json round-trip will.
		const [unknownOnly] = providerModels([metadata("m", ["turbo"])])
		const [curatedNone] = providerModels([metadata("m", [])])
		expect(unknownOnly).toEqual(curatedNone)
		expect(unknownOnly.compat).toEqual({ supportsReasoningEffort: false })
	})

	it("keeps uncurated models on the base map", () => {
		const [model] = providerModels([metadata("m", undefined)])
		expect(model.thinkingLevelMap).toEqual({ off: "none", max: "max" })
		expect(supportedLevels(model)).toEqual(["off", "minimal", "low", "medium", "high", "max"])
	})

	it("gives uncurated custom models the gateway base map (same gateway dialect)", () => {
		const [model] = providerModels([metadata("m", undefined, "custom")], "kimchi-dev/custom")
		expect(model.thinkingLevelMap).toEqual({ off: "none", max: "max" })
		expect(supportedLevels(model)).toEqual(["off", "minimal", "low", "medium", "high", "max"])
	})

	it("applies the base map to the custom provider entry (same gateway dialect)", () => {
		const [model] = providerModels([metadata("m", ["off", "low", "high", "max"], "custom")], "kimchi-dev/custom")
		expect(model.thinkingLevelMap).toEqual({
			off: "none",
			max: "max",
			minimal: null,
			medium: null,
			xhigh: null,
		})
		expect(supportedLevels(model)).toEqual(["off", "low", "high", "max"])
	})

	it("derives openai Responses maps from the curated levels, falling back to the slug family when uncurated", () => {
		const openai = providerModels(
			[
				metadata("gpt-5.1", ["low", "high"], "openai"),
				metadata("o3", ["low", "high"], "openai"),
				metadata("gpt-5", [], "openai"),
				metadata("gpt-6.1-sol", undefined, "openai"),
			],
			"kimchi-dev/openai",
		)
		const omitted = { off: null, minimal: null, medium: null, xhigh: null, max: null }
		expect(openai.map((m) => m.thinkingLevelMap)).toEqual([omitted, omitted, { off: null }, { off: "none" }])
		expect(openai.map((m) => m.compat)).toEqual([undefined, undefined, undefined, undefined])

		const upstream = ANTHROPIC_MODELS["claude-sonnet-4-6"]
		// Without the catalog entry both sides would be undefined and the
		// comparison below would pass without checking anything.
		expect(upstream).toBeDefined()
		const [anthropic] = providerModels(
			[metadata("claude-sonnet-4-6", ["low", "high"], "anthropic")],
			"kimchi-dev/anthropic",
		)
		expect(anthropic.thinkingLevelMap).toEqual(upstream?.thinkingLevelMap)
		expect(anthropic.compat).toEqual(upstream?.compat)
	})
})

describe("chatgpt feed entries", () => {
	const CODEX: unknown = {
		slug: "gpt-5.5",
		display_name: "GPT-5.5",
		provider: "chatgpt",
		provider_name: "Team Codex",
		reasoning: true,
		input_modalities: ["text", "image"],
		is_serverless: true,
		limits: { context_window: 272000, max_output_tokens: 128000 },
		thinking_levels: ["low", "medium", "high"],
	}

	it("builds a kimchi-dev/openai-codex provider aimed at the gateway, not a kimchi-dev sub-provider", () => {
		const { providers } = buildModelsConfig([KIMI, CODEX] as never, "https://gw.example")
		expect(providers["kimchi-dev/chatgpt"]).toBeUndefined()
		const codex = providers["kimchi-dev/openai-codex"]
		expect(codex.baseUrl).toBe("https://gw.example/openai/v1")
		expect(codex.api).toBe("openai-codex-responses")
		const [model] = codex.models as ProviderModelConfig[]
		expect(model).toMatchObject({
			id: "gpt-5.5",
			name: "GPT-5.5",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 272000,
			maxTokens: 128000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			thinkingLevels: ["low", "medium", "high"],
		})
	})

	it("takes off/xhigh/max from the curated levels, not the slug family", () => {
		const row = (slug: string, thinking_levels: string[]) => ({ ...(CODEX as object), slug, thinking_levels })
		const { providers } = buildModelsConfig(
			[
				row("gpt-6-astra", ["low", "medium", "high", "xhigh", "max"]),
				row("gpt-5.6-luna", ["off", "low", "medium", "high", "xhigh", "max"]),
			] as never,
			"https://gw.example",
		)
		const [astra, luna] = providers["kimchi-dev/openai-codex"].models as Array<
			Extract<ProviderModelConfig, { type?: "chat" }>
		>
		const supported = (model: typeof astra) =>
			getSupportedThinkingLevels({
				...model,
				api: "openai-codex-responses",
				provider: "kimchi-dev/openai-codex",
				baseUrl: "https://gw.example/openai/v1",
			})
		// gpt-6-astra rejects effort "none": off must not be selectable even though the slug family would send it.
		expect(astra.thinkingLevelMap).toEqual({ off: null, minimal: null, xhigh: "xhigh", max: "max" })
		expect(supported(astra)).toEqual(["low", "medium", "high", "xhigh", "max"])
		expect(luna.thinkingLevelMap).toEqual({ off: "none", minimal: null, xhigh: "xhigh", max: "max" })
		expect(supported(luna)).toEqual(["off", "low", "medium", "high", "xhigh", "max"])
	})

	it("omits kimchi-dev/openai-codex for an SSO organization: the gateway takes only an API key next to a ChatGPT login", () => {
		const { providers } = buildModelsConfig([KIMI, CODEX] as never, "https://gw.example", "org-123")
		expect(providers["kimchi-dev/openai-codex"]).toBeUndefined()
		expect(providers["kimchi-dev/chatgpt"]).toBeUndefined()
	})

	it("omits kimchi-dev/openai-codex when the feed has no chatgpt entries", () => {
		const { providers } = buildModelsConfig([KIMI] as never, "https://gw.example")
		expect(providers["kimchi-dev/openai-codex"]).toBeUndefined()
	})
})

describe("refreshModelConfigForLookup", () => {
	let tempDir: string
	let modelsJsonPath: string

	beforeEach(async () => {
		__resetModelConfigRefreshForTest()
		tempDir = mkdtempSync(join(tmpdir(), "kimchi-models-refresh-test-"))
		modelsJsonPath = join(tempDir, "models.json")
		vi.stubEnv("KIMCHI_CODING_AGENT_DIR", tempDir)
		vi.stubGlobal("fetch", vi.fn())
		// A login session: the key comes from the saved config, the environment
		// carries none — the refresh's target mode.
		const { loadConfig } = await import("./config.js")
		vi.mocked(loadConfig).mockImplementation(
			() => ({ apiKey: "test-key", region: undefined }) as unknown as ReturnType<typeof loadConfig>,
		)
	})

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true })
		vi.unstubAllEnvs()
		vi.restoreAllMocks()
	})

	it("returns false without an API key — the caller keeps its not-found error", async () => {
		const { loadConfig } = await import("./config.js")
		vi.mocked(loadConfig).mockImplementationOnce(
			() => ({ apiKey: "", region: undefined }) as unknown as ReturnType<typeof loadConfig>,
		)
		const registry = { refresh: vi.fn() }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(false)
		expect(fetch).not.toHaveBeenCalled()
	})

	it("returns false in an env-key session — the provider list is frozen there, no refresh", async () => {
		// Env-key sessions install their providers as a startup overlay that
		// survives registry refreshes: a refresh here would update the file and
		// the labels but never the session's model list. Doing nothing keeps the
		// not-found error clean instead of leaving a half-refreshed state.
		vi.stubEnv("KIMCHI_API_KEY", "env-key")
		const registry = { refresh: vi.fn() }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(false)
		expect(fetch).not.toHaveBeenCalled()
		expect(registry.refresh).not.toHaveBeenCalled()
		expect(existsSync(modelsJsonPath)).toBe(false)
	})

	it("should refresh and reload the registry when the provider list changed", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		const registry = { refresh: vi.fn(async () => undefined) }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(true)
		expect(registry.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(existsSync(modelsJsonPath)).toBe(true)
	})

	it("returns false when the discovery fails — the not-found error stands", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [] }),
		} as Response)
		const registry = { refresh: vi.fn() }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(false)
		expect(registry.refresh).not.toHaveBeenCalled()
	})

	it("should not throw when the config cannot be read — the not-found error stands", async () => {
		const { loadConfig } = await import("./config.js")
		vi.mocked(loadConfig).mockImplementationOnce(() => {
			throw new Error("corrupted config")
		})
		const registry = { refresh: vi.fn() }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(false)
		expect(fetch).not.toHaveBeenCalled()
	})

	it("should coalesce concurrent misses into one refresh", async () => {
		let releaseFetch!: () => void
		vi.mocked(fetch).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseFetch = () => resolve({ ok: true, json: async () => ({ models: [KIMI] }) } as Response)
				}),
		)
		const registryA = { refresh: vi.fn(async () => undefined) }
		const registryB = { refresh: vi.fn(async () => undefined) }
		const first = refreshModelConfigForLookup(modelsJsonPath, registryA)
		const second = refreshModelConfigForLookup(modelsJsonPath, registryB)
		releaseFetch()
		await expect(first).resolves.toBe(true)
		await expect(second).resolves.toBe(true)
		// One discovery serves both: the second caller never fetches on its
		// own — but its OWN registry still reloads from the written file.
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(registryA.refresh).toHaveBeenCalledWith({ allowNetwork: false })
		expect(registryB.refresh).toHaveBeenCalledWith({ allowNetwork: false })
	})

	it("should reload a second caller's registry inside the cooldown window without a new fetch", async () => {
		vi.mocked(fetch).mockResolvedValueOnce({
			ok: true,
			json: async () => ({ models: [KIMI] }),
		} as Response)
		const registry = { refresh: vi.fn(async () => undefined) }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(true)

		// A second miss within the window is a typo or a retry loop, not new
		// information: no new discovery — but this caller's registry still
		// reloads from the file the first attempt wrote, so a real model that
		// appeared is found rather than reported missing.
		const registry2 = { refresh: vi.fn(async () => undefined) }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry2)).resolves.toBe(true)
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(registry2.refresh).toHaveBeenCalledWith({ allowNetwork: false })
	})

	it("should keep a failed discovery false for its caller, and a cooldown caller still reloads", async () => {
		// A discovery that cannot fetch resolves false — that caller keeps its
		// not-found error. A caller inside the cooldown window afterwards
		// still reloads from the (unchanged) file: the retry decides, and a
		// typo misses the same way it would have anyway.
		vi.mocked(fetch).mockRejectedValue(new Error("network down"))
		const registry = { refresh: vi.fn(async () => undefined) }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry)).resolves.toBe(false)
		expect(registry.refresh).not.toHaveBeenCalled()

		const registry2 = { refresh: vi.fn(async () => undefined) }
		await expect(refreshModelConfigForLookup(modelsJsonPath, registry2)).resolves.toBe(true)
		expect(registry2.refresh).toHaveBeenCalledWith({ allowNetwork: false })
	})
})

describe("model picker labels", () => {
	const block = (name: string | undefined, ...ids: string[]) => ({
		models: ids.map((id) => ({ id, ...(name ? { providerName: name } : {}) })),
	})

	it("labels a model offered by several providers with the instance name, chatgpt entries adding subscription", () => {
		registerModelInfoFromProviders({
			"kimchi-dev": block(undefined, "glm-5.3"),
			"kimchi-dev/openai": block("OpenAI prod", "gpt-5.5"),
			"kimchi-dev/openai-codex": block("Team Codex", "gpt-5.5", "gpt-5.4-codex"),
		})
		expect(getModelLabel("kimchi-dev/openai-codex/gpt-5.5")).toBe("gpt-5.5 (Team Codex, subscription)")
		expect(getModelLabel("kimchi-dev/openai/gpt-5.5")).toBe("gpt-5.5 (OpenAI prod)")
		expect(getModelLabel("kimchi-dev/openai-codex/gpt-5.4-codex")).toBeUndefined()
		expect(getModelLabel("kimchi-dev/glm-5.3")).toBeUndefined()
	})

	it("does not label a slug the feed repeats inside a single provider block", () => {
		registerModelInfoFromProviders({
			"kimchi-dev/openai": block("cast-oai", "gpt-4.1", "gpt-4.1"),
			"kimchi-dev": block(undefined, "glm-5.3"),
		})
		expect(getModelLabel("kimchi-dev/openai/gpt-4.1")).toBeUndefined()
	})

	it("falls back to the provider block id when the feed names no instance", () => {
		registerModelInfoFromProviders({
			"kimchi-dev/openai": block(undefined, "gpt-5.5"),
			"kimchi-dev/openai-codex": block(undefined, "gpt-5.5"),
		})
		expect(getModelLabel("kimchi-dev/openai/gpt-5.5")).toBe("gpt-5.5 (kimchi-dev/openai)")
		expect(getModelLabel("kimchi-dev/openai-codex/gpt-5.5")).toBe("gpt-5.5 (kimchi-dev/openai-codex, subscription)")
	})

	it("should label a managed provider's sibling row with the platform-key marker, not the row name", () => {
		// The KT shape: the org's own registration ("kt-test") next to the
		// managed row ("KT") — the raw names are guesswork, the managed label
		// must say whose key serves.
		registerModelInfoFromProviders({
			"kimchi-dev/kt": block("kt-test", "kimi-k3"),
			"kimchi-dev/kt_cloud": block("KT", "kimi-k3"),
		})
		expect(getModelLabel("kimchi-dev/kt/kimi-k3")).toBe("kimi-k3 (kt-test)")
		expect(getModelLabel("kimchi-dev/kt_cloud/kimi-k3")).toBe("kimi-k3 (KT — Kimchi-managed)")
	})

	it("should label a managed row even when no sibling block serves the model", () => {
		// Provenance is not conditional on a sibling existing: a managed-only
		// model must still say whose key serves it.
		registerModelInfoFromProviders({
			"kimchi-dev/kt_cloud": block("KT", "solar-pro4"),
		})
		expect(getModelLabel("kimchi-dev/kt_cloud/solar-pro4")).toBe("solar-pro4 (KT — Kimchi-managed)")
	})

	it("should not label an own-registration row when no sibling block serves the model", () => {
		// Instance names exist to tell own registrations apart — alone, they
		// are noise.
		registerModelInfoFromProviders({
			"kimchi-dev/kt": block("kt-test", "solar-pro4"),
		})
		expect(getModelLabel("kimchi-dev/kt/solar-pro4")).toBeUndefined()
	})
})
