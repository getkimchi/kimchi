export type LLMGatewayErrorReason =
	| "budget_exhausted"
	| "rate_limit"
	| "transport_failure"
	| "stream_interrupted"
	| "provider_5xx"
	| "provider_error"
	| "bad_request"
	| "content_filter"
	| "context_window_exceeded"
	| "invalid_request_payload"
	| "model_retired"
	| "platform_key_unavailable"
	| "credits_exhausted"

export const LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE = 74
const LLM_GATEWAY_REQUEST_EXIT_CODE = 1

const LLM_GATEWAY_REASON_POLICIES: Record<
	LLMGatewayErrorReason,
	{ readonly retryable: boolean; readonly isInfrastructure: boolean; readonly exitCode: number }
> = {
	budget_exhausted: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	rate_limit: { retryable: true, isInfrastructure: true, exitCode: LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE },
	transport_failure: { retryable: true, isInfrastructure: true, exitCode: LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE },
	stream_interrupted: { retryable: true, isInfrastructure: true, exitCode: LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE },
	provider_5xx: { retryable: true, isInfrastructure: true, exitCode: LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE },
	provider_error: { retryable: true, isInfrastructure: true, exitCode: LLM_GATEWAY_INFRASTRUCTURE_EXIT_CODE },
	bad_request: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	content_filter: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	context_window_exceeded: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	invalid_request_payload: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	model_retired: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	platform_key_unavailable: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
	credits_exhausted: { retryable: false, isInfrastructure: false, exitCode: LLM_GATEWAY_REQUEST_EXIT_CODE },
}

/** A suggested_alternatives entry from a model_gone verdict: the gateway's
 * deprecation service serves objects shaped {"id": "glm-5.3", "reason": "..."}
 * (reason omitted when unset). Legacy string entries ("glm-5.3") are tolerated
 * when parsing; the normalized shape here is objects. */
export interface ModelRetiredAlternative {
	readonly slug: string
	readonly reason?: string
}

/** Replacement hints extracted from a model_retired gateway verdict (Scenario B). */
export interface ModelRetiredInfo {
	readonly replacement?: string
	readonly alternatives: ModelRetiredAlternative[]
	readonly docs?: string
}

export class LLMGatewayError {
	readonly name = "LLMGatewayError"
	readonly reason: LLMGatewayErrorReason
	readonly rawMessage: string
	readonly httpStatusCode?: number
	readonly modelRetiredInfo?: ModelRetiredInfo

	constructor(params: {
		reason: LLMGatewayErrorReason
		rawMessage: string
		httpStatusCode?: number
		modelRetiredInfo?: ModelRetiredInfo
	}) {
		this.reason = params.reason
		this.rawMessage = params.rawMessage
		this.httpStatusCode = params.httpStatusCode
		this.modelRetiredInfo = params.modelRetiredInfo
	}

	get retryable(): boolean {
		return LLM_GATEWAY_REASON_POLICIES[this.reason].retryable
	}

	get isInfrastructure(): boolean {
		return LLM_GATEWAY_REASON_POLICIES[this.reason].isInfrastructure
	}

	exitCode(): number {
		return LLM_GATEWAY_REASON_POLICIES[this.reason].exitCode
	}
}

// Status values may arrive JSON-quoted (the gateway sends "code":"400"), so
// the key/value-shaped patterns tolerate surrounding quotes; (?:"|\b) keeps
// prose like "400 status code" matching while "400" inside a longer number
// ("4000") still fails the capture.
const HTTP_STATUS_RES = [
	/"code"\s*:\s*"?(400|429|500|502|503|504|524|529)(?:"|\b)/i,
	/\bcode\s*(?:=|:)?\s*"?(400|429|500|502|503|504|524|529)(?:"|\b)/i,
	/\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*(?:=|:)?\s*"?(400|429|500|502|503|504|524|529)(?:"|\b)/i,
	/\b(400|429|500|502|503|504|524|529)\s+status\s+code\b/i,
	/\b(400)\s+bad\s+request\b/i,
	/\b(429)\s+(?:too many requests|rate.?limit(?:ed)?)\b/i,
	/\b(500)\s+(?:internal server error|server error)\b/i,
	/\b(502)\s+bad gateway\b/i,
	/\b(503)\s+(?:service unavailable|server error)\b/i,
	/\b(504)\s+gateway timeout\b/i,
	/\b(?:cloudflare\s+)?(524)\s+timeout\b/i,
	/\b(529)\s+overloaded\b/i,
	/\b(413)\s+(?:<html\b|request entity too large|content too large|payload too large)/i,
]

const FIVE_XX_STATUS_CODES = new Set([500, 502, 503, 504, 524, 529])

const INVALID_REQUEST_PAYLOAD_RE = /tools must not be an empty array/i
const CONTENT_FILTER_RE = /\bfinish_reason:\s*content_filter\b|\bcontent[- ]?filter\b/i
const CONTEXT_WINDOW_RE =
	/ContextWindowExceeded|context(?:\s|-)?(?:window|length|overflow)|maximum context|prompt too long|longer than the model'?s context length|request[_ ]entity[_ ]too[_ ]large|request_too_large/i
const NON_GATEWAY_PROVIDER_VERDICT_RE =
	/unauthorized|authentication[_\s]?(?:error|failed)|invalid api key|\b401\b|\b403\b|permission denied|account.{0,40}\b(?:terminated|suspended|deactivated|disabled)\b|quota|billing|insufficient_quota|out of budget|exhausted (?:its |your )?credits|out of credits|usage limit/i

const BUDGET_EXHAUSTED_RE = /budget\s+exhausted/i

/** The proxy's own 503 when the platform-managed (pre-configured) surface
 * cannot serve: no configured key, a tripped breaker, or a rejected key. The
 * body is Kimchi-authored and user-facing by construction (it tells the user
 * their own providers still work), so it is classified as its own reason and
 * rendered from this fixed copy rather than sanitized into a generic
 * provider-5xx message. */
const PLATFORM_KEY_UNAVAILABLE_RE = /Kimchi-provided \S+ models are temporarily unavailable/i

/** The gateway's own 402 when the serving account is out of credits (the
 * managed/pre-configured surface and serverless). Must precede the
 * non-gateway provider-verdict match below: without its own reason the body
 * falls into that class, which renders raw and retries — one wasted request
 * and no billing presentation. */
const CREDITS_EXHAUSTED_RE = /exhausted (?:its |your )?credits|out of credits/i

/** The canonical platform-key-unavailable message the sanitizer renders,
 * never the raw error — the classification matches content only. Keep in sync
 * with the proxy's `platformKeyUnavailableBody`
 * (pkg/proxy/services/client/httpclient.go). */
export const PLATFORM_KEY_UNAVAILABLE_MESSAGE =
	"Kimchi-provided KT models are temporarily unavailable; your own providers still work"

/** The canonical out-of-credits message the sanitizer renders, never the raw
 * error. Keep in sync with the proxy's `simulateOutOfCreditsResponse` body
 * (pkg/proxy/services/chat/chat.go) — same rule as the platform-key message:
 * the classification matches content only, so nothing the sender wrote is
 * echoed back. */
export const CREDITS_EXHAUSTED_MESSAGE =
	"The provider for this model has exhausted its credits and cannot process requests. Top up your balance to continue."
const RATE_LIMIT_TEXT_RE = /rate.?limit|too many requests/i
const STREAM_INTERRUPTED_RE =
	/stream ended without finish_reason|stream ended before message_stop|ended without finish/i
const HOSTED_VLLM_PROVIDER_ERROR_RE =
	/Hosted_vllmException.*(?:server disconnected|cannot connect to host|connect call failed|cannot schedule new futures after shutdown|executor.*shutdown|upstream request|call_upstream_request_error)|call_upstream_request_error|error sending request/i
const PROVIDER_5XX_TEXT_RE =
	/bad gateway|service(?:\s+is)?\s+(?:temporarily\s+)?unavailable|gateway timeout|internal server error|overloaded|overloaded_error|cloudflare.*timeout|timeout.*cloudflare/i
// Named-phrase forms only; numeric statuses are matched via parseHttpStatusCode.
// `(?:^|:\s)terminated\b`: when undici kills a stream mid-body, fetch rejects
// the body read with TypeError("terminated") and layers record it either bare
// or prefixed ("TypeError: terminated", 'Post "<url>": terminated') — the
// colon alternative catches those forms while keeping prose like "response
// terminated by safety policy" unmatched (space, not colon, before the word).
const TRANSPORT_FAILURE_RE =
	/(?:^|:\s)terminated\b|\bEOF\b|socket(?: connection was)? closed|socket hang up|other side closed|connection closed|connection reset|connection refused|connection lost|broken pipe|fetch failed|network.?error|connection.?error|upstream.?connect|reset before headers|http2 request did not get a response|i\/o timeout|(?:request|connection|socket|network|fetch|read|write|proxy|http2|tls).{0,30}(?:timeout|timed out)|timed out|EPIPE|ERR_SOCKET_CLOSED|ERR_STREAM_PREMATURE_CLOSE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i
const TRANSPORT_TERMINATION_RE =
	/\b(?:connection|request|stream|response|socket|http2 request)\b.{0,40}\b(?:terminated unexpectedly|unexpectedly (?:ended|closed|terminated)|ended unexpectedly|closed unexpectedly)\b/i
const BAD_REQUEST_TEXT_RE = /bad request|BadRequest/i

// Retired-model verdicts from the Kimchi gateway (deprecation protocol):
// Scenario A — HTTP 410 with {"error": {"type": "model_not_found"}} for
// unannounced removal; Scenario B — HTTP 410 with type "model_gone" plus
// replacement / suggested_alternatives / docs hints for announced retirement.
const MODEL_RETIRED_TYPE_RE = /"type"\s*:\s*"model_(?:gone|not_found)"|\bmodel_gone\b/i
const MODEL_RETIRED_TEXT_RE = /\bmodel\b.{0,60}\bhas been (?:retired|removed)\b/i
const GONE_STATUS_RES = [
	/"code"\s*:\s*"?410(?:"|\b)/i,
	/\b(?:http(?:\s+status)?|status(?:\s+code)?|code)\s*(?:=|:)?\s*"?410(?:"|\b)/i,
	/\b410\s+(?:gone|status\s+code)\b/i,
]

function parseGoneStatusCode(rawMessage: string): number | undefined {
	for (const pattern of GONE_STATUS_RES) {
		if (pattern.test(rawMessage)) return 410
	}
	return undefined
}

// Per-entry shapes in suggested_alternatives: the current object form
// ({"id":"...","reason":"..."} — reason optional, key omitted when unset),
// matched entry-by-entry so a missing/reordered reason never swallows a slug.
const ALTERNATIVE_OBJECT_RE =
	/\{[^{}]*?"id"\s*:\s*"((?:[^"\\]|\\.)+)"(?:[^{}]*?"reason"\s*:\s*"((?:[^"\\]|\\.)*)")?[^{}]*?\}/g

/** Gateway-supplied free text (slugs, reasons, replacement, docs) is
 *  interpolated into user-facing terminal output. Strip C0/C1 control
 *  characters — including ANSI escape introducers — so a crafted
 *  model_gone body cannot repaint or clear the user's screen. Newlines and
 *  tabs have no business in a slug/reason either, so they go too. */
export function stripControlChars(value: string): string {
	// biome-ignore lint/complexity/useRegexLiterals: string pattern on purpose — noControlCharactersInRegex only flags literals, and the control ranges here are the whole point.
	return value.replace(new RegExp("[\\u0000-\\u001f\\u007f-\\u009f]", "g"), "")
}

interface ParsedAlternative {
	slug: string
	reason?: string
	priority?: number
}

function parseAlternativesArray(raw: string): ModelRetiredAlternative[] | undefined {
	try {
		const parsed: unknown = JSON.parse(`[${raw}]`)
		if (!Array.isArray(parsed)) return undefined
		const withPriority: ParsedAlternative[] = []
		for (const entry of parsed) {
			if (typeof entry === "string") {
				const slug = stripControlChars(entry)
				if (slug !== "") withPriority.push({ slug })
				continue
			}
			if (entry && typeof entry === "object" && !Array.isArray(entry)) {
				const e = entry as Record<string, unknown>
				const rawSlug = typeof e.id === "string" ? e.id : typeof e.slug === "string" ? e.slug : undefined
				if (rawSlug === undefined) continue
				const slug = stripControlChars(rawSlug)
				if (slug === "") continue
				const reason = typeof e.reason === "string" ? stripControlChars(e.reason) : undefined
				const priority = typeof e.priority === "number" ? e.priority : undefined
				withPriority.push({ slug, reason, priority })
			}
		}
		if (withPriority.length === 0) return undefined
		withPriority.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
		return withPriority.map(({ slug, reason }) => ({ slug, reason }))
	} catch {
		return undefined
	}
}

/** Extract replacement hints from a model_retired error body, when present. */
export function parseModelRetiredInfo(rawMessage: string): ModelRetiredInfo | undefined {
	// Either key ("replacement" from the proxy envelope, "replacementModel"
	// from the deprecation service); the first occurrence in the body wins,
	// and an empty string means "no replacement" — the deprecation service
	// sends replacementModel: "" when it only has alternatives.
	const replacementRaw = /"replacement(?:Model)?"\s*:\s*"([^"]*)"/.exec(rawMessage)?.[1]
	const replacement = replacementRaw ? stripControlChars(replacementRaw) : undefined
	const docsRaw = /"docs"\s*:\s*"([^"]+)"/.exec(rawMessage)?.[1]
	const docs = docsRaw ? stripControlChars(docsRaw) : undefined
	const alternativesMatch = /"(?:suggested_alternatives|alternatives)"\s*:\s*\[([^\]]*)\]/.exec(rawMessage)
	let alternatives: ModelRetiredAlternative[] = []
	if (alternativesMatch) {
		const parsed = parseAlternativesArray(alternativesMatch[1])
		if (parsed) {
			alternatives = parsed
		} else {
			// Fall back to regex parsing for the legacy id/reason object form.
			alternatives = Array.from(alternativesMatch[1].matchAll(ALTERNATIVE_OBJECT_RE), (m) => ({
				slug: stripControlChars(m[1]),
				reason: m[2] !== undefined ? stripControlChars(m[2]) : undefined,
			})).filter((a) => a.slug !== "")
			if (alternatives.length === 0) {
				// Legacy string-array shape: ["glm-5.3", "kimi-k3"]. Escapes are
				// deliberately NOT unescaped here — captured text renders as-is
				// once control characters are stripped, so a crafted body can
				// neither inject ANSI sequences nor smuggle newlines through.
				alternatives = Array.from(alternativesMatch[1].matchAll(/"([^"\\]+)"/g), (m) => ({
					slug: stripControlChars(m[1]),
				})).filter((a) => a.slug !== "")
			}
		}
	}
	if (!replacement && !docs && alternatives.length === 0) return undefined
	return { replacement, alternatives, docs }
}

// "kimi-k2.7 model is rate limited until 2026-08-05T16:27:33Z" — the gateway states an absolute
// reopening time, so every attempt before it fails by construction. Anchored on a digit or Z so
// sentence punctuation backtracks out of the capture instead of reaching Date.parse.
const RATE_LIMIT_UNTIL_RE = /rate.?limited\s+until\s+([0-9T][0-9TZ:+.-]*[0-9Z])/i
const EXPLICIT_ZONE_RE = /[Zz]$|[+-]\d{2}:?\d{2}$/

/** Epoch ms the gateway says the limit lifts, or undefined when it named none or it has passed. */
export function parseRateLimitRetryAt(rawMessage: string, now: number = Date.now()): number | undefined {
	const match = RATE_LIMIT_UNTIL_RE.exec(rawMessage)
	if (!match?.[1]) return undefined
	const stamp = match[1]
	// The gateway reports UTC; Date.parse would read an unzoned stamp as local time.
	const retryAt = Date.parse(EXPLICIT_ZONE_RE.test(stamp) ? stamp : `${stamp}Z`)
	if (Number.isNaN(retryAt) || retryAt <= now) return undefined
	return retryAt
}

/** The gateway reports UTC; only local wall-clock time tells the user when to come back. */
export function formatLocalTime(epochMs: number): string {
	return new Date(epochMs).toLocaleTimeString(undefined, { timeStyle: "short" })
}

/** Rounded to one unit: the exact second of a multi-minute wait is noise. */
export function formatWait(ms: number): string {
	const seconds = Math.max(Math.round(ms / 1000), 0)
	if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`
	const minutes = Math.round(seconds / 60)
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`
	const hours = Math.round(minutes / 60)
	return `${hours} hour${hours === 1 ? "" : "s"}`
}

function parseHttpStatusCode(rawMessage: string): number | undefined {
	for (const pattern of HTTP_STATUS_RES) {
		const match = pattern.exec(rawMessage)
		if (match?.[1]) return Number.parseInt(match[1], 10)
	}
	return undefined
}

function createError(
	reason: LLMGatewayErrorReason,
	rawMessage: string,
	httpStatusCode: number | undefined,
	modelRetiredInfo?: ModelRetiredInfo,
): LLMGatewayError {
	return new LLMGatewayError({ reason, rawMessage, httpStatusCode, modelRetiredInfo })
}

export function classifyLLMGatewayError(rawMessage: string): LLMGatewayError | undefined {
	if (!rawMessage) return undefined

	// Parse the HTTP status once, in status context only (e.g. "code 429",
	// "503 Service Unavailable") — never a bare number. This keeps digits that
	// merely appear in offsets, token counts, or timestamps from fabricating a
	// status, and gives every numeric rule below one shared source of truth.
	const status = parseHttpStatusCode(rawMessage)

	if (INVALID_REQUEST_PAYLOAD_RE.test(rawMessage)) return createError("invalid_request_payload", rawMessage, status)
	if (CONTENT_FILTER_RE.test(rawMessage)) return createError("content_filter", rawMessage, status)
	if (CONTEXT_WINDOW_RE.test(rawMessage)) return createError("context_window_exceeded", rawMessage, status)
	// A retired-model verdict is terminal and user-actionable (switch models);
	// it must win over the generic 4xx and text matching below.
	if (
		MODEL_RETIRED_TYPE_RE.test(rawMessage) ||
		MODEL_RETIRED_TEXT_RE.test(rawMessage) ||
		parseGoneStatusCode(rawMessage) !== undefined
	) {
		return createError(
			"model_retired",
			rawMessage,
			status ?? parseGoneStatusCode(rawMessage),
			parseModelRetiredInfo(rawMessage),
		)
	}
	// Budget exhaustion is a terminal Kimchi verdict even when the gateway
	// describes it using provider-verdict words such as "billing".
	if (BUDGET_EXHAUSTED_RE.test(rawMessage)) return createError("budget_exhausted", rawMessage, status)
	if (CREDITS_EXHAUSTED_RE.test(rawMessage)) return createError("credits_exhausted", rawMessage, status)
	// Must precede the generic 5xx matching: the platform-key body says
	// "temporarily unavailable", which would otherwise classify as provider_5xx.
	if (PLATFORM_KEY_UNAVAILABLE_RE.test(rawMessage)) return createError("platform_key_unavailable", rawMessage, status)
	if (NON_GATEWAY_PROVIDER_VERDICT_RE.test(rawMessage)) return undefined
	if (BAD_REQUEST_TEXT_RE.test(rawMessage) || status === 400) return createError("bad_request", rawMessage, status)

	if (RATE_LIMIT_TEXT_RE.test(rawMessage) || status === 429) return createError("rate_limit", rawMessage, status)
	if (STREAM_INTERRUPTED_RE.test(rawMessage)) return createError("stream_interrupted", rawMessage, status)
	if (HOSTED_VLLM_PROVIDER_ERROR_RE.test(rawMessage)) return createError("provider_error", rawMessage, status)
	if (PROVIDER_5XX_TEXT_RE.test(rawMessage) || (status !== undefined && FIVE_XX_STATUS_CODES.has(status)))
		return createError("provider_5xx", rawMessage, status)
	if (TRANSPORT_FAILURE_RE.test(rawMessage) || TRANSPORT_TERMINATION_RE.test(rawMessage))
		return createError("transport_failure", rawMessage, status)

	return undefined
}
