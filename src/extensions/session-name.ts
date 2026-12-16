/**
 * Session Name Extension
 *
 * Auto-names sessions from the first few user messages after the first turn.
 * Everything else (manual rename, --name flag, terminal title, get_session_name tool)
 * is handled upstream by pi-coding-agent.
 */

import { basename } from "node:path"
import {
	type ExtensionAPI,
	type ExtensionContext,
	parseSkillBlock,
	SettingsManager,
	type TurnEndEvent,
} from "@earendil-works/pi-coding-agent"
import { gatewayAuthHeaders, resolveGatewayCredentials } from "../auth/gateway-credentials.js"
import { loadConfig, RETRY_DEFAULTS } from "../config.js"
import { fetchWithRetry } from "../utils/http.js"
import { notifyUser } from "../utils/notify-user.js"
import { SKILL_INVOKE_PREFIX } from "./skills-manager/skill-triggers.js"
import { createNativeUsageCapture } from "./work-attribution/native-usage.js"
import { getWorkId, pinWorkContext, recordProviderRequest, warnWorkAttribution } from "./work-attribution.js"

export const SESSION_NAME_MODEL = "deepseek-v4.1-flash-1214"
const SESSION_NAME_TIMEOUT_MS = 10_000
const SESSION_NAME_MAX_ATTEMPTS = 3

const SESSION_NAME_MAX_LEN = 50
const SESSION_NAME_SYSTEM_PROMPT = `Name the user's actual task: lead with the action and name the affected component, bug, or feature. Ignore greetings and conversational filler, and avoid generic labels like requests for general help. Respond ONLY with the title (3-6 words, max ${SESSION_NAME_MAX_LEN} chars). No quotes, explanation, or markdown.`
const HINT_MAX_LEN = 500

function getSessionNameMaxRetries(cwd: string): number {
	try {
		const maxRetries = SettingsManager.create(cwd).getRetrySettings().maxRetries
		return Number.isFinite(maxRetries) ? Math.min(maxRetries, 2) : Math.min(RETRY_DEFAULTS.maxRetries, 2)
	} catch {
		return Math.min(RETRY_DEFAULTS.maxRetries, 2)
	}
}

function capHint(hint: string): string {
	if (hint.length <= HINT_MAX_LEN) return hint
	return `${hint.slice(0, HINT_MAX_LEN).trimEnd()}...`
}

/**
 * Extract the earliest user messages from the session.
 * We search from the START (oldest) because the first message typically
 * describes the actual task — later messages are just follow-ups,
 * confirmations, or corrections ("yeah", "apply it", etc.).
 */
export function extractFirstUserMessage(ctx: ExtensionContext): string | null {
	const branch = ctx.sessionManager.getBranch()
	const fromBranch = extractEarlyUserText(branch)
	if (fromBranch) return fromBranch

	const entries = ctx.sessionManager.getEntries()
	return extractEarlyUserText(entries)
}

type SessionEntries = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>

/**
 * Title hint for one user message, or null when the message is not a skill
 * invocation and should be used as-is. Skill invocations arrive pre-expanded
 * with instructions the user did not write, and the user's request sits after
 * them (or is absent). Native CLI expansion uses the `<skill>` block; the ACP
 * server rewrites `/skill:<name> args` to `Invoking skill: <name>` + body +
 * args, whose arguments are always trailing.
 *
 * `standAlone` marks hints whose user text sits at the end and would be cut
 * by the hint cap if bundled behind an earlier message; name-only hints have
 * nothing at risk and can bundle for context. ACP expansions are always
 * marked stand-alone: their rewrite exposes no body/args boundary, so args
 * presence is indistinguishable and the tail (which may be skill-body end
 * when no arguments were given) must stay inside the cap window.
 */
function titleHintFromText(text: string): { hint: string; standAlone: boolean } | null {
	const normalized = text.replaceAll("\r\n", "\n")
	const native = parseSkillBlock(normalized)
	if (native) {
		const hint = native.userMessage ?? native.name
		return { hint, standAlone: Boolean(native.userMessage) }
	}
	if (!normalized.startsWith(SKILL_INVOKE_PREFIX)) return null
	const firstNewline = normalized.indexOf("\n")
	if (firstNewline === -1) return null
	const header = normalized.slice(0, firstNewline)
	// Keep the header plus a tail sized to survive capHint intact: the args are
	// at the end, and the skill body between header and args is not user text.
	const tailStart = Math.max(firstNewline + 1, normalized.length - (HINT_MAX_LEN - header.length - 1))
	return { hint: `${header}\n${normalized.slice(tailStart)}`, standAlone: true }
}

/**
 * Iterate forward and collect text from the first few user messages.
 * Bundles up to 3 messages for richer context, capped in total length.
 */
function extractEarlyUserText(entries: SessionEntries): string | null {
	const texts: string[] = []
	for (const entry of entries) {
		if (entry.type !== "message") continue
		const msg = entry.message
		if (msg.role !== "user") continue
		if (!("content" in msg)) continue

		let text: string | null = null
		if (typeof msg.content === "string") {
			text = msg.content.trim()
		} else if (Array.isArray(msg.content)) {
			for (const part of msg.content) {
				if (
					typeof part === "object" &&
					part !== null &&
					"type" in part &&
					(part as { type: string }).type === "text" &&
					"text" in (part as { text?: string })
				) {
					text = (part as { text: string }).text.trim()
					break
				}
			}
		}

		if (text && !/^(?:hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you)[\s!.?]*$/i.test(text)) {
			const skillHint = titleHintFromText(text)
			// An arg-carrying invocation is self-sufficient naming input: the
			// user's request rides at its end, and an earlier bundled message
			// would push it past the cap. A name-only invocation has nothing at
			// risk and keeps bundling for context.
			if (skillHint?.standAlone) return skillHint.hint
			texts.push(skillHint?.hint ?? text)
			if (texts.length >= 3) break
		}
	}

	if (texts.length === 0) return null
	return texts.join("\n---\n")
}

/**
 * Deterministic title: truncate name at SESSION_NAME_MAX_LEN chars at last space.
 */
export function deterministicFallback(input: string): string {
	const max = SESSION_NAME_MAX_LEN
	const normalized = input.trim().replace(/\s+/g, " ")
	if (normalized.length <= max) return normalized
	const truncated = normalized.slice(0, max)
	const lastSpace = truncated.lastIndexOf(" ")
	return (lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated).trim()
}

type SessionNameFailure = {
	category: "missing_credentials" | "http_error" | "transport_error" | "empty_response"
	hasCredentials: boolean
	status?: number
}

type SessionNameSuggestion =
	| { generated: true; name: string }
	| { generated: false; name: string; failure?: SessionNameFailure }

/**
 * Suggest a session name from the first user text.
 * When quiet is true, suppresses naming errors; attribution failures remain visible.
 */
export async function suggestSessionName(ctx: ExtensionContext, hint?: string, quiet = false): Promise<string> {
	return (await createSessionNameSuggestion(ctx, hint, quiet)).name
}

async function createSessionNameSuggestion(
	ctx: ExtensionContext,
	hint?: string,
	quiet = false,
): Promise<SessionNameSuggestion> {
	const base = basename(ctx.cwd)
	const resolvedHint = hint ?? extractFirstUserMessage(ctx)

	if (!resolvedHint) {
		if (!quiet) {
			if (ctx.hasUI) {
				ctx.ui.notify("Auto-naming: no user message found in this session yet.", "error")
			} else {
				console.error("[kimchi] auto-naming failed: no user message found")
			}
		}
		return { generated: false, name: deterministicFallback(base) }
	}

	const fallback = deterministicFallback(resolvedHint)
	const config = loadConfig({ cwd: ctx.cwd })
	const credentials = resolveGatewayCredentials(config)

	if (!credentials.token) {
		return {
			generated: false,
			name: fallback,
			failure: { category: "missing_credentials", hasCredentials: false },
		}
	}

	const workContext = pinWorkContext(ctx)
	let workId: string | undefined
	try {
		workId = getWorkId(workContext)
	} catch (error) {
		warnWorkAttribution(ctx, error)
	}

	const namingModel = { provider: "kimchi-dev", id: SESSION_NAME_MODEL, api: "openai-completions" }
	let usage: ReturnType<typeof createNativeUsageCapture> | undefined
	try {
		const maxRetries = getSessionNameMaxRetries(ctx.cwd)
		const response = await fetchWithRetry(
			`${config.llmEndpoint.replace(/\/+$/, "")}/chat/completions`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...gatewayAuthHeaders(credentials),
				},
				body: JSON.stringify({
					model: SESSION_NAME_MODEL,
					messages: [
						{ role: "system", content: SESSION_NAME_SYSTEM_PROMPT },
						{
							role: "user",
							content: `Generate a concise, descriptive title for this conversation:\n\n${capHint(resolvedHint)}`,
						},
					],
					max_tokens: 40,
					temperature: 0,
					reasoning_effort: "none",
				}),
			},
			{
				timeoutMs: SESSION_NAME_TIMEOUT_MS,
				retry: { maxRetries },
				fetchImpl: (url, init) => {
					usage?.finish()
					usage = createNativeUsageCapture(namingModel)
					const headers = new Headers(init?.headers)
					if (workId) {
						try {
							const request = recordProviderRequest(
								workContext,
								{ provider: "kimchi-dev", id: SESSION_NAME_MODEL },
								workId,
							)
							headers.set("X-Request-Id", request.requestId)
							usage.bind(request.requestId)
						} catch (error) {
							warnWorkAttribution(ctx, error)
						}
					}
					return fetch(url, { ...init, headers })
				},
			},
		)

		if (!response.ok) {
			if (!quiet) {
				const errorBody = await response.text().catch(() => "")
				const message = `Auto-naming: API error ${response.status} ${response.statusText}${errorBody ? ` - ${errorBody.slice(0, 200)}` : ""}`
				notifyUser(ctx, ctx.hasUI ? message : `[kimchi] ${message}`, "error")
			}
			return {
				generated: false,
				name: fallback,
				failure: { category: "http_error", hasCredentials: true, status: response.status },
			}
		}

		const data = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> }
		usage?.onProviderStreamEvent(data, namingModel)
		usage?.finish()
		const suggestion = data.choices?.[0]?.message?.content?.trim()
		if (suggestion) return { generated: true, name: deterministicFallback(suggestion) }
		return {
			generated: false,
			name: fallback,
			failure: { category: "empty_response", hasCredentials: true },
		}
	} catch (err) {
		if (!quiet) {
			const message = `Auto-naming: ${err instanceof Error ? err.message : String(err)}`
			notifyUser(ctx, ctx.hasUI ? message : `[kimchi] ${message}`, "error")
		}
		return {
			generated: false,
			name: fallback,
			failure: { category: "transport_error", hasCredentials: true },
		}
	} finally {
		usage?.finish()
	}
}

export default function sessionNameExtension() {
	return (pi: ExtensionAPI) => {
		// Failed or exhausted attempts intentionally leave the session unnamed rather than
		// publishing prompt text as a completed caption. There is no terminal prompt fallback here.
		let namingState = { completed: false, inFlight: false, attempts: 0, warnedMissingCredentials: false }
		let generation = 0
		const pendingNames = new Set<Promise<void>>()
		pi.on("session_start", () => {
			namingState = { completed: false, inFlight: false, attempts: 0, warnedMissingCredentials: false }
			generation++
		})

		// Auto-name sessions after the first turn when no name was set.
		//
		// Never await here. `isStreaming` clears only after every turn_end listener settles, but the
		// model loop — the only thing that drains the steering queue — has already stopped by then.
		// Anything typed while a slow listener holds the run open is queued as steering and never sent.
		pi.on("turn_end", (_event: TurnEndEvent, ctx: ExtensionContext) => {
			const state = namingState
			try {
				if (state.completed || state.inFlight) return
				if (ctx.sessionManager.getSessionName()) {
					state.completed = true
					return
				}
				if (state.attempts >= SESSION_NAME_MAX_ATTEMPTS) return
				const hint = extractFirstUserMessage(ctx)
				if (!hint) return
				state.inFlight = true
				const attempt = state.attempts + 1
				const namingGeneration = generation
				const pending = createSessionNameSuggestion(ctx, hint, true)
					// ctx may be stale once this resolves; a throw here would surface as a model error.
					.then((result) => {
						if (!result.generated) {
							const failure = result.failure
							if (failure) {
								if (failure.category !== "missing_credentials") state.attempts = attempt
								if (failure.category !== "missing_credentials" || !state.warnedMissingCredentials) {
									const status = failure.status === undefined ? "" : ` status=${failure.status}`
									const credentials = failure.hasCredentials ? "present" : "absent"
									console.warn(
										`[session-name] auto-caption failed category=${failure.category}${status} attempt=${attempt} credentials=${credentials}`,
									)
								}
								if (failure.category === "missing_credentials") state.warnedMissingCredentials = true
							}
							return
						}
						if (namingGeneration === generation && !ctx.sessionManager.getSessionName()) {
							pi.setSessionName(result.name)
							state.completed = true
						}
					})
					.catch(() => {
						state.attempts = attempt
					})
					.finally(() => {
						state.inFlight = false
						pendingNames.delete(pending)
					})
				pendingNames.add(pending)
			} catch {
				state.inFlight = false
			}
		})

		// One-shot runs exit as soon as the turn ends, which would drop the in-flight request.
		// Safe to await: createSessionNameSuggestion is bounded by SESSION_NAME_TIMEOUT_MS.
		pi.on("session_shutdown", async () => {
			await Promise.all(pendingNames)
		})
	}
}
