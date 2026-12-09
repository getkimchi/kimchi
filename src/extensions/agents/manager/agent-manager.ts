import { randomUUID } from "node:crypto"
import { basename } from "node:path"
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable"
import type { Api, Model } from "@earendil-works/pi-ai"
import type { AgentSession, ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent"
import { resolveGatewayCredentials } from "../../../auth/gateway-credentials.js"
import type { SessionResourceFlags } from "../../../cli-args.js"
import { loadConfig } from "../../../config.js"
import { resolveWorkspaceSpec } from "../../../sandbox/cloud/spec.js"
import { loadWorkspaceFile } from "../../../sandbox/cloud/workspace-file.js"
import { listWorkspaces } from "../../../sandbox/cloud/workspaces.js"
import { type AcpSessionCallbacks, AcpSessionDetachedError } from "../../../sandbox/worker/acp-client.js"
import { SESSION_TAG_PARENT_SESSION_ID } from "../../../sandbox/worker/types.js"
import { runAsAgentWorker } from "../../agent-worker-context.js"
import type { RemoteGitWorkflow } from "../../remote-run/git-workflow.js"
import { captureBaseline, resolveSandboxGitConnection, SandboxGitError } from "../../remote-run/sandbox-git.js"
import { type ClonePlan, resolveClonePlan } from "../../teleport/provisioning/clone-plan.js"
import { resolveGitToken } from "../../teleport/provisioning/git-token.js"
import { repoBasename } from "../../teleport/provisioning/paths.js"
import { GitTokenPromptComponent, type GitTokenPromptResult } from "../../teleport/ui/git-token-prompt.js"
import { getWorkId, getWorkSegment, tryWorkAttribution } from "../../work-attribution.js"
import type {
	AgentAbortReason,
	AgentOutcome,
	AgentRecord,
	AgentResumeAttempt,
	AgentTaskRef,
	AgentVisibility,
	IsolationMode,
	SubagentType,
	ThinkingLevel,
} from "../personas/types.js"
import { isActiveStatus } from "../personas/types.js"
import type { RemoteRunState } from "../remote-run-persistence.js"
import { FERMENT_WORKER_BUDGETS } from "../worker-budget-policy.js"
import type { WorkerReportSubmission } from "../worker-report.js"
import {
	type InactivityMode,
	MIN_FINALIZE_TOKEN_BUDGET,
	MIN_TOKEN_BUDGET,
	type RunResult,
	resumeAgent,
	runAgent,
	type ToolActivity,
} from "./agent-runner.js"
import {
	attachRemoteAgent,
	continueRemoteAgent,
	deleteRemoteSession,
	discardLiveKeptAcpClient,
	isRemoteSessionConnected,
	type RemoteSessionMeta,
	runRemoteAgent,
} from "./remote-agent-runner.js"
import { RemoteAgentSession } from "./remote-agent-session.js"
import { formatRunResultText } from "./result-text.js"
import { addUsage, type LifetimeUsage } from "./usage.js"

export type OnAgentComplete = (record: AgentRecord) => void
export type OnAgentStart = (record: AgentRecord, ctx: ExtensionContext) => void
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void
export type OnAgentSessionCreated = (record: AgentRecord, session: AgentSession) => void
export type OnAgentSessionResumed = (record: AgentRecord, session: AgentSession, prompt: string) => void
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }

/** Default max concurrent background agents. */
const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_MAX_CONTINUATION_RESUMES = 2
const DEFAULT_MAX_REPORT_FINALIZERS = 1
const REPORT_FINALIZATION_LIMITS = { maxTurns: 2, maxDuration: 30, tokenBudget: 8192 } as const

/** Result shape returned by `_runRemote()`, mirroring `RunResult` from agent-runner.ts. */
type RemoteRunResult = Omit<RunResult, "session"> & { session: AgentSession }

interface SpawnArgs {
	pi: ExtensionAPI
	ctx: ExtensionContext
	type: SubagentType
	prompt: string
	options: SpawnOptions
}

export interface SpawnOptions {
	description: string
	visibility?: AgentVisibility
	model?: Model<Api>
	maxTurns?: number
	/** Override working directory for the child session (defaults to ctx.cwd). */
	cwd?: string
	/** Inline extensions appended to the child session's loader (load even with extensions disabled). */
	extensionFactories?: InlineExtension[]
	/** Extra inline tool names the host activates for an isolated child. */
	additionalToolNames?: readonly string[]
	/** Keep project settings and configuration in the invoking session when cwd names a review worktree. */
	isolateProjectConfiguration?: boolean
	/** How inactivity is accounted; "model_only" keeps a running tool from counting as inactivity. */
	inactivityMode?: InactivityMode
	/** Ends the child session once the named tool completes and this returns true (an accepted terminal report). */
	shouldTerminateAfterTool?: (toolName: string) => boolean
	isolated?: boolean
	inheritContext?: boolean
	thinkingLevel?: ThinkingLevel
	isBackground?: boolean
	/** When true, runs on a remote sandbox via ACP instead of locally. */
	remote?: boolean
	/** PR-first git intent for remote runs (branch override; presence selects
	 *  keepAlive + baseline capture). Planted onto the record synchronously at
	 *  spawn so `_runRemote` never depends on post-spawn mutation timing. */
	gitWorkflow?: RemoteGitWorkflow
	/** Steer continuation: attach to a KEPT-ALIVE PR session (session/load on
	 *  the persisted ACP id) instead of provisioning a new workspace/session.
	 *  Requires remote: true — `spawn` throws when this invariant is violated. */
	continuation?: { remoteSession: RemoteSessionMeta; acpSessionId: string }
	/** Fired when the remote session is established (or re-established after
	 *  a reattach) — carries the meta + ACP session id needed to persist the
	 *  run for resume-after-restart. Remote runs only. */
	onRemoteReady?: (info: { meta: RemoteSessionMeta; acpSessionId: string }) => void
	/**
	 * Skip the maxConcurrent queue check for this spawn — start immediately even
	 * if the configured concurrency limit would otherwise queue it.
	 */
	bypassQueue?: boolean
	isolation?: IsolationMode
	sessionFile?: string
	sessionDir?: string
	signal?: AbortSignal
	tokenBudget?: number
	taskRef?: AgentTaskRef
	inactivityTimeout?: number
	maxDuration?: number
	onToolActivity?: (activity: ToolActivity) => void
	onTextDelta?: (delta: string, fullText: string) => void
	onSessionCreated?: (session: AgentSession) => void
	onTurnEnd?: (turnCount: number) => void
	onAssistantUsage?: (usage: LifetimeUsage) => void
	onRawNotification?: (params: SessionNotification) => void
	onCompaction?: (info: CompactionInfo) => void
	/** Original Agent tool call id. Captured before any asynchronous child work. */
	toolCallId?: string
}

/** A queued-but-not-started agent, re-spawnable against a new pi/ctx
 *  (see subagent-handoff.ts — the session-replacement hand-off). */
export interface QueuedAgentHandoff {
	id: string
	type: SubagentType
	prompt: string
	options: SpawnOptions
}

function formatTaskRef(ref: AgentTaskRef): string {
	return JSON.stringify(ref)
}

function cumulativeTokenBudget(taskRef: AgentTaskRef): number {
	return FERMENT_WORKER_BUDGETS[taskRef.budget_tier ?? "standard"].cumulativeTokenBudget
}

function applyLinkedWorkerLimits(options: SpawnOptions): SpawnOptions {
	if (!options.taskRef) return options
	const budget = FERMENT_WORKER_BUDGETS[options.taskRef.budget_tier ?? "standard"]
	return {
		...options,
		maxTurns: Math.min(options.maxTurns ?? budget.maxTurns, budget.maxTurns),
		maxDuration: Math.min(options.maxDuration ?? budget.maxDuration, budget.maxDuration),
		tokenBudget: Math.min(options.tokenBudget ?? budget.tokenBudget, budget.tokenBudget),
	}
}

/** Pin the work-attribution segment onto a ctx copy for a local run. Copy
 *  descriptors like Pi's createCommandContext(): a spread would freeze Pi's
 *  lazy getters (model, sessionManager, signal, ...) at spawn and bypass its
 *  stale-context guard. */
function pinWorkContext(ctx: ExtensionContext, remote: boolean | undefined): ExtensionContext {
	if (remote) return ctx
	return Object.defineProperties(
		{},
		{
			...Object.getOwnPropertyDescriptors(ctx),
			workId: { value: tryWorkAttribution(() => getWorkId(ctx)), enumerable: true },
			segment: { value: getWorkSegment(ctx) ?? null, enumerable: true },
		},
	) as ExtensionContext
}

function withAgentReportProtocol(prompt: string, taskRef: AgentTaskRef | undefined): string {
	if (!taskRef) return prompt
	return `You are a Ferment-linked worker Agent.

Task ref: ${formatTaskRef(taskRef)}

Call submit_agent_report alone as your final action. The host binds the report to this worker and ends the run after accepting it, so finish all intended edits and verification before calling it. Report factual progress only:
- status "completed" when the assigned work is complete
- status "partial" when useful work remains
- status "blocked" when external input or an unresolved blocker prevents progress
- steps_completed: concrete steps you finished
- remaining_steps: concrete work still left, or [] when complete
- blockers: blockers only, not generic uncertainty

If you receive a budget warning, use the remaining headroom deliberately. If there is enough room to safely finish and verify the current unit, do that first, then call submit_agent_report. If the budget is nearly exhausted or uncertain, stop work and submit your current state immediately.

${prompt}`
}

function reportFinalizationPrompt(taskRef: AgentTaskRef): string {
	return `You are finalizing the report for this Ferment-linked worker attempt.

Task ref: ${formatTaskRef(taskRef)}

Do not perform more task work, edit files, explore, or run verification. Based only on the work already present in this session, call submit_agent_report alone as your next and final action. Report factual progress. Use status "completed" only if the assigned work is complete; otherwise use "partial" or "blocked", with concrete remaining_steps or blockers.`
}

export class AgentManager {
	private disposed = false
	private remoteSignals = new WeakMap<AgentRecord, AbortSignal>()
	private remoteDetachControllers = new WeakMap<AgentRecord, AbortController>()
	private agents = new Map<string, AgentRecord>()
	private runtimeCleanups = new WeakMap<AgentRecord, () => void>()
	private activeResumePromises = new WeakMap<AgentRecord, Promise<unknown>>()
	private cleanupInterval: ReturnType<typeof setInterval>
	private onComplete?: OnAgentComplete
	private onStart?: OnAgentStart
	private onCompact?: OnAgentCompact
	private onSessionCreated?: OnAgentSessionCreated
	private onSessionResumed?: OnAgentSessionResumed
	private onQueuedAbort?: OnAgentComplete
	private sessionCreatedRecords = new WeakSet<AgentRecord>()
	private maxConcurrent: number

	private queue: { id: string; args: SpawnArgs }[] = []
	private runningBackground = 0

	constructor(
		onComplete?: OnAgentComplete,
		maxConcurrent = DEFAULT_MAX_CONCURRENT,
		onStart?: OnAgentStart,
		onCompact?: OnAgentCompact,
		onSessionCreated?: OnAgentSessionCreated,
		onSessionResumed?: OnAgentSessionResumed,
		onQueuedAbort?: OnAgentComplete,
		private readonly resources: SessionResourceFlags = {},
	) {
		this.onComplete = onComplete
		this.onStart = onStart
		this.onCompact = onCompact
		this.onSessionCreated = onSessionCreated
		this.onSessionResumed = onSessionResumed
		this.onQueuedAbort = onQueuedAbort
		this.maxConcurrent = maxConcurrent
		this.cleanupInterval = setInterval(() => this.cleanup(), 60_000)
	}

	private remoteSignal(record: AgentRecord): AbortSignal {
		let controller = this.remoteDetachControllers.get(record)
		if (!controller) {
			controller = new AbortController()
			this.remoteDetachControllers.set(record, controller)
			if (this.disposed) controller.abort(new AcpSessionDetachedError())
		}
		let signal = this.remoteSignals.get(record)
		if (!signal) {
			signal = record.abortController
				? AbortSignal.any([record.abortController.signal, controller.signal])
				: controller.signal
			this.remoteSignals.set(record, signal)
		}
		return signal
	}

	/** End local observation while leaving worker work available for session resume. */
	detachRemoteRuns(): void {
		for (const record of this.agents.values()) {
			if (!record.remote) continue
			this.remoteSignal(record)
			this.remoteDetachControllers.get(record)?.abort(new AcpSessionDetachedError())
			if (record.remoteSession) discardLiveKeptAcpClient(record.remoteSession)
		}
	}

	setMaxConcurrent(n: number) {
		this.maxConcurrent = Math.max(1, n)
		this.drainQueue()
	}

	getMaxConcurrent(): number {
		return this.maxConcurrent
	}

	spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string {
		const effectiveOptions = applyLinkedWorkerLimits(options)
		// Steer prompts assume sandbox context — never default to a local run.
		if (effectiveOptions.continuation && !effectiveOptions.remote) {
			throw new Error("SpawnOptions.continuation requires remote: true")
		}
		const id = randomUUID().slice(0, 17)
		const abortController = new AbortController()
		const record: AgentRecord = {
			id,
			type,
			description: effectiveOptions.description,
			visibility: effectiveOptions.visibility ?? "user",
			status: effectiveOptions.isBackground ? "queued" : "running",
			modelId: (effectiveOptions.model as { id?: string } | undefined)?.id,
			toolUses: 0,
			startedAt: Date.now(),
			abortController,
			sessionFile: effectiveOptions.sessionFile,
			taskRef: effectiveOptions.taskRef,
			currentAttemptId: 0,
			maxTurns: effectiveOptions.maxTurns,
			resumeAttempts: [],
			lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compactionCount: 0,
			remote: effectiveOptions.remote,
			gitWorkflow: effectiveOptions.gitWorkflow,
			toolCallId: effectiveOptions.toolCallId,
			prompt,
			parentSessionId: ctx.sessionManager.getSessionId(),
			parentSessionFile: ctx.sessionManager.getSessionFile(),
			cwd: ctx.cwd,
		}
		this.agents.set(id, record)

		const workContext = pinWorkContext(ctx, effectiveOptions.remote)
		const args: SpawnArgs = {
			pi,
			ctx: workContext,
			type,
			prompt: withAgentReportProtocol(prompt, effectiveOptions.taskRef),
			options: effectiveOptions,
		}

		if (
			effectiveOptions.isBackground &&
			!effectiveOptions.bypassQueue &&
			this.runningBackground >= this.maxConcurrent
		) {
			this.queue.push({ id, args })
			return id
		}

		try {
			this.startAgent(id, record, args)
		} catch (err) {
			this.agents.delete(id)
			throw err
		}
		return id
	}

	private startAgent(id: string, record: AgentRecord, { pi, ctx, type, prompt, options }: SpawnArgs) {
		record.status = "running"
		record.startedAt = Date.now()
		record.isBackground = options.isBackground ?? false
		if (record.isBackground) this.runningBackground++
		this.onStart?.(record, ctx)

		let detachParentSignal: (() => void) | undefined
		if (options.signal?.aborted) this.abort(id)
		else if (options.signal) {
			const onParentAbort = () => this.abort(id)
			options.signal.addEventListener("abort", onParentAbort, { once: true })
			detachParentSignal = () => options.signal?.removeEventListener("abort", onParentAbort)
		}
		record.detachFromParent = () => {
			detachParentSignal?.()
			detachParentSignal = undefined
		}
		const detach = () => {
			record.detachFromParent?.()
			record.detachFromParent = undefined
		}

		const runPromise = record.remote
			? this._runRemote(record, prompt, options, ctx)
			: runAgent(ctx, type, prompt, {
					...this.resources,
					pi,
					model: options.model,
					maxTurns: options.maxTurns,
					tokenBudget: options.tokenBudget,
					inactivityTimeout: options.inactivityTimeout,
					inactivityMode: options.inactivityMode,
					maxDuration: options.maxDuration,
					cwd: options.cwd,
					extensionFactories: options.extensionFactories,
					additionalToolNames: options.additionalToolNames,
					isolateProjectConfiguration: options.isolateProjectConfiguration,
					agentId: record.id,
					description: record.description,
					workerReport: record.taskRef
						? {
								isAccepted: () => record.agentReport?.attempt_id === record.currentAttemptId,
								// Report acceptance goes through the RECORD, not a manager
								// lookup: after a session replacement the outgoing manager
								// no longer holds the record, and the report must still
								// land (see extractRunningLocal/adoptRecords).
								submit: (report) => {
									const accepted = this.acceptWorkerReport(record, report)
									return {
										accepted,
										message: accepted
											? "Agent report recorded. Worker run complete."
											: "Agent report rejected because this worker is no longer active.",
									}
								},
							}
						: undefined,
					hardTurnLimit: record.taskRef?.kind === "ferment_step",
					shouldTerminateAfterTool: options.shouldTerminateAfterTool,
					isolated: options.isolated,
					inheritContext: options.inheritContext,
					thinkingLevel: options.thinkingLevel,
					sessionFile: options.sessionFile,
					sessionDir: options.sessionDir,
					signal: record.abortController?.signal,
					onToolActivity: (activity) => {
						// Count only terminal statuses — a "pending" notification is
						// not a completed tool use.
						if (activity.status === "completed" || activity.status === "failed") record.toolUses++
						options.onToolActivity?.(activity)
					},
					onTurnEnd: (turnCount) => {
						record.lastTurnCount = turnCount
						options.onTurnEnd?.(turnCount)
					},
					onTextDelta: options.onTextDelta,
					onAssistantUsage: (usage) => {
						addUsage(record.lifetimeUsage, usage)
						options.onAssistantUsage?.(usage)
					},
					onCompaction: (info) => {
						record.compactionCount++
						this.onCompact?.(record, info)
						options.onCompaction?.(info)
					},
					onRuntimeCleanupRegistered: (cleanup) => {
						this.runtimeCleanups.set(record, cleanup)
					},
					onSessionCreated: (session) => {
						this.handleSessionCreated(record, session)
						if (record.pendingSteers?.length) {
							for (const msg of record.pendingSteers) {
								session.steer(msg).catch(() => {})
							}
							record.pendingSteers = undefined
						}
						options.onSessionCreated?.(session)
					},
					onSystemPrompt: (prompt) => {
						record.systemPrompt = prompt
					},
				})
		// Remote runs (fresh and resumed) share one completion wiring; the
		// local chain below is the original code, deliberately untouched.
		const promise = record.remote
			? this.wireRemoteCompletion(record, runPromise, { detach, maxTurns: options.maxTurns })
			: runPromise
					.then(
						({
							responseText,
							session,
							aborted,
							abortReason,
							steered,
							turnsUsed,
							maxTurns,
							planPath,
							autoLoadedSkills,
							droppedToolNames,
						}) => {
							if (record.status !== "stopped") {
								record.status = aborted ? "aborted" : steered ? "steered" : "completed"
							}
							record.abortReason = abortReason
							const finalText = formatRunResultText({ responseText, planPath, autoLoadedSkills, droppedToolNames })
							record.result = finalText
							record.session = session
							record.lastTurnCount = turnsUsed
							// Preserve the effective, normalized turn cap returned by the runner.
							record.maxTurns = maxTurns ?? options.maxTurns
							record.completedAt ??= Date.now()
							record.latestOutcome = buildAgentOutcome(record)

							this.finalizeTerminalRun(record)
							return finalText
						},
					)
					.catch((err) => {
						if (record.status !== "stopped") {
							record.status = "error"
							record.error = err instanceof Error ? err.message : String(err)
						}
						record.completedAt ??= Date.now()
						record.latestOutcome = buildAgentOutcome(record)

						this.finalizeTerminalRun(record)
						return ""
					})
					.finally(() => {
						detach()
						this.cleanupRecordRuntime(record)
						record.promise = undefined
					})

		record.promise = promise
	}

	/** Finalize a terminal local run uniformly on success and error. */
	private finalizeTerminalRun(record: AgentRecord): void {
		if (!record.isBackground && !record.foregroundCompletionPending) return
		if (record.isBackground) this.decrementRunningBackground()
		// A disposed outgoing manager may hand off this obligation.
		if (!this.disposed) {
			record.foregroundCompletionPending = false
			this.onComplete?.(record)
		}
		if (record.isBackground) this.drainQueue()
	}

	/**
	 * Runs a remote agent via ACP on a sandbox worker.
	 *
	 * v1 limitation: only a subset of SpawnOptions is honored — signal, callbacks, and
	 * cwd are forwarded, but maxTurns, tokenBudget, inactivityTimeout, maxDuration,
	 * model, isolated, inheritContext, and thinkingLevel are intentionally ignored.
	 * Remote runs are single-turn (maxTurns: 1) with yolo: true. Multi-turn support,
	 * budget enforcement, and timeout guards are planned for a follow-up PR.
	 */
	private handleSessionCreated(record: AgentRecord, session: AgentSession): void {
		record.cwd = session.sessionManager.getHeader()?.cwd ?? record.cwd
		this.publishSessionCreated(record, session)
	}

	private publishSessionCreated(record: AgentRecord, session: AgentSession): void {
		record.session = session
		record.sessionId = session.sessionId
		if (this.sessionCreatedRecords.has(record)) return
		this.sessionCreatedRecords.add(record)
		this.onSessionCreated?.(record, session)
	}

	private _prepareRemoteAdapter(record: AgentRecord, prompt: string, options: SpawnOptions): RemoteAgentSession {
		const remoteSession = new RemoteAgentSession()
		record.session = remoteSession as unknown as AgentSession
		// Fire onSessionCreated so the activity tracker (in index.ts) can
		// subscribe to session events — specifically activity_reset which
		// fires on WS reattach to clear stale tools from the progress line.
		options.onSessionCreated?.(remoteSession as unknown as AgentSession)
		// Seed the transcript with the user prompt so ConversationViewer shows it
		// immediately, before any assistant text arrives.
		remoteSession.setUserPrompt(prompt)
		return remoteSession
	}

	/** Remote-run event callbacks streaming deltas/tool activity/usage onto
	 *  the record + adapter (shared by the initial run and steer continuations). */
	private _remoteCallbacks(record: AgentRecord, remoteSession: RemoteAgentSession, options: SpawnOptions) {
		return {
			onTextDelta: (delta: string, fullText: string) => {
				remoteSession.appendAssistantText(fullText)
				options.onTextDelta?.(delta, fullText)
			},
			onToolActivity: (activity: ToolActivity) => {
				if (activity.status === "in_progress") {
					remoteSession.recordToolCallStart(activity.toolName, activity.toolCallId, activity.rawInput)
				} else {
					remoteSession.recordToolCallEndFromActivity(activity)
					record.toolUses++
				}
				options.onToolActivity?.(activity)
			},
			onTurnEnd: (turnCount: number) => {
				record.lastTurnCount = turnCount
				remoteSession.incrementTurnCount()
				options.onTurnEnd?.(turnCount)
			},
			onAssistantUsage: (usage: LifetimeUsage) => {
				remoteSession.addUsage(usage)
				addUsage(record.lifetimeUsage, usage)
				options.onAssistantUsage?.(usage)
			},
			onContextUsage: (used: number, size: number) => remoteSession.setContextUsage(used, size),
			onRawNotification: (params: SessionNotification) => {
				options.onRawNotification?.(params)
			},
		}
	}

	/** Shared completion mapping for remote runs: syncs the record with the
	 *  final meta + recovery note, whitelists stop reasons, and shapes the
	 *  RunResult the manager machinery consumes. */
	private async _remoteCompletedResult(
		record: AgentRecord,
		remoteSession: RemoteAgentSession,
		result: Awaited<ReturnType<typeof runRemoteAgent>>,
	): Promise<RemoteRunResult> {
		record.remoteSession = result.remoteSession
		if (result.recoveryNote) {
			record.recoveryNote = result.recoveryNote
		}

		// A failed recovery means the run's outcome is unknown — the run must
		// not read as completed (the post-completion dropdown would offer
		// Review/Sync on a result nobody has). Throw so the manager's catch
		// path marks the record "error" and the failure UX takes over.
		if (result.stopReason === "recovery_failed") {
			throw new Error(
				"the remote run finished during a network disconnect and its result could not be recovered — outcome unknown",
			)
		}
		// Whitelist successful stop reasons: "end_turn" (normal completion) and
		// "recovered" (result replayed after a disconnect). ACP can also resolve
		// a prompt with "refusal", "max_tokens", or "max_turn_requests" — those
		// are failures, not completions. "cancelled" maps to aborted below.
		if (result.stopReason !== "end_turn" && result.stopReason !== "recovered" && result.stopReason !== "cancelled") {
			throw new Error(`remote agent stopped unexpectedly (stopReason: ${result.stopReason})`)
		}

		if (!record.isBackground && !record.gitWorkflow && !this.remoteSignal(record).aborted) {
			const credentials = resolveGatewayCredentials(loadConfig())
			if (credentials.token)
				await deleteRemoteSession(result.remoteSession, credentials, {
					endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
				}).catch((err) => {
					console.warn(`[agent-manager] failed to retire remote session: ${err}`)
				})
		}

		return {
			responseText: result.responseText,
			session: remoteSession as unknown as AgentSession,
			aborted: result.stopReason === "cancelled",
			abortReason: undefined,
			steered: false,
			turnsUsed: remoteSession.turnCount,
			maxTurns: undefined,
		}
	}

	/**
	 * Steer continuation of a kept-alive PR session: attaches via
	 *  session/load on the persisted ACP id through continueRemoteAgent —
	 *  never a fresh clone, never session/new. The branch work and the
	 *  agent's own context live only in that session. No baseline capture and
	 *  no session deletion here (the baseline from the initial dispatch
	 *  anchors the review diff; deletion waits for terminal actions).
	 */
	private async _runRemoteContinuation(
		record: AgentRecord,
		prompt: string,
		options: SpawnOptions,
		_ctx: ExtensionContext,
	): Promise<RemoteRunResult> {
		const credentials = resolveGatewayCredentials(loadConfig())
		if (!credentials.token) throw new Error("No credentials configured. Run `kimchi` and sign in (API key or SSO).")
		const continuation = options.continuation
		if (!continuation) throw new Error("_runRemoteContinuation requires options.continuation")

		const remoteSession = this._prepareRemoteAdapter(record, prompt, options)
		const result = await continueRemoteAgent({
			credentials,
			endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			signal: this.remoteSignal(record),
			remoteSession: continuation.remoteSession,
			acpSessionId: continuation.acpSessionId,
			prompt,
			outputFile: record.outputFile,
			onReady: async (acpClient, meta) => {
				remoteSession.bindClient(acpClient, meta)
				record.acpSessionId = continuation.acpSessionId
				this.publishSessionCreated(record, remoteSession as unknown as AgentSession)
				record.remoteSession ??= meta
				options.onRemoteReady?.({ meta, acpSessionId: continuation.acpSessionId })
			},
			onReconnecting: (reconnecting) => {
				remoteSession.setReconnecting(reconnecting)
				if (isActiveStatus(record.status)) {
					record.status = reconnecting ? "reconnecting" : "running"
				}
			},
			callbacks: this._remoteCallbacks(record, remoteSession, options),
		})
		return this._remoteCompletedResult(record, remoteSession, result)
	}

	private async _runRemote(
		record: AgentRecord,
		prompt: string,
		options: SpawnOptions,
		ctx: ExtensionContext,
	): Promise<RemoteRunResult> {
		// Steer continuation of a kept-alive PR session hands off here — the
		// remote dispatch is the single entry point for fresh runs and steers.
		if (options.continuation) return this._runRemoteContinuation(record, prompt, options, ctx)

		// Capture the ctx facts used after the awaits below (this prefix runs
		// synchronously at spawn, while the runtime is fresh): a session
		// replace/fork/reload mid-run invalidates the per-call ctx (every
		// property read throws — see ../../stale-ctx.ts) and must not kill a
		// live remote run. Same entry-capture convention as spawnCtx and the
		// Agent tool's execute. Residual: a QUEUED background remote agent runs
		// this prefix at drain time, when the ctx may already be stale — that
		// run then errors and the record surfaces it.
		const remoteCwd = ctx.cwd
		const remoteSessionId = ctx.sessionManager.getSessionId()
		const remoteUi = ctx.ui
		const remoteMode = ctx.mode

		const credentials = resolveGatewayCredentials(loadConfig())
		if (!credentials.token) throw new Error("No credentials configured. Run `kimchi` and sign in (API key or SSO).")

		const workspaces = await listWorkspaces(credentials, {
			endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			signal: this.remoteSignal(record),
		})
		// Match a workspace whose name matches the current repo dir (same convention
		// as /teleport, which names workspaces by basename(cwd)). If no match is
		// found, mint a new one rather than reusing an unrelated workspace.
		const dirName = basename(remoteCwd) || "kimchi"
		const byName = workspaces.find((w) => w.name.toLowerCase() === dirName.toLowerCase())
		const workspaceId = byName?.id ?? randomUUID()
		// Workspace spec (kimchi_workspace.yaml) rides the upsert PUT only
		// when minting — a name-matched workspace keeps its existing spec
		// (spec fields are create-time-only server-side).
		const workspaceSpec = byName ? undefined : resolveWorkspaceSpec(loadWorkspaceFile(remoteCwd))

		// Resolve git clone plan from the local repo so the sandbox gets a
		// shallow clone of the repo (like /teleport --fast) instead of an empty dir.
		// If cwd isn't a git repo or has no origin, this is a no-op.
		let gitDetails: { repo: string; branch?: string; targetDirectory: string; noHistory?: boolean } | undefined
		let gitCredential: { host: string; token: string } | undefined
		try {
			const clonePlan = await resolveClonePlan(remoteCwd, undefined, { signal: record.abortController?.signal })
			gitDetails = {
				repo: clonePlan.httpsUrl,
				// PR-intent runs override the branch: the worker forks the clone's
				// default branch into the PR branch (created when missing).
				branch: record.gitWorkflow?.branch ?? clonePlan.branch,
				targetDirectory: repoBasename(clonePlan.url),
				noHistory: true,
			}
			// Resolve git credential separately — a failure here (bad URL, prompt
			// rejection) must not wipe the clone plan. The clone proceeds without
			// creds; private repos fail, public repos still work.
			try {
				gitCredential = await resolveGitCredential(remoteMode, remoteUi, clonePlan)
			} catch (err) {
				gitCredential = undefined
				console.warn(`[agent-manager] git credential resolution failed: ${err instanceof Error ? err.message : err}`)
			}
		} catch {
			// Not a git repo or no origin — proceed without git details.
			gitDetails = undefined
			gitCredential = undefined
		}

		this.remoteSignal(record).throwIfAborted()
		const remoteSession = this._prepareRemoteAdapter(record, prompt, options)

		let baselineCaptureAttempted = false
		const result = await runRemoteAgent(workspaceId, prompt, {
			credentials,
			endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			signal: this.remoteSignal(record),
			// Keep the result recoverable until the originating session handles
			// its completion menu. Plain runs are retired after that menu;
			// PR-intent runs are retired by their terminal actions.
			keepAlive: true,
			gitDetails,
			gitCredential,
			localPath: remoteCwd,
			workspaceName: dirName,
			outputFile: record.outputFile,
			tags: { [SESSION_TAG_PARENT_SESSION_ID]: remoteSessionId },
			...(workspaceSpec ? { spec: workspaceSpec } : {}),
			onReady: async (acpClient, meta) => {
				remoteSession.bindClient(acpClient, meta)
				// Capture the ACP session id for resume-after-restart persistence
				// (session/load attaches by id, never by name).
				const acpSessionId = acpClient.sessionId ?? undefined
				if (acpSessionId) {
					record.acpSessionId = acpSessionId
					record.remoteSession ??= meta
				}
				this.publishSessionCreated(record, remoteSession as unknown as AgentSession)
				// Baseline capture (PR-first runs): HEAD at provisioning + the
				// user's pre-existing dirty files. The runner awaits this before
				// prompt() so the persisted running-state entry carries it. The
				// attempted flag guards re-runs on reattach: a FAILED first capture
				// must degrade to the plain completion menu, not re-capture a
				// post-commit HEAD as baseSha (silently poisoning the diff range).
				if (record.gitWorkflow && !record.gitWorkflow.baseSha && !baselineCaptureAttempted) {
					baselineCaptureAttempted = true
					// Bounded per ssh round trip (two commands: rev-parse + status);
					// the run otherwise looks idle for up to ~90s on a cold sandbox —
					// name what it's doing instead of staring at "analyzing".
					remoteUi.notify?.(
						"Capturing the pre-run git baseline over SSH (one-time snapshot used for the review diff)…",
						"info",
					)
					// One retry for the ssh layer: the proxy enumerates the control
					// API with its own deadline and transient stalls answer as exit
					// status 255. Everything else fails once, honestly.
					for (let attempt = 0; ; attempt++) {
						try {
							const connection = await resolveSandboxGitConnection(meta, credentials, {
								endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
							})
							const baseline = await captureBaseline(connection, {
								signal: this.remoteSignal(record),
								timeoutMs: 45_000,
							})
							record.gitWorkflow.baseSha = baseline.baseSha
							record.gitWorkflow.dirtyFiles = baseline.dirtyFiles
							break
						} catch (err) {
							const isSshLayer = err instanceof SandboxGitError && err.exitCode === 255
							if (isSshLayer && attempt === 0) continue
							// Was console.warn — invisible. This degrades the PR review at
							// completion (no deterministic range), so tell the user now.
							const message = `Pre-run snapshot failed: ${err instanceof Error ? err.message : err}. This is a one-time HEAD snapshot taken before the agent commits — diff review at completion will recover via merge-base instead.`
							remoteUi.notify?.(message, "warning")
							console.warn(`[agent-manager] baseline capture failed: ${err instanceof Error ? err.message : err}`)
							break
						}
					}
				}
				if (acpSessionId) {
					options.onRemoteReady?.({ meta, acpSessionId })
				}
			},
			onReconnecting: (reconnecting) => {
				remoteSession.setReconnecting(reconnecting)
				// Never resurrect a record the user already stopped or aborted.
				if (isActiveStatus(record.status)) {
					record.status = reconnecting ? "reconnecting" : "running"
				}
			},
			callbacks: this._remoteCallbacks(record, remoteSession, options),
		})

		return this._remoteCompletedResult(record, remoteSession, result)
	}

	private drainQueue() {
		while (this.queue.length > 0 && this.runningBackground < this.maxConcurrent) {
			// biome-ignore lint/style/noNonNullAssertion: shift() is guaranteed non-undefined inside while(length > 0) loop
			const next = this.queue.shift()!
			const record = this.agents.get(next.id)
			if (record?.status !== "queued") continue
			// Snapshot the slot count so we can detect (and undo) startAgent's
			// background-slot increment when it throws synchronously. Without this,
			// a synchronous throw in startAgent leaks runningBackground forever.
			const beforeRunningBackground = this.runningBackground
			try {
				this.startAgent(next.id, record, next.args)
			} catch (err) {
				if (this.runningBackground > beforeRunningBackground) {
					this.decrementRunningBackground()
				}
				record.status = "error"
				record.error = err instanceof Error ? err.message : String(err)
				record.completedAt = Date.now()
				if (!this.disposed) this.onComplete?.(record)
			}
		}
	}

	async spawnAndWait(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		type: SubagentType,
		prompt: string,
		options: Omit<SpawnOptions, "isBackground">,
	): Promise<AgentRecord> {
		const id = this.spawn(pi, ctx, type, prompt, { ...options, isBackground: false })
		// biome-ignore lint/style/noNonNullAssertion: spawn() just inserted this id into the agents map
		const record = this.agents.get(id)!
		await record.promise
		return record
	}

	detachToBackground(id: string): boolean {
		const record = this.agents.get(id)
		if (record?.status !== "running" || record.isBackground) return false
		if (!record.detachResolver) return false

		record.isBackground = true
		this.runningBackground++
		record.detachFromParent?.()
		record.detachFromParent = undefined
		record.detachResolver?.()
		record.detachResolver = undefined

		return true
	}

	async resume(
		id: string,
		prompt: string | undefined,
		options: {
			signal?: AbortSignal
			maxTurns?: number
			tokenBudget?: number
			inactivityTimeout?: number
			inactivityMode?: InactivityMode
			maxDuration?: number
			purpose?: "continuation" | "finalize_report"
			/** Ends the resumed session once the named tool completes and this returns true. */
			shouldTerminateAfterTool?: (toolName: string) => boolean
		} = {},
	): Promise<AgentRecord | undefined> {
		const record = this.agents.get(id)
		if (!record?.session) return undefined
		// Hoisted: the runAsAgentWorker closure below would drop the narrowing.
		const session = record.session
		const purpose = options.purpose ?? "continuation"
		if (this.getResumeBlockReason(id, purpose)) return record
		const tierBudget = record.taskRef ? FERMENT_WORKER_BUDGETS[record.taskRef.budget_tier ?? "standard"] : undefined
		const attemptLimits =
			purpose === "finalize_report"
				? REPORT_FINALIZATION_LIMITS
				: tierBudget
					? {
							...options,
							maxTurns: Math.min(options.maxTurns ?? tierBudget.maxTurns, tierBudget.maxTurns),
							maxDuration: Math.min(options.maxDuration ?? tierBudget.maxDuration, tierBudget.maxDuration),
							tokenBudget: Math.min(options.tokenBudget ?? tierBudget.tokenBudget, tierBudget.tokenBudget),
						}
					: options
		const remainingTokenBudget = record.taskRef
			? Math.max(0, cumulativeTokenBudget(record.taskRef) - record.lifetimeUsage.output)
			: undefined
		const attemptTokenBudget =
			remainingTokenBudget == null
				? attemptLimits.tokenBudget
				: Math.min(attemptLimits.tokenBudget ?? remainingTokenBudget, remainingTokenBudget)

		record.status = "running"
		record.completedAt = undefined
		record.result = undefined
		record.error = undefined
		record.abortReason = undefined
		record.maxTurns = attemptLimits.maxTurns
		record.lastTurnCount = 0
		record.currentAttemptId++
		record.agentReport = undefined
		const attemptStartedAt = Date.now()
		const attempt: AgentResumeAttempt = {
			attempt_id: record.currentAttemptId,
			purpose,
			startedAt: attemptStartedAt,
			maxTurns: attemptLimits.maxTurns,
			tokenBudget: attemptTokenBudget,
		}
		record.resumeAttempts ??= []
		record.resumeAttempts.push(attempt)
		const abortController = new AbortController()
		record.abortController = abortController
		const onCallerAbort = () => abortController.abort()
		if (options.signal?.aborted) abortController.abort()
		else options.signal?.addEventListener("abort", onCallerAbort, { once: true })

		const attemptPrompt =
			purpose === "finalize_report" && record.taskRef
				? reportFinalizationPrompt(record.taskRef)
				: withAgentReportProtocol(prompt ?? "", record.taskRef)
		// Resume gets a fresh async store for its watchdog hold. The worker-session
		// binding restores the retained parent ID for telemetry; prompt identity
		// remains in the existing worker permission role.
		if (purpose === "continuation") this.onSessionResumed?.(record, session, prompt ?? "")
		const resumePromise = runAsAgentWorker(() =>
			resumeAgent(session, attemptPrompt, {
				onToolActivity: (activity) => {
					if (activity.status === "completed" || activity.status === "failed") record.toolUses++
				},
				onTurnEnd: (turnCount) => {
					record.lastTurnCount = turnCount
				},
				onAssistantUsage: (usage) => {
					addUsage(record.lifetimeUsage, usage)
				},
				onCompaction: (info) => {
					record.compactionCount++
					this.onCompact?.(record, info)
				},
				signal: abortController.signal,
				maxTurns: attemptLimits.maxTurns,
				tokenBudget: attemptTokenBudget,
				minTokenBudget: purpose === "finalize_report" ? MIN_FINALIZE_TOKEN_BUDGET : undefined,
				inactivityTimeout: options.inactivityTimeout,
				inactivityMode: options.inactivityMode,
				maxDuration: attemptLimits.maxDuration,
				hardTurnLimit: record.taskRef?.kind === "ferment_step",
				shouldTerminateAfterTool: (toolName) =>
					(toolName === "submit_agent_report" && record.agentReport?.attempt_id === record.currentAttemptId) ||
					options.shouldTerminateAfterTool?.(toolName) === true,
				onRuntimeCleanupRegistered: (cleanup) => {
					this.runtimeCleanups.set(record, cleanup)
				},
			}),
		)
		this.activeResumePromises.set(record, resumePromise)

		try {
			const result = await resumePromise
			if ((record.status as AgentRecord["status"]) !== "stopped") {
				record.status = result.aborted ? "aborted" : result.steered ? "steered" : "completed"
			}
			record.abortReason = result.abortReason
			record.result = result.responseText
			record.lastTurnCount = result.turnsUsed
			record.maxTurns = result.maxTurns ?? attemptLimits.maxTurns
			record.completedAt = Date.now()
		} catch (err) {
			if ((record.status as AgentRecord["status"]) !== "stopped") {
				record.status = "error"
				record.error = err instanceof Error ? err.message : String(err)
			}
			record.completedAt = Date.now()
		} finally {
			options.signal?.removeEventListener("abort", onCallerAbort)
			this.activeResumePromises.delete(record)
			this.cleanupRecordRuntime(record)
		}
		attempt.completedAt = record.completedAt
		attempt.outcome = classifyAgentOutcome(record)
		attempt.reason = record.status === "error" ? "error" : record.abortReason
		record.latestOutcome = buildAgentOutcome(record)

		return record
	}

	getResumeBlockReason(id: string, purpose: "continuation" | "finalize_report"): string | undefined {
		const record = this.agents.get(id)
		if (!record?.session) return `Agent "${id}" has no active session to resume.`
		if (purpose === "finalize_report" && record.taskRef?.kind !== "ferment_step") {
			return `Agent "${id}" is not a Ferment-linked worker and cannot finalize a worker report.`
		}
		if (record.agentReport?.attempt_id === record.currentAttemptId && record.agentReport.status === "completed") {
			return `Agent "${id}" already has an accepted completed report for its current attempt.`
		}
		const attemptsForPurpose = record.resumeAttempts?.filter((attempt) => attempt.purpose === purpose).length ?? 0
		const attemptLimit =
			purpose === "finalize_report" ? DEFAULT_MAX_REPORT_FINALIZERS : DEFAULT_MAX_CONTINUATION_RESUMES
		if (record.taskRef?.kind === "ferment_step" && attemptsForPurpose >= attemptLimit) {
			return `Agent "${id}" has already used the Ferment worker ${purpose} resume limit (${attemptLimit}). Spawn a new linked worker for remaining work.`
		}
		if (record.taskRef && record.lifetimeUsage.output >= cumulativeTokenBudget(record.taskRef)) {
			return `Agent "${id}" exhausted the cumulative ${record.taskRef.budget_tier ?? "standard"} Ferment worker output budget (${cumulativeTokenBudget(record.taskRef)} tokens).`
		}
		if (record.taskRef) {
			const remaining = cumulativeTokenBudget(record.taskRef) - record.lifetimeUsage.output
			const minBudget = purpose === "finalize_report" ? MIN_FINALIZE_TOKEN_BUDGET : MIN_TOKEN_BUDGET
			if (remaining < minBudget) {
				return purpose === "finalize_report"
					? `Agent "${id}" has only ${remaining} output tokens remaining, below the minimum report-finalization budget (${minBudget} tokens). The session retains its work but cannot produce a structured report. Inspect the raw output and either spawn a replacement worker or stop and report the step as incomplete.`
					: `Agent "${id}" has only ${remaining} output tokens remaining, below the minimum enforceable resume budget (${minBudget} tokens). Spawn a new linked worker for remaining work.`
			}
		}
		return undefined
	}

	/** Record a Ferment worker's submitted report on ITS record object.
	 *  Deliberately record-addressed, not manager-addressed: a record adopted
	 *  by a replacement session's manager is gone from this manager's map,
	 *  yet the worker's submit closure (created at spawn) must still be able
	 *  to deliver. */
	private acceptWorkerReport(record: AgentRecord, report: WorkerReportSubmission): boolean {
		if (record.visibility === "system" || record.taskRef?.kind !== "ferment_step") return false
		record.agentReport = {
			...report,
			attempt_id: record.currentAttemptId,
			submitted_at: Date.now(),
		}
		record.latestOutcome = buildAgentOutcome(record)
		return true
	}

	submitReport(agentId: string, report: WorkerReportSubmission): AgentRecord | undefined {
		const record = this.agents.get(agentId)
		if (!record || !this.acceptWorkerReport(record, report)) return undefined
		return record
	}

	getRecord(id: string): AgentRecord | undefined {
		return this.agents.get(id)
	}

	listAgents(): AgentRecord[] {
		return [...this.agents.values()].sort((a, b) => b.startedAt - a.startedAt)
	}

	/** Register a transient agent record for visual purposes (overlay/widget)
	 *  without starting a full agent loop. The caller is responsible for
	 *  calling completeTransient(id) when done. */
	registerTransient(description: string): string {
		const id = randomUUID().slice(0, 17)
		const record: AgentRecord = {
			id,
			type: "general-purpose" as SubagentType,
			description,
			visibility: "user",
			status: "running",
			toolUses: 0,
			startedAt: Date.now(),
			currentAttemptId: 0,
			maxTurns: 1,
			resumeAttempts: [],
			lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compactionCount: 0,
		}
		this.agents.set(id, record)
		return id
	}

	/** Mark a transient agent record as complete and schedule cleanup. */
	completeTransient(id: string): void {
		const record = this.agents.get(id)
		if (!record) return
		record.status = "completed"
		record.completedAt = Date.now()
		// Schedule removal after a short delay — long enough for the widget to
		// render one final "✓ done" frame, but not so long it lingers in listAgents().
		setTimeout(() => this.agents.delete(id), 2000)
	}

	abort(id: string): boolean {
		const record = this.agents.get(id)
		if (!record) return false

		if (record.status === "queued") {
			this.queue = this.queue.filter((q) => q.id !== id)
			record.status = "stopped"
			record.completedAt = Date.now()
			// No run will settle for this record, so report it here. Otherwise its
			// completion notice is lost and a join group waits on it forever.
			// onComplete already publishes the terminal lifecycle event, so
			// onQueuedAbort is only the fallback.
			// The record is already stopped and dequeued, so a failed report must not
			// turn into a failed stop for the caller (Stop all).
			try {
				if (!this.disposed && this.onComplete) this.onComplete(record)
				else this.onQueuedAbort?.(record)
			} catch (err) {
				console.warn(
					`[agent-manager] completion report for stopped agent ${id} failed: ${err instanceof Error ? err.message : err}`,
				)
			}
			return true
		}

		// "reconnecting" is live remote work (a transport reattach in flight) —
		// it must be killable too, or a wedged reconnect can never be stopped
		// (Escape / Ctrl+X both route through here).
		if (record.status !== "running" && record.status !== "reconnecting") return false
		record.abortController?.abort()
		record.status = "stopped"
		record.completedAt = Date.now()
		return true
	}

	private cleanupRecordRuntime(record: AgentRecord): void {
		if (record.outputCleanup) {
			try {
				record.outputCleanup()
			} catch {
				/* ignore */
			}
			record.outputCleanup = undefined
		}
		const runtimeCleanup = this.runtimeCleanups.get(record)
		if (runtimeCleanup) {
			try {
				runtimeCleanup()
			} catch {
				/* ignore */
			}
			this.runtimeCleanups.delete(record)
		}
	}

	private removeRecord(id: string, record: AgentRecord): void {
		if (record.remote) {
			this.remoteDetachControllers.get(record)?.abort(new AcpSessionDetachedError())
			if (record.remoteSession) discardLiveKeptAcpClient(record.remoteSession)
		}
		this.cleanupRecordRuntime(record)
		record.session?.dispose?.()
		record.session = undefined
		this.agents.delete(id)
	}

	private cleanup() {
		const cutoff = Date.now() - 10 * 60_000
		for (const [id, record] of this.agents) {
			if (isActiveStatus(record.status)) continue
			if ((record.completedAt ?? 0) >= cutoff) continue
			this.removeRecord(id, record)
		}
	}

	clearCompleted(): void {
		for (const [id, record] of this.agents) {
			if (isActiveStatus(record.status)) continue
			this.removeRecord(id, record)
		}
	}

	hasRunning(): boolean {
		return [...this.agents.values()].some((r) => isActiveStatus(r.status))
	}

	getRunningCount(): number {
		let count = 0
		for (const r of this.agents.values()) {
			if (isActiveStatus(r.status)) count++
		}
		return count
	}

	/** Decrement the background-run count, clamped at 0. After a
	 *  session-replacement hand-off (extractRunningLocal) the adopting manager
	 *  owns the count — settle chains from the outgoing manager's records may
	 *  still fire here and must not drive it negative. */
	private decrementRunningBackground(): void {
		if (this.runningBackground > 0) this.runningBackground--
	}

	/** Remote-run completion wiring: maps the run result onto the record and
	 *  fires onComplete/drainQueue exactly once for background agents (success
	 *  and failure alike). Shared by the remote spawn path and
	 *  resumeRemoteRecord — the local runAgent path keeps its own inline
	 *  chain, deliberately untouched. */
	private wireRemoteCompletion(
		record: AgentRecord,
		runPromise: Promise<{
			responseText: string
			session?: AgentSession
			aborted?: boolean
			abortReason?: AgentAbortReason
			steered?: boolean
			turnsUsed?: number
			maxTurns?: number
			planPath?: string
		}>,
		options: { detach?: () => void; maxTurns?: number },
	): Promise<string> {
		return runPromise
			.then(({ responseText, session, aborted, abortReason, steered, turnsUsed, maxTurns, planPath }) => {
				if (this.disposed) return responseText
				if (record.status !== "stopped") {
					record.status = aborted ? "aborted" : steered ? "steered" : "completed"
				}
				record.abortReason = abortReason
				const finalText = planPath ? `${responseText}\n\nPlan saved to: ${planPath}` : responseText
				record.result = finalText
				record.session = session
				record.lastTurnCount = turnsUsed
				// Preserve the effective, normalized turn cap returned by the runner.
				record.maxTurns = maxTurns ?? options.maxTurns
				record.completedAt ??= Date.now()
				record.latestOutcome = buildAgentOutcome(record)

				if (record.isBackground) {
					this.decrementRunningBackground()
					if (!this.disposed) this.onComplete?.(record)
					this.drainQueue()
				}
				return finalText
			})
			.catch((err) => {
				if (this.disposed || this.remoteSignal(record).reason instanceof AcpSessionDetachedError) return ""
				if (record.status !== "stopped") {
					record.status = "error"
					record.error = err instanceof Error ? err.message : String(err)
				}
				record.completedAt ??= Date.now()
				record.latestOutcome = buildAgentOutcome(record)

				if (record.isBackground) {
					this.decrementRunningBackground()
					if (!this.disposed) this.onComplete?.(record)
					this.drainQueue()
				}
				return ""
			})
			.finally(() => {
				options.detach?.()
				this.cleanupRecordRuntime(record)
				record.promise = undefined
			})
	}

	/** Resumes a remote run that outlived a kimchi restart (shutdown spares
	 *  remote runs): reconstructs the record from the persisted session state
	 *  and attaches to the still-running or finished remote session via the
	 *  shared recovery engine. Completion flows through wireRemoteCompletion —
	 *  the same wiring as a fresh remote run (the local spawn path keeps its
	 *  own chain, untouched); onComplete fires with the record and the
	 *  extension's handler drives the post-completion UX. The optional
	 *  callbacks receive the live attach events (activity tracking) after the
	 *  adapter updates.
	 *
	 *  Returns "already-watched" (without attaching or registering a record)
	 *  when another kimchi process already holds a live WebSocket on the
	 *  remote session — that process owns the run and will surface its
	 *  completion. */
	async resumeRemoteRecord(
		state: RemoteRunState,
		ctx: ExtensionContext,
		options?: { callbacks?: AcpSessionCallbacks },
	): Promise<"resumed" | "already-watched" | "completed"> {
		if (this.disposed) return "already-watched"
		const abortController = new AbortController()
		const record: AgentRecord = {
			id: state.id,
			type: "Remote-Runner",
			description: state.description,
			visibility: "user",
			status: state.status === "completed" ? "completed" : "running",
			result: state.result,
			toolUses: 0,
			startedAt: state.startedAt,
			abortController,
			currentAttemptId: 0,
			resumeAttempts: [],
			lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compactionCount: 0,
			remote: true,
			remoteSession: state.remoteSession,
			acpSessionId: state.acpSessionId,
			remoteOrigin: state.remoteOrigin,
			fermentId: state.fermentId,
			gitWorkflow: state.gitWorkflow,
			outputFile: state.outputFile,
			spawnCtx: ctx,
			isBackground: true,
			triggersRemoteCompletion: true,
		}
		if (state.status === "completed" && state.completionPending && typeof state.result === "string") {
			this.agents.set(record.id, record)
			queueMicrotask(() => {
				if (!this.disposed) this.onComplete?.(record)
			})
			return "completed"
		}

		const credentials = resolveGatewayCredentials(loadConfig())
		if (!credentials.token) throw new Error("No credentials configured. Run `kimchi` and sign in (API key or SSO).")
		if (
			await isRemoteSessionConnected(state.remoteSession, credentials, { endpoint: process.env.KIMCHI_REMOTE_ENDPOINT })
		) {
			return "already-watched"
		}
		if (this.disposed) return "already-watched"
		this.agents.set(record.id, record)
		this.runningBackground++

		// The session adapter restores steer_subagent / get_subagent_result and
		// the activity stream mid-run — same as a normal background remote run.
		const adapter = new RemoteAgentSession()
		record.session = adapter as unknown as AgentSession

		const promise = attachRemoteAgent({
			credentials,
			endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			signal: this.remoteSignal(record),
			remoteSession: state.remoteSession,
			acpSessionId: state.acpSessionId,
			outputFile: state.outputFile,
			// Keep recovered work available until the completion menu is handled.
			keepAlive: true,
			onReconnecting: (reconnecting) => {
				// Mirror the attach state onto the record (same as the in-run
				// reconnecting flow).
				if (isActiveStatus(record.status)) {
					record.status = reconnecting ? "reconnecting" : "running"
				}
			},
			onReady: (acpClient, meta) => {
				adapter.bindClient(acpClient, meta)
			},
			callbacks: {
				onTextDelta: (delta, fullText) => {
					adapter.appendAssistantText(fullText)
					options?.callbacks?.onTextDelta?.(delta, fullText)
				},
				onToolActivity: (activity) => {
					if (activity.status === "in_progress") {
						adapter.recordToolCallStart(activity.toolName, activity.toolCallId, activity.rawInput)
					} else {
						adapter.recordToolCallEndFromActivity(activity)
						record.toolUses++
					}
					options?.callbacks?.onToolActivity?.(activity)
				},
				onTurnEnd: (turnCount) => {
					record.lastTurnCount = turnCount
					adapter.incrementTurnCount()
					options?.callbacks?.onTurnEnd?.(turnCount)
				},
				onAssistantUsage: (usage) => {
					adapter.addUsage(usage)
					addUsage(record.lifetimeUsage, usage)
					options?.callbacks?.onAssistantUsage?.(usage)
				},
				onContextUsage: (used, size) => adapter.setContextUsage(used, size),
			},
		}).then((result) => {
			record.recoveryNote = result.recoveryNote
			record.remoteSession = result.remoteSession
			// Same contract as _runRemote's stopReason whitelist: a failed
			// recovery means the run's outcome is unknown — the record must not
			// read as completed (the post-completion dropdown would offer
			// Review/Sync on a result nobody has).
			if (result.stopReason === "recovery_failed") {
				throw new Error(
					"the remote run finished while kimchi was closed and its result could not be recovered — outcome unknown",
				)
			}
			return {
				responseText: result.responseText,
				session: adapter as unknown as AgentSession,
				turnsUsed: adapter.turnCount,
			}
		})
		record.promise = this.wireRemoteCompletion(record, promise, {})
		return "resumed"
	}

	/** Extract running local agents for a session-replacement hand-off
	 *  (fork/new — see subagent-handoff.ts).
	 *
	 *  Removes the records and their queue entries from this manager without
	 *  aborting or disposing them — the adopting manager takes ownership, so a
	 *  later dispose() here cannot kill their sessions. Remote runs are left
	 *  behind (they survive session replacement via remote_run:state
	 *  persistence and reattach in the new session), as are terminal records
	 *  and transient visual entries. The background-run count moves to the
	 *  adopter; this manager clamps at 0 from here on. */
	extractRunningLocal(): { records: AgentRecord[]; queued: QueuedAgentHandoff[]; midResumeIds: Set<string> } {
		const records: AgentRecord[] = []
		const adoptedIds = new Set<string>()
		const queuedIds = new Set(this.queue.map((entry) => entry.id))
		for (const [id, record] of this.agents) {
			if (record.remote) continue
			if (!isActiveStatus(record.status)) continue
			// Eligible: still queued, running (live run promise), detached to
			// background, or mid-resume. Transient visual records
			// (registerTransient: no promise, no background flag, not queued)
			// die with their owner.
			const eligible =
				queuedIds.has(id) ||
				record.promise !== undefined ||
				record.isBackground === true ||
				this.activeResumePromises.has(record)
			if (!eligible) continue
			records.push(record)
			adoptedIds.add(id)
		}
		const queued: QueuedAgentHandoff[] = []
		for (const entry of this.queue) {
			if (!adoptedIds.has(entry.id)) continue
			queued.push({ id: entry.id, type: entry.args.type, prompt: entry.args.prompt, options: entry.args.options })
		}
		// Records with an in-flight resume: resume() never fires onComplete and
		// the resume's continuation still lands its result on the shared record
		// object — the adopter must merely not start notifying for them (see
		// adoptRecords' settle-gap branch).
		const midResumeIds = new Set<string>()
		for (const record of records) {
			if (this.activeResumePromises.has(record)) midResumeIds.add(record.id)
		}
		for (const id of adoptedIds) this.agents.delete(id)
		this.queue = this.queue.filter((entry) => !adoptedIds.has(entry.id))
		// The adopting manager owns the count from here on.
		this.runningBackground = 0
		return { records, queued, midResumeIds }
	}

	/** Adopt records and queue entries handed off by a replaced session
	 *  runtime. Records keep their ids — the orchestrator LLM already holds
	 *  them. Queued entries are re-spawned against the new pi/ctx with their
	 *  original ids.
	 *
	 *  Settle wiring is attached to EVERY live run, regardless of
	 *  background-ness: a foreground record can later be detached to
	 *  background (Ctrl+B), and settleAdopted re-checks isBackground at settle
	 *  time — so the slot count stays balanced whether or not a detach
	 *  happened. Foreground runs still never raise a completion notification
	 *  (settleAdopted early-returns for them); the result remains reachable
	 *  via get_subagent_result by id. Mid-resume records (id in
	 *  midResumeIds) keep the pre-existing semantics of resume(): no
	 *  onComplete, the resume continuation still lands its result on the
	 *  shared record object.
	 *
	 *  A background record that settled in the staging gap (between
	 *  extractRunningLocal and this call) gets its completion fired here — the
	 *  outgoing chain suppressed it (disposed) and its original run promise is
	 *  gone (the chain's finally cleared record.promise), so there is nothing
	 *  left to re-wrap. Records that were mid-resume at extract time are
	 *  excluded from this branch: they never notified before replacement
	 *  either. */
	adoptRecords(
		records: AgentRecord[],
		queued: QueuedAgentHandoff[],
		midResumeIds: Set<string>,
		pi: ExtensionAPI,
		ctx: ExtensionContext,
	): void {
		if (this.disposed) return
		for (const record of records) {
			if (this.agents.has(record.id)) continue
			this.agents.set(record.id, record)
			if (record.promise !== undefined && isActiveStatus(record.status)) {
				if (record.isBackground) this.runningBackground++
				const skipNotify = midResumeIds.has(record.id)
				const original = record.promise
				record.promise = original.then(
					(text: string) => {
						this.settleAdopted(record, { skipNotify })
						return text
					},
					() => {
						this.settleAdopted(record, { skipNotify })
						return ""
					},
				)
			} else if (
				(record.isBackground || record.foregroundCompletionPending) &&
				!isActiveStatus(record.status) &&
				!midResumeIds.has(record.id)
			) {
				// Settled in the staging gap: consume the completion marker retained
				// by the disposed outgoing manager. Never consume a foreground slot.
				record.foregroundCompletionPending = false
				if (!this.disposed) this.onComplete?.(record)
				if (record.isBackground) this.drainQueue()
			}
		}
		for (const entry of queued) {
			if (!this.agents.has(entry.id)) continue
			this.queue.push({
				id: entry.id,
				args: {
					pi,
					ctx: pinWorkContext(ctx, entry.options.remote),
					type: entry.type,
					prompt: entry.prompt,
					options: entry.options,
				},
			})
		}
		this.drainQueue()
	}

	/** Settle a re-wired adopted run: the local-settle mirror from startAgent,
	 *  running on the adopting manager instead of the (disposed) original. */
	/** Settle bookkeeping for an adopted record. skipNotify covers records
	 *  that were mid-resume at extract time (see midResumeIds): their loop can
	 *  still reach this path via the wrap branch when resume() raced an
	 *  abort (status flipped back to running while the original run's
	 *  promise was still set), and resumptions must never notify — but the
	 *  slot accounting is still owed. */
	private settleAdopted(record: AgentRecord, options?: { skipNotify?: boolean }): void {
		if (!record.isBackground && !record.foregroundCompletionPending) return
		if (record.isBackground) this.decrementRunningBackground()
		record.foregroundCompletionPending = false
		if (!options?.skipNotify && !this.disposed) this.onComplete?.(record)
		if (record.isBackground) this.drainQueue()
	}

	/** Stops all agents. Remote runs are spared when `skipRemote` is set —
	 *  process shutdown lets them finish on the worker (resumable via
	 *  kimchi --session); an explicit kill (abort()) still stops them. */
	abortAll(options?: { skipRemote?: boolean }): number {
		let count = 0
		for (const queued of this.queue) {
			const record = this.agents.get(queued.id)
			if (record) {
				record.status = "stopped"
				record.completedAt = Date.now()
				this.onQueuedAbort?.(record)
				count++
			}
		}
		this.queue = []
		for (const record of this.agents.values()) {
			// A spared remote run keeps running on the worker — its promise dies
			// with the process, and the persisted state lets a resumed session
			// reattach (remote-run-persistence.ts).
			if (options?.skipRemote && record.remote) continue
			if (isActiveStatus(record.status)) {
				record.abortController?.abort()
				record.status = "stopped"
				record.completedAt = Date.now()
				count++
			}
		}
		return count
	}

	/** Background agents abortAll({ skipRemote: true }) would actually stop —
	 *  for the shutdown-abort notice. Mirrors abortAll's kill list exactly:
	 *  queued entries (always background; record.isBackground is only set at
	 *  startAgent) plus active LOCAL background runs. Spared remote runs and
	 *  foreground/transient records are excluded. */
	countAbortableBackground(): number {
		let count = 0
		for (const queued of this.queue) {
			if (this.agents.has(queued.id)) count++
		}
		for (const record of this.agents.values()) {
			if (record.status === "queued") continue // already counted via this.queue
			if (record.isBackground === true && !record.remote && isActiveStatus(record.status)) count++
		}
		return count
	}

	/** Resolves when the record's current run or resume has settled. abort() marks a
	 *  record stopped at once, but its runner may still be ending. The promises are
	 *  read now, because the run's finally clears record.promise. Never rejects. */
	whenSettled(id: string): Promise<void> {
		const record = this.agents.get(id)
		if (!record) return Promise.resolve()
		const pending = [record.promise, this.activeResumePromises.get(record)].filter(Boolean)
		return Promise.allSettled(pending).then(() => {})
	}

	async waitForAll(options?: { skipRemote?: boolean }): Promise<void> {
		while (true) {
			this.drainQueue()
			const pending = [...this.agents.values()].flatMap((r) => {
				// Remote runs spared by shutdown never settle — their promises die
				// with the process while the runs continue on the worker.
				if (options?.skipRemote && r.remote && isActiveStatus(r.status)) return []
				return [r.promise, this.activeResumePromises.get(r)].filter(Boolean)
			})
			if (pending.length === 0) break
			await Promise.allSettled(pending)
		}
	}

	dispose() {
		this.disposed = true
		this.detachRemoteRuns()
		clearInterval(this.cleanupInterval)
		this.queue = []
		for (const record of this.agents.values()) {
			this.cleanupRecordRuntime(record)
			record.session?.dispose()
		}
		this.agents.clear()
	}
}

export function classifyAgentOutcome(record: Pick<AgentRecord, "status" | "abortReason">): AgentOutcome["outcome"] {
	if (record.status === "completed" || record.status === "steered") return "completed"
	if (record.status === "stopped") return "stopped"
	if (record.status === "aborted" && (record.abortReason === "max_turns" || record.abortReason === "token_budget")) {
		return "budget_exhausted"
	}
	return "failed"
}

/**
 * Resolve a git credential for the sandbox clone. Checks for a cached token
 * first (config.json), then prompts the user via the same PAT dialog
 * teleport uses. Returns undefined when no token is available (e.g. user
 * skipped or non-interactive mode) — the clone proceeds without creds and
 * will succeed for public repos only.
 */
async function resolveGitCredential(
	mode: ExtensionContext["mode"],
	ui: ExtensionContext["ui"],
	clonePlan: ClonePlan,
): Promise<{ host: string; token: string } | undefined> {
	const host = new URL(clonePlan.httpsUrl).hostname
	const prompt: () => Promise<GitTokenPromptResult> =
		mode === "tui"
			? () =>
					ui.custom(
						(tui, theme, _kb, done) => new GitTokenPromptComponent(theme, host, done, () => tui.requestRender()),
					)
			: async () => ({ outcome: "skipped" as const })
	const token = await resolveGitToken(host, prompt, (err) =>
		console.warn(`[agent-manager] could not save git token: ${err instanceof Error ? err.message : err}`),
	)
	return token ? { host, token } : undefined
}

function buildRemainingWorkGuidance(
	outcome: AgentOutcome["outcome"],
	reason: AgentOutcome["reason"],
): string | undefined {
	if (outcome === "budget_exhausted") {
		return `Inspect the worker report before deciding what to do. Do not assume that steps_completed is correct or that remaining_steps is necessary. Compare both with the assigned step, success criteria, files touched, and verification evidence. Then choose:
- Call resume_subagent with a fresh, bounded budget if it only needs to continue valid work using the same approach.
- Call resume_subagent once with explicit new instructions if its approach was wrong but its context is still useful.
- Spawn a new linked Agent if the necessary remaining work is a separate, narrower task.
- Stop and report if the work is unnecessary, out of scope, or going in the wrong direction.
If the report is missing, call resume_subagent with purpose finalize_report before deciding.`
	}
	if (outcome === "failed" && (reason === "max_duration" || reason === "inactivity")) {
		return "Inspect the worker report before acting; this may indicate a hang, blocked command, or stalled investigation. Resume only with a steering prompt that avoids the stalled operation and continues the same thread. Otherwise spawn a narrower linked replacement Agent, or stop/report the blocker."
	}
	if (outcome === "failed") {
		return "Inspect the failure and worker report before acting. Spawn a corrected replacement Agent when remaining_steps have a clear task boundary, or stop/report if the failure is not recoverable through bounded delegation."
	}
	return undefined
}

export function buildAgentOutcome(record: AgentRecord): AgentOutcome {
	const outcome = classifyAgentOutcome(record)
	const reason = record.status === "error" ? "error" : record.abortReason
	const durationMs = (record.completedAt ?? Date.now()) - record.startedAt
	const text = record.result?.trim() || record.error?.trim()
	const resumable =
		record.session != null &&
		outcome !== "completed" &&
		outcome !== "stopped" &&
		(record.taskRef?.kind !== "ferment_step" ||
			(record.resumeAttempts?.filter((attempt) => attempt.purpose === "continuation").length ?? 0) <
				DEFAULT_MAX_CONTINUATION_RESUMES)
	const recoveryGuidance = buildRemainingWorkGuidance(outcome, reason)
	return {
		agent_id: record.id,
		status: record.status,
		outcome,
		reason,
		resumable,
		turns_used: record.lastTurnCount,
		max_turns: record.maxTurns,
		token_usage: { ...record.lifetimeUsage },
		duration_ms: durationMs,
		report: record.agentReport?.attempt_id === record.currentAttemptId ? record.agentReport : undefined,
		summary: record.agentReport?.attempt_id === record.currentAttemptId ? undefined : text,
		recovery_guidance: recoveryGuidance,
		task_ref: record.taskRef,
		resume_attempts: record.resumeAttempts?.length ?? 0,
	}
}
