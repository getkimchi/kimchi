import type { StreamOptions } from "@earendil-works/pi-ai"
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy"
import { registerApiProvider } from "@earendil-works/pi-ai/compat"
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex"
import { resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import { loadConfig } from "../../config.js"
import { CODEX_PROVIDER_ID, PI_CODEX_PROVIDER_ID } from "../../kimchi-provider.js"
import { chatCompletionsApi } from "../../models.js"
import { getVersion } from "../../utils.js"
import { codexRequestMetadata, resolveCodexSession } from "./codex-request-context.js"

type CodexProvider = ReturnType<typeof openaiCodexProvider>

/** Header carrying a Kimchi API-key session's credential next to the ChatGPT Bearer token. */
export const KIMCHI_KEY_HEADER = "X-API-Key"

/** Header carrying the Kimchi credential when `Authorization` holds the ChatGPT login (SSO). */
export const KIMCHI_AUTHORIZATION_HEADER = "X-Kimchi-Authorization"

/** Organization the Kimchi credential belongs to; the gateway routes SSO traffic by it. */
export const KIMCHI_ORGANIZATION_HEADER = "X-Kimchi-Organization-Id"

/**
 * True when the model feed listed chatgpt rows, which the models refresh
 * persists as the `kimchi-dev/openai-codex` block. Both credential sources are
 * offered: the credential itself is added per request from whichever source the
 * session has. Gates the "OpenAI Codex" entry under "Use a subscription".
 */
export function offersCodexSubscription(registry: { getAll(): readonly { provider: string }[] }): boolean {
	return registry.getAll().some((model) => model.provider === CODEX_PROVIDER_ID)
}

/**
 * Drops "OpenAI Codex" from a provider list unless the gateway offers it, and
 * always drops pi's own `openai-codex` (direct to chatgpt.com).
 */
export function filterCodexSubscription<T extends { id: string }>(providers: T[], codexOffered: boolean): T[] {
	return providers.filter(
		(provider) => provider.id !== PI_CODEX_PROVIDER_ID && (provider.id !== CODEX_PROVIDER_ID || codexOffered),
	)
}

/** Originator the gateway logs for Kimchi traffic (Codex CLI sends its own). */
const CODEX_ORIGINATOR = "kimchi"

/**
 * Correlation data Codex CLI sends, for one request of a session: headers plus
 * the `client_metadata` body field. Keys are fixed; nothing about the machine,
 * workspace or git state is included.
 */
export function codexCorrelation(sessionId: string): {
	headers: Record<string, string>
	clientMetadata: Record<string, string>
} {
	const meta = codexRequestMetadata(sessionId)
	return {
		headers: {
			"thread-id": meta.threadId,
			"x-codex-window-id": meta.windowId,
			"x-codex-turn-metadata": JSON.stringify({
				session_id: meta.sessionId,
				thread_id: meta.threadId,
				turn_id: meta.turnId,
				request_kind: meta.requestKind,
				window_id: meta.windowId,
				window_number: meta.windowNumber,
			}),
		},
		clientMetadata: {
			session_id: meta.sessionId,
			thread_id: meta.threadId,
			turn_id: meta.turnId,
			"x-codex-window-id": meta.windowId,
		},
	}
}

/**
 * Gateway options for a Codex request: SSE, the kimchi user agent and the
 * session's Kimchi credential. Only for a model whose baseUrl is the configured
 * gateway and a session that has a credential; anything else (e.g. an old Codex
 * login pointing at chatgpt.com) is left untouched so the credential never
 * leaves the gateway.
 */
export function withGatewayOptions<
	T extends Pick<StreamOptions, "sessionId" | "cacheRetention" | "onPayload" | "headers"> | undefined,
>(model: { baseUrl: string }, options: T) {
	const config = loadConfig()
	const { token, organizationId, source } = resolveGatewayCredentials(config)
	if (!token || model.baseUrl !== chatCompletionsApi(config.customLlmEndpoint)) return options
	// An API-key session keeps its key in X-API-Key. An SSO session leaves
	// `Authorization` to the ChatGPT login and sends the credential, with the
	// organization the gateway routes by, in the Kimchi headers.
	const credentialHeaders =
		source === "api-key"
			? { [KIMCHI_KEY_HEADER]: token }
			: {
					[KIMCHI_AUTHORIZATION_HEADER]: `Bearer ${token}`,
					...(organizationId ? { [KIMCHI_ORGANIZATION_HEADER]: organizationId } : {}),
				}
	// pi's Codex client defaults User-Agent to "pi (...)"; the gateway attributes traffic by `kimchi/<version>`.
	// pi drops the session id upstream when cacheRetention is "none", so no thread/window data is sent for it.
	// A compaction request (pi sets "none" with a random id) still maps to the compacting session.
	const correlatedSession = resolveCodexSession(options?.cacheRetention === "none" ? undefined : options?.sessionId)
	const correlation = correlatedSession ? codexCorrelation(correlatedSession) : undefined
	const callerOnPayload = options?.onPayload
	return {
		...options,
		transport: "sse" as const,
		headers: {
			"User-Agent": `kimchi/${getVersion()}`,
			...options?.headers,
			originator: CODEX_ORIGINATOR,
			...correlation?.headers,
			...credentialHeaders,
		},
		...(correlation && {
			onPayload: async (payload: unknown, m: Parameters<NonNullable<typeof callerOnPayload>>[1]) => ({
				...(((await callerOnPayload?.(payload, m)) ?? payload) as object),
				client_metadata: correlation.clientMetadata,
			}),
		}),
	}
}

/**
 * Wrap pi's stock Codex Responses client so gateway requests go over SSE and
 * carry the Kimchi credential next to the ChatGPT Bearer token pi adds itself
 * (see withGatewayOptions). The credential is resolved per request so a re-login
 * or key change applies without a restart. Replaces the registry entry for the
 * `openai-codex-responses` api (only the Codex provider uses it).
 */
export function registerGatewayCodexApi(): void {
	const stock = openAICodexResponsesApi()
	registerApiProvider<"openai-codex-responses", StreamOptions>(
		{
			api: "openai-codex-responses",
			stream: (model, context, options) => stock.stream(model, context, withGatewayOptions(model, options)),
			streamSimple: (model, context, options) => stock.streamSimple(model, context, withGatewayOptions(model, options)),
		},
		"kimchi-codex-gateway",
	)
}

/**
 * Pi's stock Codex provider (login flow) under the `kimchi-dev/openai-codex` id, re-labelled, with no
 * hardcoded models: the models come from the gateway feed (models.json).
 */
export function createGatewayCodexProvider(): CodexProvider {
	return {
		...openaiCodexProvider(),
		id: CODEX_PROVIDER_ID,
		name: "OpenAI Codex",
		getModels: () => [],
		getAllModels: () => [],
	}
}
