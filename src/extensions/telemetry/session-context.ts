import crypto from "node:crypto"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { getMe } from "../../api/me.js"
import type { TelemetryConfig } from "../../config.js"
import { isAcpSessionHost } from "../../modes/acp/state.js"
import { getOrgReportingRevision } from "../../org-policy.js"
import { captureTelemetryPolicyGate, readEffectiveTelemetryConfig } from "../../telemetry-policy.js"
import { getOsMetadata } from "../../utils/os-metadata.js"
import { isInSandboxCluster } from "../../utils/sandbox.js"
import { getDetectedVersion } from "../../utils.js"
import { getAgentWorkerParentSessionId, isAgentWorker } from "../agent-worker-context.js"
import { type CumulativeState, collectMetrics, createCumulativeState } from "./accumulator.js"
import type { TelemetryFermentV2Context } from "./ferment-v2-context.js"
import { getAcpAttributes, getPiSessionAttributes } from "./handlers/utils.js"
import { toAttrs } from "./helpers.js"
import { getSessionType } from "./session-type.js"
import { buildLogRecord, type LogRecord, sendLogBatch, sendMetrics } from "./transport.js"

export type TelemetryAttributes = Record<string, string | number | boolean>
export interface BashGuardCounts {
	warn: number
	block: number
	allowedByUserRequest: number
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const TELEMETRY_DRAIN_TIMEOUT_MS = 5_000
export const METRICS_FLUSH_INTERVAL_MS = 30_000
export const LOG_BATCH_FLUSH_INTERVAL_MS = 5_000
export const LOG_BATCH_MAX_SIZE = 20
// Attributes dropped from AMBIENT events while a ferment v2 is active: the
// ferment's message content is not exported for v2 sessions. The raw error
// heads (`error_message`/`error.message`) drop from every event (historical
// behavior); the tool_outcome `message` (classification-derived, raw on the
// fallback path) is scoped to that event name only, so a future event using a
// top-level `message` attribute is not silently stripped.
const V2_AMBIENT_ERROR_MESSAGE_ATTRIBUTES = new Set(["error_message", "error.message"])

// ---------------------------------------------------------------------------
// Process-level ID + shared accumulators
//
// telemetryId is an internal accumulator key (ReplacingMergeTree
// monotonic-flush grouping), not the emitted session id: the per-event
// `session.id` is the pi session id via resolveSessionId() (see
// TelemetryContext.piSessionId).
//
// Accumulators are keyed by telemetryId (not per-session) so that every
// flush sends the monotonically increasing total across ALL agents. This is
// required because the backend uses ReplacingMergeTree: rows with the same
// ORDER BY key are deduplicated and the latest write wins.
// ---------------------------------------------------------------------------

let telemetryId: string | undefined
let accumulatorRevision: number | undefined
const sharedAccumulators = new Map<string, CumulativeState>()

function getOrCreateAccumulator(telemetryId: string): CumulativeState {
	let acc = sharedAccumulators.get(telemetryId)
	if (!acc) {
		acc = createCumulativeState()
		sharedAccumulators.set(telemetryId, acc)
	}
	return acc
}

/** @internal — exposed for testing only */
export function _resetSharedAccumulators(): void {
	if (telemetryId) sharedAccumulators.delete(telemetryId)
	telemetryId = undefined
	accumulatorRevision = undefined
}

// ---------------------------------------------------------------------------
// SessionContext — process-level telemetry state
// ---------------------------------------------------------------------------

/** Interactive TUI renderer a session started in; stamped as `tui_startup_mode`. */
export type TuiStartupMode = "fullscreen" | "regular"

export class TelemetryContext {
	config: TelemetryConfig
	readonly canReport = captureTelemetryPolicyGate()
	telemetryId: string
	/**
	 * The pi session id of the session this context is bound to, captured at
	 * session_start. Emitted as `session.id` (preferred) and `X-Session-Id`.
	 * Undefined until session_start fires — resolveSessionId() falls back to
	 * the process telemetryId then.
	 */
	piSessionId: string | undefined
	telemetryStartMs: number
	/**
	 * Current model, updated from message events; used for domain events that lack a pi context.
	 */
	currentModel = "unknown"
	/**
	 * Current turn index: a 1-based, strictly increasing count of LLM turns
	 * (round-trips) in this session — one per turn_start, across all agent
	 * runs (prompts), never reset mid-session. Events are stamped with the
	 * turn they occurred in. `0` occurs only before the session's first turn
	 * (e.g. a warmup provider call); treat it as "pre-turn", not a turn number.
	 */
	turnIndex = 0
	/** Turn slot allocated to the last user_message (see stampUserMessageTurn). */
	private lastUserMessageTurn = 0
	/** Whether an LLM turn is running: between turn_start and turn_end (or agent_end). */
	private turnRunning = false
	/**
	 * Wall-clock ms when the current user prompt began (set by
	 * handleBeforeAgentStart). Anchor for agent.interrupted's ms_into_turn —
	 * measuring from prompt start (not pi's per-round turn_start) so the value
	 * reads as "how long the agent had been working on this prompt".
	 */
	promptStartMs = 0
	/**
	 * W3C trace context of the most recent provider request, stored by the
	 * before_provider_headers handler (generated per request, or parsed from an
	 * externally supplied traceparent). Requested events (api_request, error)
	 * stamp this so they join to the exact request trace. Provider requests
	 * within one TelemetryContext are sequential (agent loop; in-process
	 * subagents have their own context), so a single slot is sufficient.
	 */
	lastTraceContext: { traceId: string; spanId: string } | undefined
	sentMessages = new Set<string>()
	pendingArgs = new Map<string, { toolName: string; args: unknown }>()
	/** Tool call ids of subagent bash calls whose timeout the budget clamp
	 *  reduced below the resolved value (populated by the subagent-bash-clamp
	 *  channel handler). Their timeout-shaped tool errors are reclassified as
	 *  the `subagent.bash_clamped` lifecycle event instead of a generic
	 *  `tool_failure` error — expected containment, not a failure. */
	clampedBashCalls = new Set<string>()
	messageStartTimes = new Map<string, number>()
	toolStartTimes = new Map<string, number>()
	cumulative: CumulativeState
	/** Bash-tool-guard counters for this session — scoped to this instance. */
	readonly bashGuardCounts: BashGuardCounts = { warn: 0, block: 0, allowedByUserRequest: 0 }
	/**
	 * Active ferment v2 context for emit enrichment, set by the
	 * FERMENT_V2_EVENTS.CONTEXT_CHANGED channel handler subscribed on THIS
	 * instance's event bus (used to be module-global, which leaked one
	 * session's ferment identity into every other session's records).
	 */
	fermentV2Context: TelemetryFermentV2Context | undefined
	/** Tool call ids whose errored result already produced its `tool_outcome`
	 *  record via the per-call handler. The run-final path (messages.ts)
	 *  checks this set so a result that ends the run is not counted twice. */
	toolOutcomeCallIds = new Set<string>()
	inFlight = new Set<Promise<void>>()
	shuttingDown = false
	flushTimer: NodeJS.Timeout | undefined
	logBuffer: LogRecord[] = []
	private logFlushTimer: NodeJS.Timeout | undefined
	lastSessionType: string | undefined
	/** Number of context compactions in the current session. */
	compactionCount = 0
	/** Concrete routed backend model observed at the last assistant message
	 *  when backend routing mapped a virtual id (auto / auto-beta) to a real
	 *  model. Stamped as `routed_model` on steer events so comply-rate slices
	 *  stay usable under routing (mirrors agent.interrupted). */
	lastRoutedModel: string | undefined
	/** Count of steer.fired events emitted in this session, stamped on each
	 *  fire as `steer_ordinal` (1-based) for per-kind sequencing analysis. */
	steerFiredCount = 0
	/** TUI mode captured at session_start from the live interactive renderer
	 *  (`fullscreen` / `regular`), undefined outside the interactive TUI or when
	 *  the renderer cannot be resolved. Snapshot semantics: later fullscreen /
	 *  regular switches must not change it; stamped as `tui_startup_mode` on the
	 *  session.start record. See handlers/session.ts. */
	tuiStartupMode: TuiStartupMode | undefined
	/** Most recent steer.fired in this session, recorded by the steer handler.
	 *  `agent.interrupted` reads this to carry which steer (if any) preceded a
	 *  user abort and how many turns ago (Chunk 4 of the P0 plan). */
	lastSteer: { kind: string; steerId: string; turnIndex: number } | undefined
	/** Cached OS metadata — computed once per SessionContext instance. */
	private osMetadata: ReturnType<typeof getOsMetadata>
	/** Where this kimchi runs: on the user's machine or in a cloud workspace. */
	private readonly sessionLocation: "local" | "remote"

	/** Cached user email from /v1/me — populated once in the background. */
	userEmail: string | undefined
	/** Cached user ID (uuid) from /v1/me — populated once in the background. */
	userId: string | undefined
	/** Resolves when the userEmail has been fetched (or the fetch failed). */
	userEmailReady: Promise<void>
	private resolveUserEmailReady!: () => void

	constructor(config: TelemetryConfig) {
		this.config = config
		this.osMetadata = getOsMetadata()
		this.sessionLocation = isInSandboxCluster() ? "remote" : "local"
		const revision = getOrgReportingRevision()
		if (accumulatorRevision !== revision) {
			_resetSharedAccumulators()
			accumulatorRevision = revision
		}
		telemetryId ??= crypto.randomUUID()
		this.telemetryId = telemetryId
		this.telemetryStartMs = Date.now()
		this.cumulative = getOrCreateAccumulator(this.telemetryId)
		this.userEmailReady = new Promise<void>((resolve) => {
			this.resolveUserEmailReady = resolve
		})
		this.fetchUserEmail()
	}

	get sessionStartNano(): string {
		return this.cumulative.sessionStartNano
	}

	reset(): void {
		if (!this.canReport()) return
		this.telemetryStartMs = Date.now()
		this.currentModel = "unknown"
		this.turnIndex = 0
		this.lastUserMessageTurn = 0
		this.turnRunning = false
		this.promptStartMs = 0
		this.lastTraceContext = undefined
		this.sentMessages.clear()
		this.pendingArgs.clear()
		this.clampedBashCalls.clear()
		this.messageStartTimes.clear()
		this.toolStartTimes.clear()
		this.lastSessionType = undefined
		this.compactionCount = 0
		this.lastRoutedModel = undefined
		this.steerFiredCount = 0
		this.lastSteer = undefined
		this.tuiStartupMode = undefined
		this.toolOutcomeCallIds.clear()
		// Session-scoped tracking state and enrichment context: a session_start
		// on this instance means a fresh session — guard counters and the V2
		// identity must not carry over.
		this.bashGuardCounts.warn = 0
		this.bashGuardCounts.block = 0
		this.bashGuardCounts.allowedByUserRequest = 0
		this.fermentV2Context = undefined
		this.cumulative = getOrCreateAccumulator(this.telemetryId)
		this.inFlight.clear()
		this.shuttingDown = false
		this.logBuffer = []
		this.stopLogFlushTimer()
	}

	/**
	 * Advance the session turn counter for a new LLM turn (called on every
	 * turn_start) and return it. Merges with the user-message slot so values
	 * stay strictly increasing even when a prompt failed to start a turn.
	 */
	advanceTurn(): number {
		this.turnIndex = Math.max(this.turnIndex + 1, this.lastUserMessageTurn)
		this.turnRunning = true
		return this.turnIndex
	}

	/** Mark the running turn as finished (turn_end, agent_end). */
	endTurn(): void {
		this.turnRunning = false
	}

	/**
	 * Turn for a record published from another extension's turn_start
	 * handler: the running turn while one runs, otherwise the turn the next
	 * turn_start will open. The record then gets the same turn whichever
	 * turn_start handler runs first. By turn_start the prompt's user_message
	 * slot is reserved, so that slot is the turn about to open.
	 */
	currentOrNextTurn(): number {
		return this.turnRunning ? this.turnIndex : Math.max(this.turnIndex + 1, this.lastUserMessageTurn)
	}

	/**
	 * Turn for a record published from an input handler, or during a turn:
	 * the running turn while one runs, otherwise the slot the prompt's
	 * user_message will reserve next (see stampUserMessageTurn). Input runs
	 * before that reservation, so a slot reserved by an earlier prompt that
	 * never started a turn belongs to that prompt, not to this one.
	 */
	currentOrNextPromptTurn(): number {
		return this.turnRunning ? this.turnIndex : Math.max(this.turnIndex, this.lastUserMessageTurn) + 1
	}

	/**
	 * Turn slot the run started by this prompt will occupy — stamped on its
	 * user_message record (before_agent_start fires before the first
	 * turn_start). Strictly increasing even when the prompt never starts a
	 * turn (blocked or failed before the agent loop).
	 */
	stampUserMessageTurn(): number {
		this.lastUserMessageTurn = Math.max(this.lastUserMessageTurn + 1, this.turnIndex + 1)
		return this.lastUserMessageTurn
	}

	/** Capture the pi session id for this context. Called from session_start. */
	setPiSessionId(sessionId: string | undefined): void {
		this.piSessionId = sessionId || undefined
	}

	/**
	 * The canonical telemetry session id: the local pi session id when known,
	 * else the process telemetryId (pre-session emissions only).
	 */
	resolveSessionId(): string {
		return this.piSessionId ?? this.telemetryId
	}

	track(p: Promise<void>): void {
		if (this.shuttingDown) return
		this.inFlight.add(p)
		p.finally(() => this.inFlight.delete(p))
	}

	/**
	 * Trace-context attributes stamped on request-scoped events (api_request,
	 * error) so they join to the exact provider request's trace. Empty when no
	 * provider request has happened yet (or the traceparent was malformed).
	 */
	getTraceAttributes(): TelemetryAttributes {
		if (!this.lastTraceContext) return {}
		return { "request.trace_id": this.lastTraceContext.traceId, "request.span_id": this.lastTraceContext.spanId }
	}

	/**
	 * Emit a ferment lifecycle event with explicit identifiers that cannot be
	 * clobbered by the auto-inject in `emit()`.
	 *
	 * Use this for all ferment.* events where the active ferment may already
	 * have been cleared by the time the event fires (e.g. ferment.completed
	 * fires after runtime.setActive(undefined)).
	 *
	 * Deliberately skips the session.type_changed side-effect — that is for
	 * ambient session events, not explicit lifecycle events.
	 */
	emitWithIds(
		eventName: string,
		attrs: TelemetryAttributes & { ferment_id: string; phase_id?: string; step_id?: string },
		ctx?: ExtensionContext,
	): void {
		const { session_type, source, ...commonAttrs } = this.getCommonAttributes(ctx)
		const parentAttr = this.getParentSessionAttribute()
		const merged: TelemetryAttributes = {
			source,
			session_type,
			...this.osMetadata,
			...attrs,
			"user.account_uuid": this.userId ?? "",
			...commonAttrs,
			...(parentAttr ?? {}),
		}
		this.enqueueLogRecord(buildLogRecord(this.resolveSessionId(), eventName, toAttrs(merged)))
	}

	emit(
		eventName: string,
		attrs?: TelemetryAttributes,
		ctx?: ExtensionContext,
		commonOverrides?: TelemetryAttributes,
	): void {
		if (!this.canReport()) return
		const fermentV2 = this.fermentV2Context
		const eventAttrs: TelemetryAttributes =
			fermentV2 && attrs
				? Object.fromEntries(
						Object.entries(attrs).filter(
							([key]) =>
								!V2_AMBIENT_ERROR_MESSAGE_ATTRIBUTES.has(key) && !(eventName === "tool_outcome" && key === "message"),
						),
					)
				: { ...(attrs ?? {}) }
		const { session_type, source, ...commonAttrs } = this.getCommonAttributes(ctx)
		const parentAttr = this.getParentSessionAttribute()

		// Detect and emit session.type_changed when the type transitions
		if (this.lastSessionType !== undefined && session_type !== this.lastSessionType) {
			const changeAttrs = toAttrs({
				session_type,
				previous_session_type: this.lastSessionType,
				source,
				session_location: this.sessionLocation,
				...fermentTelemetryAttributes(fermentV2),
				"telemetry.cli_version": getDetectedVersion(),
				...(parentAttr ?? {}),
			})
			this.logBuffer.push(buildLogRecord(this.resolveSessionId(), "session.type_changed", changeAttrs))
		}
		this.lastSessionType = session_type

		const merged: TelemetryAttributes = {
			...eventAttrs,
			...this.osMetadata,
			source,
			session_type,
			...fermentTelemetryAttributes(fermentV2),
			"user.account_uuid": this.userId ?? "",
			...commonAttrs,
			// Caller-supplied overrides for common attributes (e.g. the
			// tool_decision accept-rate record reports model=auto from the
			// user's selection instead of the router's concrete pick).
			...commonOverrides,
			...(parentAttr ?? {}),
		}
		this.enqueueLogRecord(buildLogRecord(this.resolveSessionId(), eventName, toAttrs(merged)))
	}

	/**
	 * Returns the spawning (parent) session's pi session id when this process is
	 * inside an Agent-subagent run, undefined otherwise. The Agent runner captures
	 * the owner in the worker's per-run context and retains it for resumes; a
	 * sibling worker cannot replace it. A legacy subprocess retains its
	 * launch-scoped environment fallback. Parent-session events never get a parent.
	 *
	 * Used for both the `session.parent_id` telemetry attribute and the
	 * X-Parent-Session-Id provider header (chat_completions pipeline).
	 */
	getParentSessionId(): string | undefined {
		if (!isAgentWorker()) return undefined
		return getAgentWorkerParentSessionId()
	}

	private getParentSessionAttribute(): TelemetryAttributes | undefined {
		const parentSessionId = this.getParentSessionId()
		return parentSessionId ? { "session.parent_id": parentSessionId } : undefined
	}

	private getCommonAttributes(
		ctx?: ExtensionContext,
	): TelemetryAttributes & { session_type: "ferment" | "coding"; source: "cli" | "acp"; model: string } {
		return {
			source: isAcpSessionHost() ? "acp" : "cli",
			session_type: getSessionType(this.fermentV2Context, this.piSessionId),
			session_location: this.sessionLocation,
			model: this.currentModel,
			"telemetry.cli_version": getDetectedVersion(),
			...getAcpAttributes(),
			...(ctx ? getPiSessionAttributes(ctx) : {}),
		}
	}

	/** Append a pre-built log record to the buffer and schedule/trigger a flush. */
	private enqueueLogRecord(record: LogRecord): void {
		if (!this.canReport()) return
		this.logBuffer.push(record)
		if (this.logBuffer.length >= LOG_BATCH_MAX_SIZE) {
			this.flushLogBuffer()
		} else if (this.logFlushTimer === undefined) {
			this.logFlushTimer = setTimeout(() => this.flushLogBuffer(), LOG_BATCH_FLUSH_INTERVAL_MS)
		}
	}

	retire(): void {
		this.logBuffer = []
		this.stopLogFlushTimer()
		this.stopFlushTimer()
	}

	flushLogBuffer(): void {
		this.stopLogFlushTimer()
		if (!this.canReport()) {
			this.logBuffer = []
			return
		}
		if (this.logBuffer.length === 0) return
		const records = this.logBuffer.splice(0)
		this.track(this.userEmailReady.then(() => sendLogBatch(this.config, records, this.userEmail, this.canReport)))
	}

	private stopLogFlushTimer(): void {
		if (this.logFlushTimer !== undefined) {
			clearTimeout(this.logFlushTimer)
			this.logFlushTimer = undefined
		}
	}

	flushMetrics(): void {
		if (!this.canReport()) return
		const consent = readEffectiveTelemetryConfig()
		if (!this.config.enabled || !consent.enabled || this.cumulative.prCost?.consentVersion !== consent.consentVersion)
			this.cumulative.prCost = undefined
		const prCost = this.cumulative.prCost
		const metrics = collectMetrics(this.cumulative)
		if (metrics.length > 0) {
			this.track(
				this.userEmailReady.then(() => {
					if (!this.canReport()) return
					const currentConsent = readEffectiveTelemetryConfig()
					const allowPRCostMetrics =
						this.config.enabled && currentConsent.enabled && prCost?.consentVersion === currentConsent.consentVersion
					if (!allowPRCostMetrics && prCost === this.cumulative.prCost) this.cumulative.prCost = undefined
					return sendMetrics(
						this.config,
						this.resolveSessionId(),
						metrics
							.filter((m) => m.scope !== "aggregate" || (allowPRCostMetrics && prCost === this.cumulative.prCost))
							.map((m) => ({
								...m,
								attrs: {
									...m.attrs,
									// Process-level client identity, mirroring the log-record
									// common attributes so metric aggregations can split by
									// harness path (cli) or ACP client (acp_client_name).
									source: isAcpSessionHost() ? "acp" : "cli",
									session_location: this.sessionLocation,
									...getAcpAttributes(),
									...(m.scope === "aggregate" ? {} : { "user.account_uuid": this.userId ?? "" }),
								},
							})),
						this.sessionStartNano,
						undefined,
						(current) =>
							this.config.enabled &&
							prCost === this.cumulative.prCost &&
							prCost?.consentVersion === current.consentVersion,
						this.canReport,
					)
				}),
			)
		}
	}

	startFlushTimer(): void {
		this.stopFlushTimer()
		this.flushTimer = setInterval(() => this.flushMetrics(), METRICS_FLUSH_INTERVAL_MS)
	}

	stopFlushTimer(): void {
		if (this.flushTimer !== undefined) {
			clearInterval(this.flushTimer)
			this.flushTimer = undefined
		}
	}

	private fetchUserEmail(): void {
		const { apiKey } = this.config
		if (!apiKey) {
			this.resolveUserEmailReady()
			return
		}
		getMe(apiKey)
			.then((me) => {
				this.userId = me.id
				this.userEmail = me.email
			})
			.catch(() => {
				// best effort — telemetry continues without email
			})
			.finally(() => {
				this.resolveUserEmailReady()
			})
	}

	async drain(): Promise<void> {
		this.messageStartTimes.clear()
		this.toolStartTimes.clear()
		this.stopFlushTimer()
		this.flushLogBuffer()
		this.flushMetrics()
		this.shuttingDown = true
		if (this.inFlight.size > 0) {
			await Promise.race([
				Promise.allSettled([...this.inFlight]),
				new Promise<void>((resolve) => setTimeout(resolve, TELEMETRY_DRAIN_TIMEOUT_MS)),
			])
		}
	}
}

function fermentTelemetryAttributes(fermentV2: TelemetryFermentV2Context | undefined): TelemetryAttributes {
	if (fermentV2) {
		return {
			ferment_id: fermentV2.id,
			ferment_v2_id: fermentV2.id,
			ferment_version: "v2",
			ferment_revision: fermentV2.revision,
			status: fermentV2.status,
		}
	}
	return {}
}
