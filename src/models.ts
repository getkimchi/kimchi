import { randomUUID } from "node:crypto"
import {
	closeSync,
	existsSync,
	fchmodSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import type {
	AnthropicMessagesCompat,
	CredentialStore,
	Model,
	ModelThinkingLevel,
	OpenAICompletionsCompat,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error"
import { type ModelRuntime, type ProviderConfig, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { lock } from "proper-lockfile"
import { z } from "zod"
import { loginAuthPath } from "./auth/gateway-credentials.js"
import type { StartupOAuthPolicyPreflight } from "./auth/org-policy-lifecycle.js"
import { oauthCredentialFingerprint, resolveRefreshAwareKimchiAuth } from "./auth/refresh-aware-credential.js"
import { isInvalidGrantError } from "./cli-auth/oauth.js"
import { getEnvironmentApiKey, loadConfig, resolveEndpoints } from "./config.js"
import {
	clearCredentialStale,
	clearRefreshedCredentialStale,
	isAuthRejectedMessage,
	markCredentialStale,
} from "./credential-staleness.js"
import { AUTO_MODEL_DESCRIPTION, AUTO_MODEL_PROVIDER } from "./extensions/auto-model/constants.js"
import { CODEX_PROVIDER_ID, isKimchiProvider, KIMCHI_PROVIDER_ID, PI_CODEX_PROVIDER_ID } from "./kimchi-provider.js"
import {
	collectDeprecationMarkers,
	deriveDeprecationState,
	isDeprecationMarked,
	type ModelAlternative,
	stripDeprecationMarker,
	writeModelDeprecations,
} from "./model-deprecation.js"
import { syncOAuthCredentialToKimchiProviders } from "./pi-auth.js"
import { deriveThinkingLevelMap, normalizeThinkingLevels } from "./thinking-levels.js"
import { getVersion } from "./utils.js"

// Upstream catalog keyed by exact model id, used to inherit anthropic-messages
// compat flags (adaptive thinking, strict tools) and effort-level maps.
const ANTHROPIC_MODELS_BY_ID = ANTHROPIC_MODELS as Record<string, Model<"anthropic-messages">>

const FETCH_TIMEOUT_MS = 20000

function normalizeKimchiEndpoint(endpoint?: string): string {
	const trimmed = endpoint?.trim()
	if (!trimmed) return resolveEndpoints().llmBaseUrl
	// A scheme-less value like "example.com" produces an invalid request URL that the HTTP
	// layer silently drops (falling back to the gateway), so default it to https://.
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
	return withScheme.replace(/\/+$/, "")
}

function modelsMetadataApi(endpoint?: string): string {
	return `${normalizeKimchiEndpoint(endpoint)}/v1/models/metadata?include_in_cli=true`
}

export function chatCompletionsApi(endpoint?: string): string {
	return `${normalizeKimchiEndpoint(endpoint)}/openai/v1`
}

export function anthropicMessagesApi(endpoint?: string): string {
	return `${normalizeKimchiEndpoint(endpoint)}/anthropic`
}

// OpenAI models that support the Responses API: everything from gpt-4o onward, the
// o-series, and GPT-5.x/6. Routed through the native `/openai/v1/responses` instead of
// chat-completions so litellm's chat→Responses bridge (and its failure modes, e.g.
// "Missing required parameter: 'tools[N].name'" for custom tools) never sees this traffic.
// GPT-5.4+ rejects function tools + reasoning_effort on Chat Completions outright, and
// GPT-6 Astra requires Responses for tool calling, so Responses is the only path that
// serves tools + reasoning for the modern family.
//
// Kept as explicit tables so the gate is auditable. Follow-up: expose
// `supports_responses_api` in /v1/models/metadata and consume that instead, so new
// catalog models don't need a harness release.
const RESPONSES_API_SLUG_PATTERNS: RegExp[] = [/^gpt-4\.1/, /^gpt-4o/, /^gpt-5(?!-search)/, /^gpt-6/, /^o[134](-|$)/]

// OpenAI models that must stay on Chat Completions: legacy generations and
// audio/embedding/non-chat variants. These patterns win over the Responses table
// above (gpt-4o-audio-preview stays on completions).
const CHAT_COMPLETIONS_ONLY_SLUG_PATTERNS: RegExp[] = [
	/^gpt-3\.5/,
	/^gpt-4(-|$)/,
	/^gpt-audio/,
	/^text-embedding/,
	/^gpt-4o(-mini)?-(audio|realtime|transcribe|tts)/,
]

function supportsResponsesApi(provider: string, slug: string): boolean {
	if (provider !== "openai") return false
	return (
		RESPONSES_API_SLUG_PATTERNS.some((pattern) => pattern.test(slug)) &&
		!CHAT_COMPLETIONS_ONLY_SLUG_PATTERNS.some((pattern) => pattern.test(slug))
	)
}

// Uncurated Responses-API models only: effort "none" is assumed valid on
// gpt-5.1+/gpt-6; `off: null` makes pi omit the reasoning param rather than send
// an invalid effort. Curated models take off/xhigh/max from the catalog instead
// (a curated `off` is sent as "none", the Responses API's only off value).
const RESPONSES_NONE_EFFORT_SLUG_PATTERNS: RegExp[] = [/^gpt-5\.[1-9]/, /^gpt-6/]

const GATEWAY_THINKING_LEVEL_MAP: ThinkingLevelMap = { off: "none", max: "max" }

/** Feed provider for ChatGPT-subscription rows, served through the `kimchi-dev/openai-codex` provider. */
export const CHATGPT_FEED_PROVIDER = "chatgpt"

const GATEWAY_METADATA_PROVIDERS = new Set(["ai-enabler", "custom"])

function responsesThinkingLevelMap(slug: string): ThinkingLevelMap {
	if (/^o[134](-|$)/.test(slug)) return { off: null, minimal: null }
	if (/^gpt-5(-|$)/.test(slug)) return { off: null }
	return RESPONSES_NONE_EFFORT_SLUG_PATTERNS.some((pattern) => pattern.test(slug)) ? { off: "none" } : { off: null }
}

// HTTP statuses worth retrying: rate limiting and transient gateway/server errors.
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504])
const MAX_FETCH_ATTEMPTS = 3
const BASE_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 4000

/**
 * Error raised when the model metadata API cannot be reached. `transient` marks
 * failures that are expected to clear on their own (rate limiting, gateway/server
 * errors, network blips) so callers can offer "try again" instead of treating the
 * user's saved API key as invalid.
 */
export class ModelsFetchError extends Error {
	readonly status?: number
	readonly transient: boolean
	constructor(message: string, options: { status?: number; transient: boolean }) {
		super(message)
		this.name = "ModelsFetchError"
		this.status = options.status
		this.transient = options.transient
	}
}

function normalizeOAuthDiscoveryError(error: unknown): unknown {
	if (!(error instanceof ModelsError) || error.code !== "oauth") return error
	if (isInvalidGrantError(error.cause)) {
		return new ModelsFetchError("Failed to fetch models: 401 Unauthorized", { status: 401, transient: false })
	}
	return new ModelsFetchError("Failed to refresh OAuth credential before model discovery", { transient: true })
}

/** True when `error` is a transient (retryable) model-refresh failure. */
export function isTransientModelsError(error: unknown): error is ModelsFetchError {
	return error instanceof ModelsFetchError && error.transient
}

export interface FetchModelsOptions {
	/** Injected sleep for deterministic tests; defaults to a setTimeout-based delay. */
	sleep?: (ms: number) => Promise<void>
	/** Base Kimchi service endpoint; defaults to https://llm.kimchi.dev. */
	endpoint?: string
	/** When false, fetch failures throw even if models.json contains cached models. */
	allowCachedFallback?: boolean
	/** When true, an API response with no active models throws instead of writing an empty kimchi-dev block. */
	requireActiveModels?: boolean
	/** Kimchi SSO: organization id sent as `X-CastAi-Organization-Id` on the metadata
	 * fetch and stamped into every Kimchi provider's models.json headers. */
	organizationId?: string
}

export interface DiscoverModelsOptions extends FetchModelsOptions {
	/** Refresh the canonical stored OAuth credential before gateway discovery. API keys bypass this path. */
	refreshOAuth?: {
		authPath: string
		installOAuth: (runtime: ModelRuntime) => void
		preflight?: StartupOAuthPolicyPreflight
		/** Override canonical credential storage for deterministic persistence-failure tests. */
		credentials?: CredentialStore
		/** Override provider credential fan-out for deterministic store-failure tests. */
		syncOAuthCredential?: typeof syncOAuthCredentialToKimchiProviders
	}
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// Delay before the next retry, honoring a `Retry-After` header when present.
function retryDelayMs(retryAfterHeader: string | null, attempt: number): number {
	if (retryAfterHeader) {
		const seconds = Number(retryAfterHeader)
		if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
		const dateMs = Date.parse(retryAfterHeader)
		if (!Number.isNaN(dateMs)) return Math.min(Math.max(dateMs - Date.now(), 0), MAX_RETRY_DELAY_MS)
	}
	return Math.min(BASE_RETRY_DELAY_MS * 2 ** (attempt - 1), MAX_RETRY_DELAY_MS)
}

export interface ModelMetadata {
	slug: string
	display_name: string
	provider: string
	/** Display name of the gateway provider instance serving this row (e.g. "Team Codex"). */
	provider_name?: string
	reasoning: boolean
	input_modalities: ("text" | "image")[]
	is_serverless: boolean
	limits: {
		context_window: number
		max_output_tokens: number
	}
	/** Optional human-facing description from the models endpoint; shown in the
	 *  /model selector's DESCRIPTION column. Absent until the backend sends it. */
	description?: string
	/** Optional non-Auto virtual identity for explicit Effort row metadata. */
	virtual?: "other"
	/** Curation state from the models endpoint — tri-state: omitted for
	 *  uncurated models (clients must not infer levels), the explicit empty
	 *  array for curated models whose thinking offers no distinct levels
	 *  (provider default, no level controls), populated with the curated
	 *  levels otherwise (canonical rank order). */
	thinking_levels?: ModelThinkingLevel[]
	deprecated_at?: string
	sunset_at?: string
	replacement_model?: string
	alternatives?: ModelAlternative[]
	deprecation_note?: string
	/** The proxy's routing decision for this slug: "translate" when requests
	 *  are rewritten to replacement_model, absent when served as-is. Only set
	 *  on listed entries; models the proxy would reject are never listed. */
	serving_action?: "translate" | (string & {})
}

interface ModelsMetadataResponse {
	models: ModelMetadata[]
}

/**
 * Selector ordering: serverless first, then the rest; within each group,
 * active models first — entries with any deprecation signal (announced or
 * past deprecated, or a vendor retirement / sunset-only record) keep working
 * but are visually de-emphasized so new selection flows onto the active
 * catalog. Within each of the four groups models are sorted alphabetically
 * by slug: the raw catalog order interleaves families arbitrarily, which
 * made /scoped-models' unticked section unreadable.
 */
function sortModels(models: ModelMetadata[]): ModelMetadata[] {
	const bySlug = (list: ModelMetadata[]) => [...list].sort((a, b) => a.slug.localeCompare(b.slug))
	const isActive = (m: ModelMetadata) => deriveDeprecationState(m, Date.now(), m.slug) === "none"
	const nonDeprecated = (list: ModelMetadata[]) => bySlug(list.filter(isActive))
	const deprecated = (list: ModelMetadata[]) => bySlug(list.filter((m) => !isActive(m)))
	const serverless = models.filter((m) => m.is_serverless)
	const rest = models.filter((m) => !m.is_serverless)
	return [...nonDeprecated(serverless), ...deprecated(serverless), ...nonDeprecated(rest), ...deprecated(rest)]
}

async function fetchAvailableModels(apiKey: string, options: FetchModelsOptions = {}): Promise<ModelMetadata[]> {
	const sleep = options.sleep ?? defaultSleep
	const metadataUrl = modelsMetadataApi(options.endpoint)
	let lastError: ModelsFetchError | undefined

	for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
		let response: Response
		try {
			response = await fetch(metadataUrl, {
				headers: {
					Authorization: `Bearer ${apiKey}`,
					...(options.organizationId ? { "X-CastAi-Organization-Id": options.organizationId } : {}),
				},
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			})
		} catch (err) {
			if (attempt === MAX_FETCH_ATTEMPTS) {
				throw new ModelsFetchError(`Failed to fetch models: ${err instanceof Error ? err.message : String(err)}`, {
					transient: true,
				})
			}
			await sleep(retryDelayMs(null, attempt))
			continue
		}

		if (response.ok) {
			let body: ModelsMetadataResponse
			try {
				body = (await response.json()) as ModelsMetadataResponse
			} catch (err) {
				// A 200 with a body that fails to parse (truncated/interrupted response, an
				// HTML error page from an intermediary, etc.) is treated as a transient
				// failure so it flows through the retry/cache logic instead of escaping
				// as an uncaught rejection.
				lastError = new ModelsFetchError(
					`Failed to parse models response: ${err instanceof Error ? err.message : String(err)}`,
					{ transient: true },
				)
				if (attempt === MAX_FETCH_ATTEMPTS) throw lastError
				await sleep(retryDelayMs(response.headers?.get?.("retry-after"), attempt))
				continue
			}
			if (!Array.isArray(body?.models)) {
				throw new ModelsFetchError("Unexpected response shape from models API", { transient: false })
			}
			if (body.models.length === 0) {
				throw new ModelsFetchError("API returned empty model list", { transient: false })
			}
			return body.models
		}

		const transient = RETRYABLE_STATUSES.has(response.status)
		lastError = new ModelsFetchError(`Failed to fetch models: ${response.status} ${response.statusText}`, {
			status: response.status,
			transient,
		})
		if (!transient || attempt === MAX_FETCH_ATTEMPTS) throw lastError
		await sleep(retryDelayMs(response.headers?.get?.("retry-after"), attempt))
	}

	// Unreachable: the loop returns on success or throws on the final attempt.
	throw lastError ?? new ModelsFetchError("Failed to fetch models", { transient: true })
}

export interface PiModelConfig {
	id: string
	name: string
	reasoning: boolean
	input: ("text" | "image")[]
	contextWindow: number
	maxTokens: number
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
	// Persisted so telemetry can resolve the actual upstream provider after cache round-trip.
	provider: string
	/** Provider instance display name from the feed; persisted for the /model picker labels. */
	providerName?: string
	compat?: OpenAICompletionsCompat | AnthropicMessagesCompat
	/** Maps thinking levels to provider-specific values. `off: "none"` sends `reasoning_effort: "none"`. */
	thinkingLevelMap?: ThinkingLevelMap
	/** Model-level API type: upstream custom-provider parseModels falls through to this field. */
	api?: string
	/** Model-level base URL: upstream custom-provider parseModels falls through to this field. */
	baseUrl?: string
	/** Model-level headers merged into outgoing requests by pi's storeModelHeaders. */
	headers?: Record<string, string>
	/** Human-facing description from the models endpoint. Persisted so the
	 *  offline cache round-trip keeps it; pi's loader ignores the extra key
	 *  (verified: ModelConfig tolerates unknown model fields). */
	description?: string
	/** Optional non-Auto virtual identity supplied by model configuration. */
	virtual?: "other"
	/** Curation state from the models endpoint — tri-state, persisted for the
	 *  offline cache round-trip: undefined for uncurated models, the explicit
	 *  empty array for curated-none ("thinking exists but offers no distinct
	 *  levels"), populated with the curated levels otherwise. pi's loader
	 *  ignores the extra key (verified: ModelConfig tolerates unknown fields). */
	thinkingLevels?: ModelThinkingLevel[]
}

function metadataToModel(m: ModelMetadata): PiModelConfig {
	// Anthropic models are routed through the native `/v1/messages` API. Inherit
	// the upstream catalog's compat flags (adaptive thinking, strict tools) and
	// thinking-level map so Pi picks the correct thinking mode and effort names
	// per model. Models missing from the catalog get no compat, as before.
	//
	// claude-* models from non-anthropic providers still use openai-completions,
	// so they keep the openai-completions compat flags.
	//
	// ai-enabler and custom models don't support chat_template_kwargs, so we rely on the
	// default `openai` thinkingFormat which sends `reasoning_effort`. Their base map
	// disables thinking with `none` and advertises max; curated levels prune it.
	const upstream = m.provider === "anthropic" ? ANTHROPIC_MODELS_BY_ID[m.slug] : undefined
	// NOTE: kimi slugs deliberately get NO `deferredToolsMode: "kimi"` compat.
	// Verified against the live gateway (2026-09-30): the ai-enabler path (1)
	// rejects upstream's in-band system message (`{role:"system",tools:[...]}`
	// with no content field) with HTTP 400 — its deserializer requires
	// `content` — and (2) even with `content:""` the in-band tools are not
	// exposed to the model (probe with a forced call returned no tool_calls,
	// while the same tool in the top-level `tools` array was called).
	// Revisit only if the gateway starts honoring in-band tools AND accepting
	// content-less system messages.
	const compat = upstream
		? upstream.compat
		: m.provider !== "anthropic" && m.slug.startsWith("claude-")
			? ({ supportsReasoningEffort: false, cacheControlFormat: "anthropic", supportsUsageInStreaming: true } as const)
			: undefined
	const isChatgpt = m.provider === CHATGPT_FEED_PROVIDER
	const responsesApi = isChatgpt || supportsResponsesApi(m.provider, m.slug)
	// Normalized once so the persisted levels, the derived map and the
	// curated-none check agree, including after a models.json round-trip.
	const curatedLevels = Array.isArray(m.thinking_levels) ? normalizeThinkingLevels(m.thinking_levels) : undefined
	// ai-enabler and the custom provider entry are the same gateway dialect
	// (llm.kimchi.dev/openai/v1), so one base map serves both; curated levels
	// prune it down to what each model actually accepts.
	const gatewayDialect = GATEWAY_METADATA_PROVIDERS.has(m.provider)
	let thinkingLevelMap = gatewayDialect
		? curatedLevels !== undefined
			? deriveThinkingLevelMap(curatedLevels, GATEWAY_THINKING_LEVEL_MAP)
			: GATEWAY_THINKING_LEVEL_MAP
		: responsesApi && m.reasoning
			? curatedLevels !== undefined && curatedLevels.length > 0
				? deriveThinkingLevelMap(curatedLevels, { ...responsesThinkingLevelMap(m.slug), off: "none" })
				: responsesThinkingLevelMap(m.slug)
			: upstream?.thinkingLevelMap
	// Curated-none (`thinking_levels: []`): the model reasons at the provider
	// default — no level controls and no explicit effort on the wire. Native
	// anthropic and Responses-API models stamp `off: null` so the no-effort
	// request path skips the map's disable fallback (`off: "none"` would
	// otherwise disable thinking), and anthropic also drops the
	// mid-conversation effort messages, leaving no thinking parameter at all.
	// The openai-completions family drops `supportsReasoningEffort`, removing
	// reasoning_effort from requests entirely. The session clamps to "off"
	// (src/thinking-selection.ts), so no effort is derived anywhere.
	const curatedNone = curatedLevels !== undefined && curatedLevels.length === 0
	let effectiveCompat: OpenAICompletionsCompat | AnthropicMessagesCompat | undefined = compat
	if (curatedNone) {
		if (upstream) {
			thinkingLevelMap = { ...(upstream.thinkingLevelMap ?? {}), off: null }
			effectiveCompat = { ...upstream.compat, supportsMidConvoEffort: false }
		} else if (responsesApi && m.reasoning) {
			thinkingLevelMap = { ...responsesThinkingLevelMap(m.slug), off: null }
		} else {
			effectiveCompat = { ...compat, supportsReasoningEffort: false }
		}
	}
	return {
		id: m.slug,
		name: m.display_name.trim().length > 0 ? m.display_name : m.slug,
		reasoning: m.reasoning,
		input: m.input_modalities,
		contextWindow: m.limits.context_window,
		maxTokens: m.limits.max_output_tokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		// Store upstream provider for telemetry round-trip via models.json
		provider: m.provider,
		...(responsesApi && { api: isChatgpt ? ("openai-codex-responses" as const) : ("openai-responses" as const) }),
		...(m.provider_name?.trim() ? { providerName: m.provider_name.trim() } : {}),
		...(m.description?.trim() ? { description: m.description.trim() } : {}),
		...(m.virtual ? { virtual: m.virtual } : {}),
		...(curatedLevels && { thinkingLevels: curatedLevels }),
		...(effectiveCompat && { compat: effectiveCompat }),
		...(thinkingLevelMap && { thinkingLevelMap }),
	}
}

export function buildModelsConfig(models: ModelMetadata[], endpoint?: string, organizationId?: string) {
	const aiEnablerModels = models.filter((m) => m.provider === "ai-enabler")
	const chatgptModels = models.filter((m) => m.provider === CHATGPT_FEED_PROVIDER)
	const otherModels = models.filter((m) => m.provider !== "ai-enabler" && m.provider !== CHATGPT_FEED_PROVIDER)

	// Surface OpenAI slugs neither routing table knows about.
	for (const m of otherModels) {
		if (m.provider !== "openai") continue
		if (
			!RESPONSES_API_SLUG_PATTERNS.some((pattern) => pattern.test(m.slug)) &&
			!CHAT_COMPLETIONS_ONLY_SLUG_PATTERNS.some((pattern) => pattern.test(m.slug))
		) {
			console.warn(
				`[models] OpenAI model '${m.slug}' matches no Responses/chat-completions routing pattern; defaulting to chat completions — update the routing tables`,
			)
		}
	}

	// Group non-ai-enabler models by upstream provider
	const byProvider = new Map<string, ModelMetadata[]>()
	for (const m of otherModels) {
		const group = byProvider.get(m.provider) ?? []
		group.push(m)
		byProvider.set(m.provider, group)
	}

	// Kimchi SSO credentials are organization-scoped: the gateway routes by
	// `X-CastAi-Organization-Id`. Key-based logins pass no org (undefined) so a
	// provider rebuilt after a key login drops any stale SSO header.
	const providerHeaders = (upstreamProvider: string) => ({
		"User-Agent": `kimchi/${getVersion()}`,
		"X-Provider-Type": upstreamProvider,
		...(organizationId ? { "X-CastAi-Organization-Id": organizationId } : {}),
	})

	const providers: Record<string, ProviderConfig> = {
		"kimchi-dev": {
			baseUrl: chatCompletionsApi(endpoint),
			apiKey: "$KIMCHI_API_KEY",
			api: "openai-completions",
			authHeader: true,
			headers: providerHeaders("ai-enabler"),
			models: aiEnablerModels.map(metadataToModel),
		},
	}

	for (const [upstreamProvider, group] of byProvider) {
		const subProviderId = `kimchi-dev/${upstreamProvider}`
		const isAnthropic = upstreamProvider === "anthropic"
		providers[subProviderId] = {
			baseUrl: isAnthropic ? anthropicMessagesApi(endpoint) : chatCompletionsApi(endpoint),
			apiKey: "$KIMCHI_API_KEY",
			api: isAnthropic ? "anthropic-messages" : "openai-completions",
			authHeader: true,
			headers: providerHeaders(upstreamProvider),
			models: group.map(metadataToModel),
		}
	}

	// ChatGPT-subscription rows ride pi's Codex client under `kimchi-dev/openai-codex` (client
	// login as Bearer) through the gateway; the Kimchi key header is added at
	// runtime by the login extension. No chatgpt rows means no block, so the
	// models disappear on refresh while the stored login stays in auth.json.
	// SSO sessions get no block: the ChatGPT login takes `Authorization`, and
	// the gateway reads `X-API-Key` only as an API key.
	if (chatgptModels.length > 0 && !organizationId) {
		providers[CODEX_PROVIDER_ID] = {
			baseUrl: chatCompletionsApi(endpoint),
			api: "openai-codex-responses",
			models: chatgptModels.map(metadataToModel),
		}
	}

	return { providers }
}

export interface ModelsConfigResult {
	models: ModelMetadata[]
}

export interface DiscoveredModelsConfig extends ModelsConfigResult {
	/** Managed provider definitions for this discovery, without writing the shared cache. */
	providers: Record<string, ProviderConfig>
}

function modelToMetadata(m: PiModelConfig): ModelMetadata {
	return {
		slug: m.id,
		display_name: m.name,
		// If `provider` was persisted by metadataToModel, use it. Fall back to the
		// legacy compat heuristic for files written by older CLI versions.
		provider: m.provider || (m.compat ? "anthropic" : ""),
		...(m.providerName ? { provider_name: m.providerName } : {}),
		reasoning: m.reasoning,
		input_modalities: m.input,
		is_serverless: true,
		limits: { context_window: m.contextWindow, max_output_tokens: m.maxTokens },
		...(m.description ? { description: m.description } : {}),
		...(m.virtual ? { virtual: m.virtual } : {}),
		...(m.thinkingLevels !== undefined ? { thinking_levels: m.thinkingLevels } : {}),
	}
}

// ─── Model metadata registries (description + thinking levels) ──────────────
//
// The /model selector's DESCRIPTION column reads descriptions from a process
// global (`__kimchiModelDescriptions`) — the same channel the patched selector
// uses for the orchestrator ref, since a dist component cannot import kimchi
// modules. Keyed by "<provider block>/<model id>" — exactly what the selector
// row sees. Fresh metadata replaces cached descriptions; Auto fallback text
// is inserted only when the current catalog has no description.
//
// Curated thinking levels use a parallel process-global registry
// (`__kimchiModelThinkingLevels`), keyed by the same refs and carrying the
// tri-state: absent entry = not curated, empty array = curated-none
// ("thinking exists but offers no distinct levels"), populated = curated
// levels. The registries are populated/cleared independently: a refresh that
// drops one field must not disturb the other, and description-only writes
// (the Auto fallback) leave existing levels intact.

type ModelDescriptionRegistry = Map<string, string>

/** Keys this module synthetically created for sidecar slugs absent from the
 *  provider payload — removed again when the slug stops being marked, so the
 *  long-lived ACP server's registry never accumulates ghost entries. */
function syntheticMarkerKeys(): Set<string> {
	const globals = process as typeof process & { __kimchiSyntheticMarkerKeys?: Set<string> }
	if (!(globals.__kimchiSyntheticMarkerKeys instanceof Set)) {
		globals.__kimchiSyntheticMarkerKeys = new Set()
	}
	return globals.__kimchiSyntheticMarkerKeys
}

/** Provider blocks kimchi owns; deprecation markers only apply to models
 *  under these — a sidecar slug must never mark another provider's rows. */
function isKimchiManagedKey(key: string): boolean {
	if (key.startsWith(`${CODEX_PROVIDER_ID}/`)) return false
	return key.startsWith("kimchi-dev/") || key.startsWith("kimchi-experimental/")
}

function modelDescriptionRegistry(): ModelDescriptionRegistry {
	const globals = process as typeof process & { __kimchiModelDescriptions?: ModelDescriptionRegistry }
	if (!(globals.__kimchiModelDescriptions instanceof Map)) {
		globals.__kimchiModelDescriptions = new Map()
	}
	return globals.__kimchiModelDescriptions
}

/** Register authoritative metadata, replacing earlier cache or fallback text. */
export function registerModelDescription(key: string, description: string): void {
	modelDescriptionRegistry().set(key, description)
}

export function getModelDescription(key: string): string | undefined {
	return modelDescriptionRegistry().get(key)
}

// Patched Pi components never read this ACP cache, so it stays private.
const modelVirtualRegistry = new Map<string, NonNullable<PiModelConfig["virtual"]>>()

/** Non-Auto virtual identity survives Pi's known-key model projection. */
export function getModelVirtualIdentity(key: string): PiModelConfig["virtual"] {
	return modelVirtualRegistry.get(key)
}

/** @internal — test hook clearing the process-global registry. */
export function __clearModelDescriptionsForTest(): void {
	modelDescriptionRegistry().clear()
	syntheticMarkerKeys().clear()
}

type ModelThinkingLevelsRegistry = Map<string, ModelThinkingLevel[]>

function modelThinkingLevelsRegistry(): ModelThinkingLevelsRegistry {
	const globals = process as typeof process & { __kimchiModelThinkingLevels?: ModelThinkingLevelsRegistry }
	if (!(globals.__kimchiModelThinkingLevels instanceof Map)) {
		globals.__kimchiModelThinkingLevels = new Map()
	}
	return globals.__kimchiModelThinkingLevels
}

/** Register authoritative thinking-level curation, replacing earlier cache
 * data. Pass the empty array for curated-none; normalization keeps unknown
 * levels from masquerading as curation. */
export function registerModelThinkingLevels(key: string, levels: ModelThinkingLevel[]): void {
	modelThinkingLevelsRegistry().set(key, normalizeThinkingLevels(levels))
}

/** Thinking-level curation for a model ref — tri-state: undefined when not
 * curated, the empty array for curated-none, the curated levels otherwise. */
export function getModelThinkingLevels(key: string): ModelThinkingLevel[] | undefined {
	return modelThinkingLevelsRegistry().get(key)
}

type ThinkingEngageableRegistry = Map<string, boolean>

function modelThinkingEngageableRegistry(): ThinkingEngageableRegistry {
	const globals = process as typeof process & { __kimchiThinkingEngageable?: ThinkingEngageableRegistry }
	if (!(globals.__kimchiThinkingEngageable instanceof Map)) {
		globals.__kimchiThinkingEngageable = new Map()
	}
	return globals.__kimchiThinkingEngageable
}

/** Whether the /thinking control can do anything for a model: the persisted
 * config carries a thinking level map, so a level selection maps onto the
 * wire. Reasoning-inherent models without one (KT) reason but take no
 * thinking parameter — the control is inert for them. */
export function getModelThinkingEngageable(key: string): boolean | undefined {
	return modelThinkingEngageableRegistry().get(key)
}

/** @internal — test hook clearing the process-global registry. */
export function __clearModelThinkingLevelsForTest(): void {
	modelThinkingLevelsRegistry().clear()
}

type ModelLabelRegistry = Map<string, string>

function modelLabelRegistry(): ModelLabelRegistry {
	const globals = process as typeof process & { __kimchiModelLabels?: ModelLabelRegistry }
	if (!(globals.__kimchiModelLabels instanceof Map)) globals.__kimchiModelLabels = new Map()
	return globals.__kimchiModelLabels
}

/** Picker label for a "<provider block>/<model id>" ref, or undefined when the
 *  model is offered by a single provider. */
export function getModelLabel(key: string): string | undefined {
	return modelLabelRegistry().get(key)
}

/** Managed (platform-key) provider types: these blocks serve on Kimchi's own
 * key — the label states the vendor and the operator, so whose key serves
 * (and what it bills) is visible on every managed row. */
const MANAGED_PROVIDER_LABELS: Record<string, string> = {
	kt_cloud: "KT — Kimchi-managed",
}

/** A model offered by several provider blocks gets one entry per block labelled
 *  with the provider instance name (block id when the feed names none) — those
 *  names exist to tell own registrations apart, so they apply only when a
 *  sibling row needs telling apart. Managed (platform-key) blocks carry their
 *  fixed label on EVERY row (single-block ones too — provenance is not
 *  conditional on a sibling existing); the ChatGPT-subscription block adds
 *  "subscription". Rebuilt from the full provider set on every registration. */
function registerModelLabels(
	providers: Record<string, { models?: Array<{ id: string; providerName?: string }> } | undefined>,
): void {
	const labels = modelLabelRegistry()
	labels.clear()
	const blocksById = new Map<string, string[]>()
	for (const [block, provider] of Object.entries(providers)) {
		for (const model of provider?.models ?? []) {
			const blocks = blocksById.get(model.id) ?? []
			if (!blocks.includes(block)) blocksById.set(model.id, [...blocks, block])
		}
	}
	for (const [id, blocks] of blocksById) {
		for (const block of blocks) {
			const model = providers[block]?.models?.find((candidate) => candidate.id === id)
			const subProvider = block.startsWith("kimchi-dev/") ? block.slice("kimchi-dev/".length) : block
			const managed = MANAGED_PROVIDER_LABELS[subProvider]
			if (!managed && blocks.length < 2) continue
			const instance = managed ?? model?.providerName ?? block
			const subscription = block === CODEX_PROVIDER_ID ? ", subscription" : ""
			labels.set(`${block}/${id}`, `${id} (${instance}${subscription})`)
		}
	}
}

/** Register every model's description and thinking levels found in models.json
 * provider blocks. Shared with the environment models path (KIMCHI_API_KEY
 * sessions), which bypasses updateModelsConfig and must still populate the
 * /model selector's registries. Each field is registered or cleared
 * independently, so a refresh that drops one preserves the other. */
export function registerModelInfoFromProviders(
	providers: Record<
		string,
		{
			models?: Array<{
				id: string
				description?: string
				thinkingLevels?: ModelThinkingLevel[]
				thinkingLevelMap?: unknown
				providerName?: string
				virtual?: "other"
			}>
		}
	>,
): void {
	registerModelLabels(providers)
	for (const [block, provider] of Object.entries(providers)) {
		for (const model of provider?.models ?? []) {
			const key = `${block}/${model.id}`
			if (model.description) registerModelDescription(key, model.description)
			else modelDescriptionRegistry().delete(key)
			// Tri-state: an entry is registered whenever curation exists — the
			// empty array included (curated-none) — and cleared when the field
			// is absent (uncurated).
			if (Array.isArray(model.thinkingLevels)) registerModelThinkingLevels(key, model.thinkingLevels)
			else modelThinkingLevelsRegistry().delete(key)
			modelThinkingEngageableRegistry().set(key, model.thinkingLevelMap !== undefined)
			if (model.virtual !== undefined) modelVirtualRegistry.set(key, model.virtual)
			else modelVirtualRegistry.delete(key)
		}
	}
}

/** Prefix registered descriptions with deprecation markers from the sidecar,
 * so /model warns before a deprecated model is selected rather than after
 * (the toast only fires on selection/session start). Window-gated like the
 * toast; markers never stack on refreshes — a previously applied marker is
 * stripped before the current set is applied, so a model crossing into
 * sunset mid-session loses its marker too. Models without a backend
 * description (most serverless rows) get the marker as their whole
 * description under the standard kimchi blocks — an unmarked empty row is
 * exactly the gap this closes. Synthetic fallback keys are tracked and
 * removed once their slug is no longer marked, so the long-lived ACP
 * server's registry never accumulates stale ghost entries. */
export function registerDeprecationMarkers(modelsJsonPath: string): void {
	const registry = modelDescriptionRegistry()
	const markers = collectDeprecationMarkers(modelsJsonPath)

	// Strip previously applied markers everywhere, so re-registration
	// reflects the current sidecar instead of stacking prefixes.
	for (const [key, description] of registry) {
		const stripped = stripDeprecationMarker(description)
		if (stripped !== description) registry.set(key, stripped)
	}

	// Remove synthetic fallback keys whose slug is no longer marked. Only
	// keys still carrying (a stripped) marker text are ours — a real provider
	// description registered later under the same key must survive.
	const synthetic = syntheticMarkerKeys()
	for (const key of synthetic) {
		if (markers.has(key.slice(key.indexOf("/") + 1))) continue
		const current = registry.get(key)
		if (current === undefined || current === "" || isDeprecationMarked(current)) {
			registry.delete(key)
			synthetic.delete(key)
		}
	}

	for (const [slug, marker] of markers) {
		let matched = false
		for (const [key, description] of registry) {
			// Identity is the model id within a kimchi-managed block only —
			// matching every provider's last path segment would let one
			// backend's deprecation mark unrelated providers' rows.
			if (!isKimchiManagedKey(key)) continue
			if (key.slice(key.lastIndexOf("/") + 1) !== slug) continue
			matched = true
			if (isDeprecationMarked(description)) continue
			registry.set(key, `${marker} ${description}`.trim())
		}
		if (!matched) {
			for (const key of [`kimchi-dev/${slug}`, `kimchi-experimental/${slug}`]) {
				registry.set(key, marker)
				synthetic.add(key)
			}
		}
	}
}

/** Fill the selector's Auto fallback description when the current catalog
 * has none. The backend owns the `auto` entry, but not every catalog ships a
 * description for it — the /model table should never render a bare Auto row.
 * Mirrors the ACP surface's render-time fallback (nameDescription ??
 * AUTO_MODEL_DESCRIPTION) for the registry-fed TUI table. */
export function registerAutoDescriptionFallback(): void {
	const autoKey = `${AUTO_MODEL_PROVIDER}/auto`
	if (!getModelDescription(autoKey)) registerModelDescription(autoKey, AUTO_MODEL_DESCRIPTION)
}

/** A user-added model in models.json that Kimchi cannot use. Not a
 * ModelsFetchError, so startup reports it instead of falling back. */
export class ModelsJsonValidationError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ModelsJsonValidationError"
	}
}

/** The fields Kimchi's own read path depends on in a user-added model. `name`
 * is optional there and defaults to `id`, as in upstream pi. Upstream
 * validates the whole file on its own load; other fields pass through. */
const UserModelSchema = z.looseObject({
	id: z.string().min(1),
	name: z.string().optional(),
})

function describeModelIssue(issue: z.core.$ZodIssue, model: unknown): string {
	if (issue.path.length === 0) return `must be an object: ${issue.message}`
	const field = issue.path.map(String).join(".")
	const value = issue.path.reduce<unknown>((node, key) => (node as Record<PropertyKey, unknown>)?.[key], model)
	if (value === undefined) return `missing required field "${field}"`
	return `field "${field}": ${issue.message}`
}

function extractModelsFromProviders(
	providers: Record<string, { models?: PiModelConfig[] }>,
	modelsJsonPath: string,
): ModelMetadata[] {
	const result: ModelMetadata[] = []
	const problems: string[] = []
	for (const [providerId, provider] of Object.entries(providers)) {
		if (!provider || typeof provider !== "object" || !Array.isArray(provider.models)) continue
		provider.models.forEach((model, index) => {
			const parsed = UserModelSchema.safeParse(model)
			if (parsed.success) {
				result.push(modelToMetadata({ ...model, name: parsed.data.name ?? parsed.data.id }))
				return
			}
			const id = (model as { id?: unknown } | null)?.id
			const label = typeof id === "string" && id ? `model "${id}" (#${index + 1})` : `model #${index + 1}`
			for (const issue of parsed.error.issues) {
				problems.push(`  - provider "${providerId}", ${label}: ${describeModelIssue(issue, model)}`)
			}
		})
	}
	if (problems.length > 0) {
		throw new ModelsJsonValidationError(
			`Invalid custom model in models.json:\n${problems.join("\n")}\n\nFile: ${modelsJsonPath}`,
		)
	}
	return result
}

function readCachedMetadata(modelsJsonPath: string): ModelMetadata[] | undefined {
	try {
		const raw = readFileSync(modelsJsonPath, "utf-8")
		const parsed = JSON.parse(raw)
		const providers = parsed?.providers ?? {}
		// Restore the metadata registries from the persisted cache so the
		// /model selector keeps descriptions and thinking levels across offline
		// restarts.
		registerModelInfoFromProviders(providers)
		registerAutoDescriptionFallback()
		registerDeprecationMarkers(modelsJsonPath)
		const result: ModelMetadata[] = []
		for (const [name, provider] of Object.entries(providers)) {
			// A block still named `openai-codex` (pi's own id) is not read back.
			if (!name.startsWith("kimchi-dev")) continue
			const models = (provider as { models?: PiModelConfig[] }).models
			if (!Array.isArray(models) || models.length === 0) continue
			result.push(...models.map(modelToMetadata))
		}
		if (result.length === 0) return undefined
		return result
	} catch {
		return undefined
	}
}

function readExistingProviders(modelsJsonPath: string): Record<string, unknown> {
	if (!existsSync(modelsJsonPath)) return {}
	try {
		const raw = readFileSync(modelsJsonPath, "utf-8")
		const config = JSON.parse(raw)
		const providers = config?.providers ?? {}
		// Strip all kimchi-managed providers (kimchi-dev and kimchi-dev/* sub-providers,
		// including kimchi-dev/openai-codex), kimchi-experimental, and a leftover block
		// under pi's own `openai-codex` id, so they get regenerated on refresh.
		const rest: Record<string, unknown> = {}
		for (const [name, value] of Object.entries(providers as Record<string, unknown>)) {
			if (name.startsWith("kimchi-dev") || name === "kimchi-experimental" || name === PI_CODEX_PROVIDER_ID) continue
			rest[name] = value
		}
		return rest
	} catch {
		return {}
	}
}

export async function validateApiKey(apiKey: string, options: FetchModelsOptions = {}): Promise<void> {
	await fetchAvailableModels(apiKey, options)
}

/**
 * Overwrite or insert a provider's models in models.json.
 * Used after OAuth subscription login to persist upstream models into Kimchi's cache.
 */
export function syncProviderModels(
	modelsJsonPath: string,
	providerId: string,
	models: PiModelConfig[],
	providerConfig?: { api?: string; baseUrl?: string },
): void {
	let config: { providers?: Record<string, { api?: string; baseUrl?: string; models?: PiModelConfig[] }> } = {}
	if (existsSync(modelsJsonPath)) {
		config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
	}
	if (!config.providers) config.providers = {}
	config.providers[providerId] = { ...providerConfig, models }
	writeFileSync(modelsJsonPath, JSON.stringify(config, null, "\t"), "utf-8")
}

/** The org header every Kimchi-managed provider entry may carry. */
const ORGANIZATION_HEADER = "X-CastAi-Organization-Id"

/** Merge (or strip) the `X-CastAi-Organization-Id` header on every Kimchi-managed
 * provider entry in models.json WITHOUT touching anything else (models, base
 * URL, credentials). Used after an SSO login (set the selected org) and after
 * an API-key login (clear a stale org from a previous SSO session) — covers
 * the cached-fallback paths where updateModelsConfig does not rewrite the
 * file. */
export function applyOrganizationHeader(modelsJsonPath: string, organizationId: string | undefined): void {
	if (!existsSync(modelsJsonPath)) return
	let config: { providers?: Record<string, { headers?: Record<string, string> }> }
	try {
		config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
	} catch {
		// A models.json that does not parse is surfaced by upstream startup
		// warnings; do not make the org header the thing that crashes login.
		return
	}
	let changed = false
	for (const providerId of Object.keys(config.providers ?? {})) {
		if (!isKimchiProvider(providerId)) continue
		const entry = config.providers?.[providerId]
		if (!entry) continue
		const headers = { ...(entry.headers ?? {}) }
		const hasHeader = Object.hasOwn(headers, ORGANIZATION_HEADER)
		if (organizationId) {
			if (headers[ORGANIZATION_HEADER] !== organizationId) {
				headers[ORGANIZATION_HEADER] = organizationId
				entry.headers = headers
				changed = true
			}
		} else if (hasHeader) {
			// Drop the organization header so the entry shape is identical to a
			// never-SSO'd provider.
			const { [ORGANIZATION_HEADER]: _dropped, ...rest } = headers
			entry.headers = rest
			changed = true
		}
	}
	if (changed) writeFileSync(modelsJsonPath, JSON.stringify(config, null, "\t"), "utf-8")
}

/** Indirection placeholder persisted as the experimental provider's API key:
 *  resolved from $KIMCHI_API_KEY at request time, never a raw secret. */
export const EXPERIMENTAL_API_KEY_PLACEHOLDER = "$KIMCHI_API_KEY"

export function injectExperimentalProvider(modelsJsonPath: string, _apiKey: string): void {
	if (!existsSync(modelsJsonPath)) return
	let config: { providers?: Record<string, unknown> }
	try {
		config = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
	} catch {
		return
	}
	const kimchiDev = config.providers?.["kimchi-dev"]
	if (!kimchiDev) return
	const experimental = {
		...(kimchiDev as Record<string, unknown>),
		baseUrl: resolveEndpoints().experimentalOpenAiBaseUrl,
		// Indirection only: the raw config/auth key never lands in models.json.
		// Authentication flows through the credential store fan-out and runtime
		// overlays, exactly like every other kimchi-dev block.
		apiKey: EXPERIMENTAL_API_KEY_PLACEHOLDER,
	}
	config.providers = { ...config.providers, "kimchi-experimental": experimental }
	writeFileSync(modelsJsonPath, JSON.stringify(config, null, "\t"), "utf-8")
}

/**
 * Fixed, secret-free error for a models.json that is not a JSON object: a
 * parse failure or a null/array/string/number/boolean top-level value.
 * Malformed stores must fail closed — spreading a primitive would silently
 * produce an empty store and mask the corruption behind a rewrite.
 */
export const MODELS_STORE_MALFORMED_MESSAGE = "Kimchi models store is malformed"

function readModelsStoreOrThrow(modelsJsonPath: string): Record<string, unknown> {
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(modelsJsonPath, "utf-8"))
	} catch {
		throw new Error(MODELS_STORE_MALFORMED_MESSAGE)
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(MODELS_STORE_MALFORMED_MESSAGE)
	}
	return parsed as Record<string, unknown>
}

/** Atomically write `content` to `path` (same-dir tmp, fsync, rename) so a
 *  lock-free reader never observes a partial document. `mode` (when given)
 *  is transferred to the replacement file via fchmod so a restricted store
 *  (e.g. 0600) does not loosen to the umask-derived default on rename. */
function writeModelsAtomicSync(path: string, content: string, mode?: number): void {
	const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`)
	try {
		const fd = openSync(tmp, "w")
		try {
			// fchmod (not openSync's mode option) so umask cannot mask the
			// caller-preserved permission bits.
			if (mode !== undefined) fchmodSync(fd, mode)
			writeFileSync(fd, content, { encoding: "utf-8" })
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		renameSync(tmp, path)
	} catch (error) {
		rmSync(tmp, { force: true })
		throw error
	}
}

/**
 * Scrub a legacy raw API key from the `kimchi-experimental` provider in
 * models.json, replacing it with the `$KIMCHI_API_KEY` indirection
 * placeholder. Only that one field changes: every other provider, key, and
 * config field is preserved byte-for-value. A missing file, an empty file, an
 * absent (or non-object) experimental block, or a block already carrying the
 * placeholder is a no-op. A malformed store fails closed with the fixed
 * secret-free error and is never rewritten. Runs inside one proper-lockfile
 * transaction with an atomic rename, mirroring the shared-store write
 * conventions used for auth.json.
 */
export async function clearExperimentalApiKey(modelsJsonPath: string): Promise<void> {
	if (!existsSync(modelsJsonPath)) return
	const release = await lock(modelsJsonPath, { realpath: false, retries: 10 })
	try {
		if (!existsSync(modelsJsonPath)) return
		const raw = readFileSync(modelsJsonPath, "utf-8")
		// An empty document has nothing to scrub and is not corruption.
		if (raw.trim() === "") return
		const config = readModelsStoreOrThrow(modelsJsonPath)
		const providers = config.providers
		if (typeof providers !== "object" || providers === null) return
		const experimental = (providers as Record<string, unknown>)["kimchi-experimental"]
		if (typeof experimental !== "object" || experimental === null) return
		const entry = experimental as Record<string, unknown>
		if (entry.apiKey === undefined || entry.apiKey === EXPERIMENTAL_API_KEY_PLACEHOLDER) return
		entry.apiKey = EXPERIMENTAL_API_KEY_PLACEHOLDER
		// Preserve the store's existing permission bits: the atomic replace must
		// not loosen a caller-tightened models.json (e.g. 0600) to the umask
		// default, which would expose every other stored provider key.
		const preservedMode = statSync(modelsJsonPath).mode & 0o777
		writeModelsAtomicSync(modelsJsonPath, JSON.stringify(config, null, "\t"), preservedMode)
	} finally {
		await release()
	}
}

export function readExperimentalModels(modelsJsonPath: string): ModelMetadata[] {
	try {
		const raw = readFileSync(modelsJsonPath, "utf-8")
		const parsed = JSON.parse(raw)
		const models = parsed?.providers?.["kimchi-experimental"]?.models
		if (!Array.isArray(models) || models.length === 0) return []
		return (models as PiModelConfig[]).map(modelToMetadata)
	} catch {
		return []
	}
}

/**
 * Fetch available models from the kimchi metadata API and write the
 * configuration to modelsJsonPath. If no API key is configured, returns
 * cached and custom models (if available) without making a network call.
 * Failed refreshes fall back to existing models with a warning, unless
 * fallback is disabled or no models exist.
 *
 * User-added providers (anything other than "kimchi-dev") are preserved across
 * updates so custom model configurations are not lost on startup.
 */
export async function updateModelsConfig(
	modelsJsonPath: string,
	apiKey: string,
	options: DiscoverModelsOptions = {},
): Promise<ModelsConfigResult> {
	const result = await discoverModelsConfig(modelsJsonPath, apiKey, options)
	if (result.refreshed) {
		mkdirSync(dirname(modelsJsonPath), { recursive: true })
		const merged = { providers: { ...readExistingProviders(modelsJsonPath), ...result.providers } }
		writeFileSync(modelsJsonPath, JSON.stringify(merged, null, "\t"), "utf-8")
		// Populate the selector's metadata registries from the freshly written
		// blocks (the fetch path — endpoint descriptions and levels land here first).
		registerModelInfoFromProviders(merged.providers as Record<string, { models?: PiModelConfig[] }>)
		registerAutoDescriptionFallback()
		registerDeprecationMarkers(modelsJsonPath)
	}
	return {
		models: result.models,
	}
}

/** Refresh the model config for a lookup the running session's registry
 * cannot serve — the provider list may have changed since the session
 * started (a newly entitled surface, a new registration). Re-runs the
 * discovery against the API and reloads models.json into the caller's
 * registry, so the caller can retry its lookup against fresh data.
 * Covers every login class: API-key sessions discover with the stored
 * key, OAuth sessions with the caller's installOAuth callback (the
 * startup's own wiring). Returns false when no refresh is possible (an
 * env-key session, no credential at all) or when it failed: callers keep
 * their not-found error in that case.
 *
 * Login sessions only: env-key sessions install their providers as a
 * startup overlay that survives registry refreshes, so a refresh here
 * would update the file and the label registries but never the session's
 * own model list — a half-refreshed state. Returning false keeps their
 * not-found error clean.
 *
 * The DISCOVERY is shared — one network round-trip serves every
 * concurrent miss — but each caller reloads its own registry from the
 * written file afterwards. A caller inside the cooldown window still
 * reloads (the file is local); the window only stops repeat
 * discoveries: a second miss soon after is a typo or a retry loop, not
 * new information. */
const MODEL_CONFIG_REFRESH_COOLDOWN_MS = 30_000
let modelConfigRefreshInFlight: Promise<boolean> | undefined
let modelConfigRefreshLastAttemptAt = 0

async function reloadCallerRegistry(registry: {
	refresh: (options?: { allowNetwork?: boolean }) => Promise<unknown>
}): Promise<boolean> {
	try {
		await registry.refresh({ allowNetwork: false })
		return true
	} catch {
		return false
	}
}

export async function refreshModelConfigForLookup(
	modelsJsonPath: string,
	registry: { refresh: (options?: { allowNetwork?: boolean }) => Promise<unknown> },
	installOAuth?: (runtime: ModelRuntime) => void,
): Promise<boolean> {
	if (getEnvironmentApiKey()) return false
	if (!modelConfigRefreshInFlight && Date.now() - modelConfigRefreshLastAttemptAt >= MODEL_CONFIG_REFRESH_COOLDOWN_MS) {
		modelConfigRefreshInFlight = (async () => {
			try {
				// Inside the try on purpose: a config that cannot be read (corrupted
				// mid-session) must degrade to the not-found error, not throw.
				const config = loadConfig()
				const authPath = loginAuthPath(dirname(modelsJsonPath))
				const oauthInstall = !config.apiKey ? installOAuth : undefined
				const oauthCredential = oauthInstall ? readStoredCredential(KIMCHI_PROVIDER_ID, authPath) : undefined
				const options: DiscoverModelsOptions =
					oauthCredential?.type === "oauth" && oauthInstall
						? { endpoint: config.customLlmEndpoint, refreshOAuth: { authPath, installOAuth: oauthInstall } }
						: {}
				if (!config.apiKey && !options.refreshOAuth) return false
				await updateModelsConfig(modelsJsonPath, config.apiKey, options)
				return true
			} catch {
				return false
			} finally {
				modelConfigRefreshLastAttemptAt = Date.now()
				modelConfigRefreshInFlight = undefined
			}
		})()
	}
	const discovered = await modelConfigRefreshInFlight
	if (discovered === false) return false
	// The discovery wrote the file (or a recent attempt already did) — this
	// caller's registry still needs its own reload before the retry.
	return reloadCallerRegistry(registry)
}

/** @internal — test hook resetting the refresh coalescing state. */
export function __resetModelConfigRefreshForTest(): void {
	modelConfigRefreshInFlight = undefined
	modelConfigRefreshLastAttemptAt = 0
}

export async function discoverModelsConfig(
	modelsJsonPath: string,
	apiKey: string,
	options: DiscoverModelsOptions = {},
): Promise<DiscoveredModelsConfig & { refreshed: boolean }> {
	const otherProviders = readExistingProviders(modelsJsonPath)
	const otherModels = extractModelsFromProviders(
		otherProviders as Record<string, { models?: PiModelConfig[] }>,
		modelsJsonPath,
	)

	const cachedResult = () => {
		const cached = readCachedMetadata(modelsJsonPath) ?? []
		return {
			models: sortModels([...cached, ...otherModels]),
			providers: buildModelsConfig(cached, options.endpoint, options.organizationId).providers,
			refreshed: false,
		}
	}
	if (!apiKey && !options.refreshOAuth) return cachedResult()

	let discoveryApiKey = apiKey
	let discoveryOptions: FetchModelsOptions = options
	let fetched: ModelMetadata[]
	try {
		if (!apiKey && options.refreshOAuth) {
			const { authPath, preflight, credentials, installOAuth } = options.refreshOAuth
			const storedCredential = readStoredCredential(KIMCHI_PROVIDER_ID, authPath)
			if (storedCredential?.type === "oauth") discoveryApiKey = storedCredential.access
			const matchingPreflight =
				preflight?.authPath === authPath &&
				storedCredential?.type === "oauth" &&
				preflight.fingerprint === oauthCredentialFingerprint(storedCredential)
					? preflight
					: undefined
			let resolution: Awaited<ReturnType<typeof resolveRefreshAwareKimchiAuth>>
			try {
				if (matchingPreflight && "error" in matchingPreflight) throw matchingPreflight.error
				resolution =
					matchingPreflight?.resolution ??
					(await resolveRefreshAwareKimchiAuth({ authPath, modelsPath: modelsJsonPath, credentials }, installOAuth))
			} catch (error) {
				throw normalizeOAuthDiscoveryError(error)
			}
			const credential = matchingPreflight ? storedCredential : resolution.credential
			if (credential?.type !== "oauth") return cachedResult()
			discoveryApiKey = credential.access
			discoveryOptions = {
				...options,
				organizationId: typeof credential.orgId === "string" ? credential.orgId : options.organizationId,
			}
			if (
				resolution.refreshed &&
				resolution.credential?.type === "oauth" &&
				credential.access === resolution.credential.access
			) {
				clearRefreshedCredentialStale(resolution.previousAccessToken, credential.access, KIMCHI_PROVIDER_ID)
				const synchronizeCredential = options.refreshOAuth.syncOAuthCredential ?? syncOAuthCredentialToKimchiProviders
				await synchronizeCredential(options.refreshOAuth.authPath, modelsJsonPath, { ...credential })
			}
		}
		fetched = await fetchAvailableModels(discoveryApiKey, discoveryOptions)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		// Refresh is an authenticated call: a 401 means the on-disk key is
		// dead, not absent. Mark before the rethrow decision so the mark
		// survives the cached-fallback path too.
		if (isAuthRejectedMessage(message)) {
			markCredentialStale(discoveryApiKey, KIMCHI_PROVIDER_ID)
		}
		// Environment-account discovery must not populate UI metadata from the
		// saved account when cached fallback is explicitly disabled.
		if (options.allowCachedFallback === false) throw err
		const cached = readCachedMetadata(modelsJsonPath) ?? []
		if (cached.length === 0 && otherModels.length === 0) throw err
		console.warn(`Failed to refresh models from API, using cached list: ${message}`)
		return {
			models: sortModels([...cached, ...otherModels]),
			providers: buildModelsConfig(cached, discoveryOptions.endpoint, discoveryOptions.organizationId).providers,
			refreshed: false,
		}
	}
	// Authenticated success clears marks from earlier 401s.
	clearCredentialStale(KIMCHI_PROVIDER_ID)

	// Persist deprecation state (replacement_model, alternatives, notes) before
	// filtering: entries for models excluded below still inform role remapping
	// and retirement warnings on later runs. Best-effort — the sidecar is
	// auxiliary, and a stale one is better than a failed metadata refresh.
	try {
		writeModelDeprecations(modelsJsonPath, fetched)
	} catch (err) {
		console.warn("[model-deprecation] failed to persist sidecar:", err)
	}

	// Deprecation is a signalling boundary, sunset is the serving boundary:
	// the proxy keeps routing deprecated models (translating to a configured
	// replacement or passing through) until sunset_at, so models in the
	// deprecated window stay in models.json and the /model selector. Only
	// past-sunset entries are dropped.
	const activeModels = fetched.filter((m) => {
		const state = deriveDeprecationState(m)
		return state !== "sunset" && m.limits.max_output_tokens > 0
	})
	if (activeModels.length === 0 && fetched.length > 0) {
		if (options.requireActiveModels) {
			throw new ModelsFetchError("No active Kimchi models are available for this API key", { transient: false })
		}
		console.warn("All models from the API are deprecated or sunset. No active models available.")
	}
	const models = sortModels(activeModels)
	return {
		models: sortModels([...activeModels, ...otherModels]),
		providers: buildModelsConfig(models, discoveryOptions.endpoint, discoveryOptions.organizationId).providers,
		refreshed: true,
	}
}
