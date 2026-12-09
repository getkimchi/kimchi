/**
 * kimchi sub-agents.
 *
 * Tools:
 *   Agent             - LLM-callable: spawn a sub-agent
 *   resume_subagent   - LLM-callable: continue an existing sub-agent session
 *   get_subagent_result  - LLM-callable: check background agent status/result
 *   steer_subagent       - LLM-callable: send a steering message to a running agent
 *
 * Commands:
 *   /agents                 - Interactive agent management menu
 */

import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import type { Api, Model } from "@earendil-works/pi-ai"
import {
	type AgentSession,
	defineTool,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionUIContext,
	getAgentDir,
	type InlineExtension,
} from "@earendil-works/pi-coding-agent"
import { isKeyRelease, Key, matchesKey, Text } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { resolveGatewayCredentials } from "../../auth/gateway-credentials.js"
import type { SessionResourceFlags } from "../../cli-args.js"
import { loadConfig } from "../../config.js"
import { isToolExpanded, registerToolCall } from "../../expand-state.js"
import { isProjectScopeAllowed } from "../../project-scope-trust.js"
import { type BackgroundAgentItem, registerBackgroundWorkProvider } from "../../shared/background-work.js"
import { raceWithTimeout } from "../../shared/race-with-timeout.js"
import { notifyUser } from "../../utils/notify-user.js"
import { USER_INPUT_POLL_MS, watchQueuedUserInput } from "../../utils/queued-input-watch.js"
import { createDeferredReveal } from "../deferred-reveal.js"
import { getRawErrorMessage } from "../error-preservation.js"
import { filterThinkingForDisplay } from "../hide-thinking.js"
import { sessionHasImages } from "../model-guard.js"
import { KIMCHI_DEV_PROVIDER, MODEL_CAPABILITIES } from "../orchestration/model-registry/index.js"
import { backgroundNotificationsReachUser, isTuiSession } from "../prompt-construction/session-user-loop.js"
import { createToolVisibility } from "../prompt-construction/tool-visibility.js"
import type { RemoteGitWorkflow } from "../remote-run/git-workflow.js"
import { handleRemoteCompletion, handleRemoteFailure } from "../remote-run/post-completion.js"
import { isRawInputCaptureActive } from "../shared-input.js"
import { isStaleCtxError } from "../stale-ctx.js"
import {
	type RemoteExecutionStats,
	trackRemoteExecution,
	trackSubagentSpawned,
	trySessionId,
} from "../telemetry/index.js"
import { canWakeForegroundCompletionAfterTurn, registerForegroundJoinGate } from "./foreground-continuation.js"
import { AgentManager, buildAgentOutcome } from "./manager/agent-manager.js"
import {
	getAgentConversation,
	getDefaultMaxTurns,
	getGraceTurns,
	normalizeMaxTurns,
	setDefaultMaxTurns,
	setGraceTurns,
	steerAgent,
} from "./manager/agent-runner.js"
import {
	type BudgetRetryBlock,
	type BudgetRetryCandidate,
	createBudgetRetryBlockFromCompletion,
	shouldBlockBudgetRetry,
} from "./manager/budget-retry-guard.js"
import { PARENT_SESSION_ID_ENV_KEY } from "./manager/constants.js"
import { GroupJoinManager } from "./manager/group-join.js"
import { createOutputFilePath, streamToOutputFile, writeInitialEntry } from "./manager/output-file.js"
import { deleteRemoteSession, type RemoteSessionMeta } from "./manager/remote-agent-runner.js"
import { streamRemoteToOutputFile } from "./manager/remote-output-file.js"
import { prepareAgentSessionFile } from "./manager/session-file.js"
import { abortAllStagedHandoffs, abortStagedHandoff, stageHandoff, takeHandoffFor } from "./manager/subagent-handoff.js"
import { addUsage, getLifetimeTotal, getSessionContextPercent, type LifetimeUsage } from "./manager/usage.js"
import { NudgeScheduler } from "./nudge-scheduler.js"
import {
	BUILTIN_TOOL_NAMES,
	getAgentConfig,
	getAllTypes,
	getAvailableTypes,
	getDefaultAgentNames,
	getUserAgentNames,
	registerAgents,
	resolveType,
} from "./personas/agent-types.js"
import {
	displayPath,
	formatSkippedAgentFiles,
	loadCustomAgents,
	type SkippedAgentFile,
} from "./personas/custom-agents.js"
import {
	AGENT_FERMENT_VERIFIER,
	AGENT_GENERAL_PURPOSE,
	type AgentAbortReason,
	type AgentConfig,
	type AgentOutcome,
	type AgentRecord,
	type AgentTaskRef,
	type AgentVisibility,
	isActiveStatus,
	type JoinMode,
	type NotificationDetails,
	type SubagentType,
	type ThinkingLevel,
} from "./personas/types.js"
import { findResumableRemoteRuns, persistRemoteRunState, type RemoteRunState } from "./remote-run-persistence.js"
import { resolveAgentInvocationConfig, resolveJoinMode } from "./resolution/invocation-config.js"
import { type ModelRegistry, resolveModel } from "./resolution/model-resolver.js"
import { registerResumeSubagentTool } from "./resume-tool.js"
import { applyAndEmitLoaded, type SubagentsSettings, saveAndEmitChanged } from "./settings.js"
import {
	type AgentActivity,
	type AgentDetails,
	AgentWidget,
	describeActivity,
	formatDuration,
	formatMs,
	formatTokens,
	formatTurns,
	getDisplayName,
	SPINNER,
	type Theme,
	type UICtx,
} from "./ui/agent-widget.js"
import {
	createSkippedAgentFilesRenderer,
	SKIPPED_AGENT_FILES_ENTRY,
	type SkippedAgentFilesEntryData,
} from "./ui/skipped-agent-files-entry.js"

/** Tools hidden until the session spawns its first subagent (see deferral block below). */
export const AGENT_CONTINUATION_TOOL_NAMES = ["resume_subagent", "steer_subagent", "get_subagent_result"] as const

// ---- Shared helpers ----

// Give aborted sub-agents a bounded chance to reach runner finally blocks.
// If they do not settle, manager.dispose() still runs hard-fallback cleanup.
const SUBAGENT_SHUTDOWN_WAIT_MS = 5_000

// Hard cap for get_subagent_result(wait: true). A backgrounded agent should
// never block the caller's run indefinitely — results arrive via the
// completion notification; the wait is only a bounded join for real
// dependencies (e.g. ferment worker handoff).
const GET_SUBAGENT_RESULT_WAIT_CAP_MS = 60_000

type AgentWaitOutcome = "completed" | "timed_out" | "aborted" | "user_input"

interface AgentWaitOptions {
	signal?: AbortSignal
	/** Zero means no timeout (used by foreground Agent calls). */
	timeoutMs?: number
	hasPendingUserInput?: () => boolean
}

/**
 * Interruptible wait on an agent's run promise.
 * Resolves "completed" when the agent settles (success or failure), or early
 * on cap timeout / abort signal / queued user input. Never rejects.
 */
function waitForAgentCompletion(
	agentPromise: Promise<unknown>,
	options: AgentWaitOptions = {},
): Promise<AgentWaitOutcome> {
	const { signal, timeoutMs = GET_SUBAGENT_RESULT_WAIT_CAP_MS, hasPendingUserInput } = options
	return new Promise((resolve) => {
		let done = false
		let timer: ReturnType<typeof setTimeout> | undefined
		let stopInputWatch: (() => void) | undefined
		const onAbort = () => finish("aborted")
		function finish(outcome: AgentWaitOutcome) {
			if (done) return
			done = true
			if (timer) clearTimeout(timer)
			stopInputWatch?.()
			signal?.removeEventListener("abort", onAbort)
			resolve(outcome)
		}
		if (signal?.aborted) {
			finish("aborted")
			return
		}
		signal?.addEventListener("abort", onAbort, { once: true })
		agentPromise.then(
			() => finish("completed"),
			() => finish("completed"),
		)
		if (hasPendingUserInput) {
			// Queue inspection is advisory: stale sessions and other probe
			// failures mean no observed input, never a rejected wait or an
			// exception escaping this polling interval.
			stopInputWatch = watchQueuedUserInput(hasPendingUserInput, () => finish("user_input"), {
				pollIntervalMs: USER_INPUT_POLL_MS,
				suppressProbeErrors: true,
			})
			if (done) return
		}
		if (timeoutMs > 0) {
			timer = setTimeout(() => finish("timed_out"), timeoutMs)
			timer.unref?.()
		}
	})
}

/**
 * Surface-dependent Agent-tool text. In the TUI a backgrounded agent's
 * completion notification reaches the user after the turn ends, so the tui
 * variants tell the model to background, end the turn, and rely on the
 * notification. Every other surface (rpc/ACP, json, print) never delivers
 * that notification, so the detached variants make foreground the default
 * and require joining any backgrounded agent with get_subagent_result
 * wait: true before the turn ends. TUI strings must stay byte-identical —
 * they are the long-reviewed interactive-session contract.
 */
const BACKGROUND_TEXT = {
	tui: {
		guidelines: `Guidelines:
- Only spawn an agent when the user explicitly asks for it, or when their request or an active skill/workflow calls for it. Otherwise do the work yourself.
- Choose the mode by dependency: agents run in the background by default, so set run_in_background: false only when the agent blocks your very next action (immediate dependency). If the result is needed for a LATER step, keep it backgrounded and join it with get_subagent_result wait: true when you need it — do not wait right after spawning; do independent work or end your turn first. For fire-and-forget or parallel work, background it and rely on the completion notification; the notification contains the results.
- One call per task, detailed prompt.
- Follow-ups: resume_subagent (continue), get_subagent_result (status check or bounded join), steer_subagent (redirect).`,
		runInBackgroundParameter:
			"Default: true in interactive sessions (false in headless and ACP runs). Run the agent in the background and return its ID immediately; you will be notified on completion. Set to false only when the next step in your workflow cannot proceed without the agent's result.",
		waitParameter:
			"If true, block until the agent completes (capped at 60s). Do NOT use right after backgrounding an agent — you will be notified when it completes, and blocking queues user input. Only for true dependencies. Default: false.",
		spawnTrailer: `You will be notified when this agent completes — the completion notification will contain the results.
Do NOT call get_subagent_result with wait: true just to wait for it — that blocks your run and queues user input. Continue with other independent work, or stop your turn and return control to the user.
Use steer_subagent to send it messages. Do not duplicate this agent's work.`,
		queuedBody: (maxConcurrent: number) =>
			`Agent is queued behind the background-agent concurrency cap (max ${maxConcurrent} concurrent) and has not started. Do not wait on it — you will be notified when it completes. If its output is a hard dependency, check back with wait: true once it reports running.`,
		timedOutBody: (capSeconds: number) =>
			`Waited ${capSeconds}s (cap) and the agent is still running. The result was NOT consumed — you will be notified when it completes. If this agent's output is a hard dependency (e.g. joining a ferment worker), call get_subagent_result with wait: true again to re-join; otherwise end your turn and continue when the notification arrives.`,
		abortedBody:
			"Wait cancelled before the agent completed. The result was NOT consumed — you will be notified when it completes. Re-call with wait: true to re-join, or continue other work and wait for the notification.",
		userInputBody:
			"Wait released for queued user input. The agent is still running and its result was NOT consumed. Answer the queued message first; re-join with wait: true if its result is still needed.",
		runningBody:
			"Agent is still running. Do not poll or wait for it — end your turn; you will be notified when it completes and the notification will contain the results.",
	},
	detached: {
		guidelines: `Guidelines:
- Only spawn an agent when the user explicitly asks for it, or when their request or an active skill/workflow calls for it. Otherwise do the work yourself.
- Choose the mode by dependency: in this session agents run in the foreground by default and the Agent call returns the result. Several Agent calls in one response run in parallel, so spawn independent agents together. Completion notifications are NOT delivered after your turn ends here: if you set run_in_background: true to keep working while an agent runs, you MUST join it with get_subagent_result wait: true before ending your turn.
- One call per task, detailed prompt.
- Follow-ups: resume_subagent (continue), get_subagent_result (status check or bounded join), steer_subagent (redirect).`,
		runInBackgroundParameter:
			"Default: false in this session (the Agent call runs the agent to completion and returns its result). If true, the agent runs in the background and returns its ID immediately; you will NOT be notified after your turn ends, so you MUST join it with get_subagent_result wait: true before ending your turn. Set to true only to keep working on independent tasks while the agent runs.",
		waitParameter:
			"If true, block until the agent completes (capped at 60s per call — call again while it is still running). Required before ending your turn for every backgrounded agent in this session. Default: false.",
		spawnTrailer: `You will NOT be notified after your turn ends in this session. Continue with independent work, then join it with get_subagent_result wait: true before ending your turn.
Use steer_subagent to send it messages. Do not duplicate this agent's work.`,
		queuedBody: (maxConcurrent: number) =>
			`Agent is queued behind the background-agent concurrency cap (max ${maxConcurrent} concurrent) and has not started. Join it with get_subagent_result wait: true before ending your turn — notifications are not delivered after the turn ends in this session.`,
		timedOutBody: (capSeconds: number) =>
			`Waited ${capSeconds}s (cap) and the agent is still running. The result was NOT consumed. Call get_subagent_result with wait: true again to keep waiting; do not finish your turn while it runs — notifications are not delivered after the turn ends in this session.`,
		abortedBody:
			"Wait cancelled before the agent completed. The result was NOT consumed. Re-call with wait: true to re-join before ending your turn.",
		userInputBody:
			"Wait released for queued user input. The agent is still running and its result was NOT consumed. Answer the queued message first, then re-join with wait: true before ending your turn.",
		runningBody:
			"Agent is still running. Join it with get_subagent_result wait: true before ending your turn — notifications are not delivered after the turn ends in this session.",
	},
} as const

function backgroundText(reachUser: boolean) {
	return reachUser ? BACKGROUND_TEXT.tui : BACKGROUND_TEXT.detached
}

/** Agent-tool guidelines for the current surface. `true` (TUI) keeps the
 *  background-by-default contract; `false` flips to foreground-by-default
 *  with a join-before-turn-end requirement. */
export function buildAgentToolGuidelines(backgroundNotificationsReachUser: boolean): string {
	return backgroundText(backgroundNotificationsReachUser).guidelines
}

/** `run_in_background` parameter description for the current surface. `true`
 *  (TUI) keeps the interactive notification promise; `false` describes the
 *  foreground default and the join-before-turn-end requirement instead of
 *  promising a notification this surface never delivers. */
export function buildRunInBackgroundParameterDescription(backgroundNotificationsReachUser: boolean): string {
	return backgroundText(backgroundNotificationsReachUser).runInBackgroundParameter
}

export const AGENT_MODEL_PARAMETER_DESCRIPTION =
	'Model identifier for the spawned agent. If omitted, the agent uses the current session model. Follow your system prompt\'s delegation rules when deciding whether to provide this. Format "provider/modelId". Partial model IDs (e.g. "kimi") are accepted when unambiguous; specify the full versioned model ID when the exact version matters.'

function textResult<T = AgentDetails>(msg: string, details?: T) {
	return { content: [{ type: "text" as const, text: msg }], details: details as unknown }
}

interface GetSubagentResultDetails {
	agentId: string
	displayName: string
	description: string
	status: string
	visibility?: AgentVisibility
	abortReason?: AgentAbortReason
	toolUses: number
	tokens: string
	contextPercent: number | null
	compactionCount?: number
	durationMs?: number
	error?: string
	bodyText: string
	agentOutcome?: AgentOutcome
}

function formatAgentOutcomeBlock(outcome: AgentOutcome | undefined): string {
	if (!outcome) return ""
	return `\n\nagent_outcome:\n${JSON.stringify(outcome, null, 2)}`
}

function formatAgentBodyForDisplay(raw: string): string {
	const cleaned = filterThinkingForDisplay(raw)
	return cleaned.replace(/\n{3,}/g, "\n\n").trimEnd()
}

function getSubagentResultIcon(status: string, theme: Theme): string {
	switch (status) {
		case "running":
		case "queued":
			return theme.fg("accent", SPINNER[0])
		case "error":
		case "aborted":
			return theme.fg("error", "✗")
		case "stopped":
			return theme.fg("dim", "■")
		case "steered":
			return theme.fg("warning", "✓")
		default:
			return theme.fg("success", "✓")
	}
}

function extractImagePathsFromSession(ctx: ExtensionContext): string[] {
	const entries = ctx.sessionManager.getBranch()
	const imagePaths = new Set<string>()
	const readPathsByToolCallId = new Map<string, string>()

	for (const entry of entries) {
		if (entry.type !== "message") continue
		const msg = entry.message

		if (msg.role === "assistant") {
			const content = msg.content
			if (Array.isArray(content)) {
				for (const block of content) {
					if (block.type !== "toolCall") continue
					const toolBlock = block as { id?: string; name?: string; arguments?: Record<string, unknown> }
					if (toolBlock.name === "read" && toolBlock.id && typeof toolBlock.arguments?.path === "string") {
						readPathsByToolCallId.set(toolBlock.id, toolBlock.arguments.path)
					}
				}
			}
		} else if (msg.role === "toolResult") {
			const toolResultMsg = msg as { toolCallId?: string; content?: unknown[] }
			const content = toolResultMsg.content
			if (Array.isArray(content)) {
				const hasImage = content.some((block) => (block as { type?: string }).type === "image")
				const path = toolResultMsg.toolCallId ? readPathsByToolCallId.get(toolResultMsg.toolCallId) : undefined
				if (hasImage && path) {
					imagePaths.add(path)
				}
			}
			if (toolResultMsg.toolCallId) {
				readPathsByToolCallId.delete(toolResultMsg.toolCallId)
			}
		}
	}

	return Array.from(imagePaths)
}

export function summaryForStatus(status: string, error?: string, abortReason?: AgentAbortReason): string {
	switch (status) {
		case "running":
		case "queued":
			return "Still running"
		case "completed":
			return "Done"
		case "steered":
			return "Wrapped up (turn limit)"
		case "aborted":
			return getAbortLabel(abortReason)
		case "stopped":
			return "Stopped"
		case "error":
			return `Error: ${error?.split("\n")[0]?.trim() || "unknown"}`
		default:
			return status
	}
}

function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
	const t = getLifetimeTotal(o.lifetimeUsage)
	return t > 0 ? formatTokens(t) : ""
}

function createActivityTracker(maxTurns?: number, onStreamUpdate?: () => void) {
	const state: AgentActivity = {
		activeTools: new Map(),
		toolUses: 0,
		turnCount: 1,
		maxTurns,
		responseText: "",
		session: undefined,
		lifetimeUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}

	const callbacks = {
		onToolActivity: (activity: { toolName: string; status?: "pending" | "in_progress" | "completed" | "failed" }) => {
			if (activity.status === "in_progress") {
				state.activeTools.set(`${activity.toolName}_${Date.now()}`, activity.toolName)
			} else {
				for (const [key, name] of state.activeTools) {
					if (name === activity.toolName) {
						state.activeTools.delete(key)
						break
					}
				}
				state.toolUses++
			}
			onStreamUpdate?.()
		},
		onTextDelta: (_delta: string, fullText: string) => {
			state.responseText = fullText
			onStreamUpdate?.()
		},
		onTurnEnd: (turnCount: number) => {
			state.turnCount = turnCount
			onStreamUpdate?.()
		},
		onSessionCreated: (session: unknown) => {
			state.session = session as AgentActivity["session"]
		},
		onAssistantUsage: (usage: LifetimeUsage) => {
			addUsage(state.lifetimeUsage, usage)
			onStreamUpdate?.()
		},
	}

	return { state, callbacks }
}

function getAbortLabel(reason?: AgentAbortReason): string {
	switch (reason) {
		case "max_turns":
			return "Aborted (max turns exceeded)"
		case "token_budget":
			return "Aborted (token budget exceeded)"
		case "inactivity":
			return "Aborted (inactivity timeout)"
		case "max_duration":
			return "Aborted (duration limit exceeded)"
		default:
			return "Aborted"
	}
}

function getStatusLabel(status: string, error?: string, abortReason?: AgentAbortReason): string {
	switch (status) {
		case "error":
			return `Error: ${error ?? "unknown"}`
		case "aborted":
			return getAbortLabel(abortReason)
		case "steered":
			return "Wrapped up (turn limit)"
		case "stopped":
			return "Stopped"
		default:
			return "Done"
	}
}

function getStatusNote(status: string, abortReason?: AgentAbortReason): string {
	if (status === "error")
		return "\nThe agent encountered an error. Review the error message and partial results before deciding how to proceed."
	if (status === "stopped") return "\nThe agent was manually stopped by the user."
	if (status === "aborted" && abortReason === "token_budget")
		return "\nThe agent ran out of its token budget. See agent_outcome.recovery_guidance for next steps."
	if (status === "aborted" && abortReason === "inactivity")
		return "\nThe agent stopped producing output and was terminated. See agent_outcome.recovery_guidance for next steps."
	if (status === "aborted" && abortReason === "max_duration")
		return "\nThe agent exceeded its maximum allowed duration. See agent_outcome.recovery_guidance for next steps."
	if (status === "aborted" && abortReason === "max_turns")
		return "\nThe agent exhausted its turn budget. See agent_outcome.recovery_guidance for next steps."
	return ""
}

/** Continuation prompt used by the harness-side auto-resume for ferment step
 * workers killed by their own budget. Bounded, finish-oriented, and bans
 * re-reading (the worker already holds its context from attempt 1). */
const FERMENT_WORKER_AUTO_RESUME_PROMPT =
	"The harness resumed you with a fresh budget after your previous attempt was killed by its turn/duration limit mid-task. Continue the SAME assigned step immediately — do not restart, re-plan, or re-read files you already know. If the attempt stalled on a hanging or blocked command, avoid that specific operation and reach the goal differently. Finish the remaining work, run the declared verification, then call submit_agent_report and stop."

export interface AutoResumeShape {
	status: string
	abortReason?: AgentAbortReason
	session?: unknown
	taskRef?: { kind: string }
	resumeAttempts?: unknown[]
}

/** Builds the auto-resume note from the WORKER'S PRE-RESUME abort reason.
 * The reason must be captured before `manager.resume` mutates the record
 * (resume clears `abortReason` on success) — passing the post-resume reason
 * yields `undefined` and silently drops the note. Exported for unit testing. */
export function buildAutoResumeNote(beforeAbortReason: AgentAbortReason | undefined): string {
	if (!beforeAbortReason) return ""
	return `\nThe harness auto-resumed this worker once with a fresh budget after its attempt hit the ${beforeAbortReason === "max_turns" ? "turn" : "duration"} limit — the outcome below reflects the resumed attempt, so do NOT resume again on the same budget; if it is still incomplete, try a narrower replacement Agent or the complex tier.`
}

/** True when a ferment step worker was killed by its own budget on a first
 * attempt and still holds a live session — the auto-resume gate. Exported for
 * unit testing; the Agent tool handler uses it inline. */
export function shouldAutoResumeFermentWorker(record: AutoResumeShape): boolean {
	return (
		record.status === "aborted" &&
		(record.abortReason === "max_turns" || record.abortReason === "max_duration") &&
		record.session != null &&
		record.taskRef?.kind === "ferment_step" &&
		(record.resumeAttempts ?? []).length === 0
	)
}

function getStatusInstruction(status: string, abortReason?: AgentAbortReason): string {
	if (status === "aborted" && abortReason === "token_budget") {
		return "\nThe agent ran out of its token budget. Inspect the worker report before acting. Use resume_subagent with a bounded steering prompt when remaining_steps are a direct continuation; spawn a narrower replacement Agent when remaining_steps have a clean task boundary; use resume_subagent with purpose finalize_report if the report is missing; or stop/report if blocked. Do not blindly retry the same prompt."
	}
	if (status === "aborted" && abortReason === "inactivity") {
		return "\nThe agent stopped producing output and was terminated. Inspect the worker report before acting; this may indicate a stall. Resume only with a steering prompt that continues the same thread while avoiding the stalled operation, or spawn a narrower replacement Agent if remaining_steps have a clean task boundary."
	}
	if (status === "aborted" && abortReason === "max_duration") {
		return "\nThe agent exceeded its maximum allowed wall-clock duration and was terminated. Inspect the worker report before acting; this may indicate a hang or blocked command. Resume only with a bounded steering prompt that avoids the stalled operation and directly continues the same thread, or spawn a follow-up Agent scoped to a narrower task boundary."
	}
	if (status === "aborted" && abortReason === "max_turns") {
		return "\nThe agent exhausted its turn budget. Do not mark delegated work complete from an aborted result. Inspect the worker report first: use resume_subagent with a bounded steering prompt when remaining_steps are a direct continuation; spawn a narrower linked replacement Agent when remaining_steps have a clean task boundary; use resume_subagent with purpose finalize_report if the report is missing; or stop/report if blocked."
	}
	return ""
}

function escapeXml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function formatTaskNotification(record: AgentRecord, resultMaxLen: number): string {
	const status = getStatusLabel(record.status, record.error, record.abortReason)
	const durationMs = record.completedAt ? record.completedAt - record.startedAt : 0
	const totalTokens = getLifetimeTotal(record.lifetimeUsage)
	const contextPercent = getSessionContextPercent(record.session)
	const ctxXml = contextPercent !== null ? `<context_percent>${Math.round(contextPercent)}</context_percent>` : ""
	const compactXml = record.compactionCount ? `<compactions>${record.compactionCount}</compactions>` : ""

	const resultPreview = record.result
		? record.result.length > resultMaxLen
			? `${record.result.slice(0, resultMaxLen)}\n...(truncated, use get_subagent_result for full output)`
			: record.result
		: "No output."

	const note =
		record.status === "stopped"
			? "The user stopped this agent manually. Do not retry or reason about the stop — continue with other work or return control to the user."
			: null

	return [
		"<task-notification>",
		`<task-id>${record.id}</task-id>`,
		record.toolCallId ? `<tool-use-id>${escapeXml(record.toolCallId)}</tool-use-id>` : null,
		record.outputFile ? `<output-file>${escapeXml(record.outputFile)}</output-file>` : null,
		note ? `<note>${escapeXml(note)}</note>` : null,
		`<status>${escapeXml(status)}</status>`,
		`<summary>Agent "${escapeXml(record.description)}" ${record.status}</summary>`,
		`<result>${escapeXml(resultPreview)}</result>`,
		`<usage><total_tokens>${totalTokens}</total_tokens><tool_uses>${record.toolUses}</tool_uses>${ctxXml}${compactXml}<duration_ms>${durationMs}</duration_ms></usage>`,
		"</task-notification>",
	]
		.filter(Boolean)
		.join("\n")
}

function buildDetails(
	base: Pick<AgentDetails, "displayName" | "description" | "subagentType" | "modelName" | "tags" | "visibility">,
	record: AgentRecord,
	activity?: AgentActivity,
	overrides?: Partial<AgentDetails>,
): AgentDetails {
	return {
		...base,
		toolUses: record.toolUses,
		tokens: formatLifetimeTokens(record),
		tokenUsage: {
			input: record.lifetimeUsage.input,
			output: record.lifetimeUsage.output,
			cacheRead: record.lifetimeUsage.cacheRead,
			cacheWrite: record.lifetimeUsage.cacheWrite,
		},
		turnCount: activity?.turnCount,
		maxTurns: activity?.maxTurns,
		durationMs: (record.completedAt ?? Date.now()) - record.startedAt,
		status: record.status as AgentDetails["status"],
		agentId: record.id,
		sessionFile: record.sessionFile,
		error: record.error,
		abortReason: record.abortReason,
		agentOutcome: record.latestOutcome,
		...overrides,
	}
}

function buildNotificationDetails(
	record: AgentRecord,
	resultMaxLen: number,
	activity?: AgentActivity,
): NotificationDetails {
	const totalTokens = getLifetimeTotal(record.lifetimeUsage)

	return {
		id: record.id,
		description: record.description,
		status: record.status,
		abortReason: record.abortReason,
		toolUses: record.toolUses,
		turnCount: activity?.turnCount ?? 0,
		maxTurns: activity?.maxTurns,
		totalTokens,
		durationMs: record.completedAt ? record.completedAt - record.startedAt : 0,
		outputFile: record.outputFile,
		error: record.error,
		resultPreview: record.result
			? record.result.length > resultMaxLen
				? `${record.result.slice(0, resultMaxLen)}...`
				: record.result
			: "No output.",
	}
}

let activeManager: AgentManager | undefined

/** Returns the active AgentManager (set during agents extension init). */
export function getActiveManager(): AgentManager | undefined {
	return activeManager
}

/**
 * Each live session's agent manager and how to message its subagents, for list_agents and message_agent
 * (session-messages extension). One ACP process serves several sessions, so a single global would hand a session
 * another session's subagents.
 */
const messengers = new Map<AgentManager, (agentId: string, message: string) => Promise<string>>()

/** The subagents a session spawned. */
export function listSubagents(sessionId: string): AgentRecord[] {
	return [...messengers.keys()].flatMap((manager) =>
		manager.listAgents().filter((r) => r.parentSessionId === sessionId && r.visibility !== "system"),
	)
}

/** message_agent to a subagent: a running one is steered, a finished one resumes in the background. */
export function messageSubagent(agentId: string, message: string): Promise<string> {
	for (const [manager, send] of messengers) if (manager.getRecord(agentId)) return send(agentId, message)
	return Promise.resolve(`Agent not found: "${agentId}". It may have been cleaned up.`)
}

/** Options for spawnRemoteAgent. */
export interface SpawnRemoteAgentOptions {
	/** When true, spawn as a background agent — returns immediately with the agent ID.
	 *  The caller will be notified on completion. Default: false (foreground). */
	background?: boolean
	/** Origin label for the remote completion steer message (e.g. "plan", "ferment plan"). Default: "plan". */
	origin?: string
	/** Ferment ID when the cloud agent is executing a ferment plan. Used to
	 *  pause the ferment during cloud execution and complete/resume it on
	 *  completion. */
	fermentId?: string
	/**
	 * Git intent captured at dispatch (PR-first flow): the branch the remote
	 * agent commits on. Threaded into the agent record + persisted
	 * remote_run:state so the completion flow (possibly after a restart) can
	 * review, steer, and push. Absent = plain run.
	 */
	gitWorkflow?: RemoteGitWorkflow
	/** Steer continuation of a kept-alive PR session: the manager attaches
	 *  via session/load on the persisted ACP id (never session/new) instead
	 *  of provisioning a fresh workspace/session. */
	continuation?: { remoteSession: RemoteSessionMeta; acpSessionId: string }
}

/** Spawn function type — set during agents extension init. */
let spawnRemoteAgentFn:
	| ((
			pi: ExtensionAPI,
			ctx: ExtensionContext,
			prompt: string,
			description: string,
			opts?: SpawnRemoteAgentOptions,
	  ) => Promise<{ id: string; result: string; backgrounded?: boolean }>)
	| undefined

/** Build numeric stats for remote_execution.completed/failed telemetry from a finished record. */
export function buildRemoteExecutionStats(record: AgentRecord): RemoteExecutionStats {
	return {
		duration_ms: record.completedAt != null ? record.completedAt - record.startedAt : 0,
		tool_calls: record.toolUses,
		turns: record.lastTurnCount,
		input_tokens: record.lifetimeUsage.input,
		output_tokens: record.lifetimeUsage.output,
	}
}

/** Spawns a foreground remote agent with full UI streaming support.
 *  Returns the agent id (for targeted abort) and the result text.
 */
export async function spawnRemoteAgent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	prompt: string,
	description: string,
	opts?: SpawnRemoteAgentOptions,
): Promise<{ id: string; result: string; backgrounded?: boolean }> {
	if (!spawnRemoteAgentFn) throw new Error("Agent manager not initialized")
	return spawnRemoteAgentFn(pi, ctx, prompt, description, opts)
}

/** Test seam: forget every session's manager, as a fresh process would. */
export function clearSubagentMessengersForTest(): void {
	messengers.clear()
}

/** Test seam: inject a fake manager so spawnGraderAgent can be unit-tested
 *  without booting the agents extension. */
export function setActiveManagerForTest(manager: AgentManager | undefined): void {
	activeManager = manager
}
let activeWidget: { ensureTimer: () => void; update: () => void; markFinished: (id: string) => void } | undefined
let budgetRetryBlock: BudgetRetryBlock | undefined
const budgetRetryCandidates = new Map<string, BudgetRetryCandidate>()

export function hasBudgetRetryCandidateForTest(id: string): boolean {
	return budgetRetryCandidates.has(id)
}

function blockBudgetRetryIfNeeded(record: AgentRecord, candidate: BudgetRetryCandidate | undefined): void {
	const block = createBudgetRetryBlockFromCompletion(candidate, record)
	if (block) budgetRetryBlock = block
}

export function getActiveAgentCount(): number {
	return activeManager?.getRunningCount() ?? 0
}

export function getActiveAgentModelIds(): string[] {
	if (!activeManager) return []
	return activeManager
		.listAgents()
		.filter((a) => a.status === "running" || a.status === "queued")
		.map((a) => a.modelId)
		.filter((id): id is string => id != null)
}

/**
 * Returns a read-only snapshot of the agent record for task validation.
 * The returned object is a shallow copy — nested objects (session, lifetimeUsage,
 * etc.) are shared references. Callers MUST NOT mutate nested properties;
 * doing so would corrupt the live agent's state in the manager.
 */
export function getAgentRecordForTaskValidation(id: string): Readonly<AgentRecord> | undefined {
	const record = activeManager?.getRecord(id)
	if (!record || record.visibility === "system") return undefined
	return { ...record, latestOutcome: record.latestOutcome ?? buildAgentOutcome(record) }
}

/**
 * Run an async function while showing a transient entry in the agent overlay.
 * The description appears in the agents widget ("N running" footer + overlay)
 * for the duration of the call — the same visual feedback as a real subagent.
 *
 * Falls back to calling fn() directly when no agent system is active
 * (e.g. unit tests, non-TUI contexts).
 */
export async function runWithOverlay<T>(description: string, fn: () => Promise<T>): Promise<T> {
	if (!activeManager) return fn()
	const id = activeManager.registerTransient(description)
	activeWidget?.ensureTimer()
	activeWidget?.update()
	try {
		return await fn()
	} finally {
		activeManager.completeTransient(id)
		activeWidget?.markFinished(id)
		activeWidget?.update()
	}
}

/** Spawn a Grader subagent (read-only + bash, bounded turns) and wait for its
 *  result. Returns the agent's final text response and status. Used by the
 *  ferment grader to independently verify agent claims with tool access.
 *
 *  Returns undefined when the agent system is not active (e.g. unit tests,
 *  non-TUI contexts) so callers can fall back to a single-shot LLM call. */
export async function spawnGraderAgent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	prompt: string,
): Promise<{ text: string; status: string } | undefined> {
	if (!activeManager) return undefined
	const AGENT_GRADER_TYPE = "Grader"

	// Prepare a persisted session file so the grader's transcript is saved
	// alongside the parent session for post-mortem analysis.
	let sessionFile: string | undefined
	let sessionDir: string | undefined
	try {
		const parentSessionDir = ctx.sessionManager.getSessionDir()
		const parentSessionFile = ctx.sessionManager.getSessionFile()
		if (parentSessionDir && parentSessionFile) {
			const prepared = prepareAgentSessionFile(parentSessionDir, parentSessionFile, ctx.cwd, AGENT_GRADER_TYPE)
			sessionFile = prepared?.sessionFile
			sessionDir = parentSessionDir
		}
	} catch {
		// Session file creation is best-effort — the grader can still run
		// without a persisted session, it just won't have a transcript file.
	}

	// Allow the grader to be cancelled when the parent session shuts down.
	const abortController = new AbortController()

	const record = await activeManager.spawnAndWait(pi, ctx, AGENT_GRADER_TYPE, prompt, {
		description: "Ferment grader",
		visibility: "system",
		sessionFile,
		sessionDir,
		signal: abortController.signal,
	})
	// Collect all assistant text from the session — the grade JSON may appear
	// in an earlier turn, not just the final response.
	let fullText = record.result ?? ""
	if (record.session) {
		// Collect all assistant text — the grade JSON may appear in an earlier
		// turn, not just the final response.
		const assistantText = (record.session?.messages ?? [])
			.filter((msg) => msg.role === "assistant")
			.flatMap((msg) => msg.content)
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n\n")
		fullText = assistantText || fullText
	}
	return { text: fullText, status: record.status }
}

/** Result of one Ferment V2 verifier agent run (spawn or resume). */
export interface FermentV2VerifierAgentRun {
	id: string
	/** Final response text (the verdict output). */
	text: string
	/** Agent record status: "completed" | "steered" | "aborted" | "stopped" | "error". */
	status: string
	/** Error message when status is "error". */
	error?: string
	/** Raw abort reason when the run was aborted (e.g. "inactivity", "max_duration"). */
	abortReason?: string
	/** Tool calls recorded on the agent's record — cumulative across resumes (the manager never resets it). */
	toolCalls: number
	/** Turns used by the run. */
	turns: number
	/** The verifier session — usage is accumulated by the in-session guard, not folded from here. */
	session?: AgentSession
}

function verifierRunFromRecord(record: {
	id: string
	result?: string
	status: string
	error?: string
	abortReason?: AgentAbortReason
	toolUses?: number
	lastTurnCount?: number
	session?: AgentSession
}): FermentV2VerifierAgentRun {
	// A record the manager marked "completed" can still have ended on a
	// terminal assistant error (see terminalAssistantError): surface it as an
	// error result so the evaluator's transient-failure retry policy engages
	// instead of the invalid-output correction path.
	const terminalError = record.status === "completed" ? terminalAssistantError(record.session) : undefined
	const error = terminalError ?? record.error
	return {
		id: record.id,
		text: record.result ?? "",
		status: terminalError !== undefined ? "error" : record.status,
		...(error ? { error } : {}),
		...(record.abortReason ? { abortReason: record.abortReason } : {}),
		toolCalls: record.toolUses ?? 0,
		turns: record.lastTurnCount ?? 0,
		...(record.session ? { session: record.session } : {}),
	}
}

/**
 * A terminal provider error (429/5xx, dropped stream) ends the child
 * session's run by *resolving normally*: upstream retries the error
 * in-session and, once those retries are disabled or exhausted,
 * `_handlePostAgentRun` simply stops, so the manager marks the record
 * "completed" and the error survives only as the session's last assistant
 * message (`stopReason: "error"`). Translate that message into an error
 * result for both spawn and resume. Retry layers compose deterministically:
 * in-session auto-retries (upstream plus the kimchi retry patch) run first;
 * the evaluator's transient-failure policy (3× with backoff) engages only
 * after they are exhausted or disabled, never in parallel.
 */
function terminalAssistantError(session: AgentSession | undefined): string | undefined {
	const messages = session?.messages ?? []
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.role !== "assistant") continue
		// Only the last assistant message is the run's outcome — an earlier
		// error that was retried in-session is followed by a later message.
		if (message.stopReason === "error") {
			// Prefer the preserved raw provider text: display extensions may
			// have replaced `errorMessage` with a placeholder.
			return getRawErrorMessage(message) ?? "unknown provider error"
		}
		return undefined
	}
	return undefined
}

/** Spawn the Ferment V2 Verifier subagent and wait for its result.
 *
 *  The verifier executes checks in the working tree with read-only tools and
 *  must not be bounded by turn or duration limits: pass `maxTurns: 0` and
 *  `maxDuration: 0` (both default here to unlimited). Inactivity is accounted
 *  in "model_only" mode — a silent long-running tool call never counts as
 *  inactivity. Inline `extensionFactories` (evidence guard, redaction, allowlist)
 *  load even though the persona disables extensions.
 *
 *  Returns undefined when the agent system is not active (unit tests, non-agent
 *  contexts) so the caller can surface an `agent_unavailable` verdict. */
export async function spawnFermentV2VerifierAgent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	prompt: string,
	opts: {
		model: Model<Api>
		cwd: string
		extensionFactories: InlineExtension[]
		signal: AbortSignal
		/** Wall-clock cap in seconds; 0 (default) = unlimited. */
		maxDuration?: number
		/** Thinking level of the verifier session; default `low`. */
		thinkingLevel?: ThinkingLevel
		/** Ends the session once the named tool completes and this returns true (an accepted verdict submission). */
		shouldTerminateAfterTool?: (toolName: string) => boolean
	},
): Promise<FermentV2VerifierAgentRun | undefined> {
	if (!activeManager) return undefined

	// Persist the verifier transcript alongside the parent session for
	// post-mortem analysis, exactly like the grader.
	let sessionFile: string | undefined
	let sessionDir: string | undefined
	try {
		const parentSessionDir = ctx.sessionManager.getSessionDir()
		const parentSessionFile = ctx.sessionManager.getSessionFile()
		if (parentSessionDir && parentSessionFile) {
			const prepared = prepareAgentSessionFile(parentSessionDir, parentSessionFile, opts.cwd, AGENT_FERMENT_VERIFIER)
			sessionFile = prepared?.sessionFile
			sessionDir = parentSessionDir
		}
	} catch {
		// Best-effort: the verifier can run without a persisted transcript.
	}

	const record = await activeManager.spawnAndWait(pi, ctx, AGENT_FERMENT_VERIFIER, prompt, {
		description: "Ferment V2 verifier",
		visibility: "system",
		model: opts.model,
		cwd: opts.cwd,
		sessionFile,
		sessionDir,
		signal: opts.signal,
		// 0 = unlimited: bounded by the caller's wall-clock cap, not turns.
		maxTurns: 0,
		maxDuration: opts.maxDuration ?? 0,
		inactivityMode: "model_only",
		thinkingLevel: opts.thinkingLevel ?? "low",
		extensionFactories: opts.extensionFactories,
		...(opts.shouldTerminateAfterTool ? { shouldTerminateAfterTool: opts.shouldTerminateAfterTool } : {}),
	})
	return verifierRunFromRecord(record)
}

/** Resume the Ferment V2 verifier session with a correction prompt. Same
 *  unlimited limits and model-only inactivity as the initial run. Returns
 *  undefined when the agent system is not active or the run is unknown. */
export async function resumeFermentV2VerifierAgent(
	id: string,
	prompt: string,
	opts: {
		signal: AbortSignal
		/** Wall-clock cap in seconds for this resume; 0 (default) = unlimited. */
		maxDuration?: number
		shouldTerminateAfterTool?: (toolName: string) => boolean
	},
): Promise<FermentV2VerifierAgentRun | undefined> {
	if (!activeManager) return undefined
	const record = await activeManager.resume(id, prompt, {
		signal: opts.signal,
		maxTurns: 0,
		maxDuration: opts.maxDuration ?? 0,
		inactivityMode: "model_only",
		...(opts.shouldTerminateAfterTool ? { shouldTerminateAfterTool: opts.shouldTerminateAfterTool } : {}),
	})
	if (!record) return undefined
	return verifierRunFromRecord(record)
}

function readAgentTaskRef(params: Record<string, unknown>): AgentTaskRef | undefined {
	const ref = params.task_ref as Partial<AgentTaskRef> | undefined
	if (
		ref?.kind === "ferment_step" &&
		typeof ref.ferment_id === "string" &&
		typeof ref.phase_id === "string" &&
		typeof ref.step_id === "string"
	) {
		return {
			kind: "ferment_step",
			ferment_id: ref.ferment_id,
			phase_id: ref.phase_id,
			step_id: ref.step_id,
			...(ref.budget_tier === "narrow" || ref.budget_tier === "standard" || ref.budget_tier === "complex"
				? { budget_tier: ref.budget_tier }
				: {}),
		}
	}
	return undefined
}

export default function (pi: ExtensionAPI, resources: SessionResourceFlags = {}) {
	pi.on("message_start", (event) => {
		if (event.message.role === "user") budgetRetryBlock = undefined
	})

	// ---- Register custom notification renderer ----
	pi.registerMessageRenderer<NotificationDetails>("subagent-notification", (message, { expanded }, theme) => {
		const d = message.details
		if (!d) return undefined

		function renderOne(d: NotificationDetails): string {
			const isError = d.status === "error" || d.status === "stopped" || d.status === "aborted"
			const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓")
			const statusText =
				d.status === "aborted"
					? getAbortLabel(d.abortReason)
					: isError
						? d.status
						: d.status === "steered"
							? "completed (steered)"
							: "completed"

			let line = `${icon} ${theme.bold(d.description)} ${theme.fg("dim", statusText)}`

			const parts: string[] = []
			if (d.turnCount > 0) parts.push(formatTurns(d.turnCount, d.maxTurns))
			if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`)
			if (d.totalTokens > 0) parts.push(formatTokens(d.totalTokens))
			if (d.durationMs > 0) parts.push(formatMs(d.durationMs))
			if (parts.length) {
				line += `\n  ${parts.map((p) => theme.fg("dim", p)).join(` ${theme.fg("dim", "·")} `)}`
			}

			if (expanded) {
				const lines = d.resultPreview.split("\n").slice(0, 30)
				for (const l of lines) line += `\n${theme.fg("dim", `  ${l}`)}`
			} else {
				const preview = d.resultPreview.split("\n")[0]?.slice(0, 80) ?? ""
				line += `\n  ${theme.fg("dim", `⎿  ${preview}`)}`
			}

			if (d.outputFile) {
				line += `\n  ${theme.fg("muted", `transcript: ${d.outputFile}`)}`
			}

			return line
		}

		const all = [d, ...(d.others ?? [])]
		return new Text(all.map(renderOne).join("\n"), 0, 0)
	})

	// Renders the "already watched elsewhere" resume notice in the
	// conversation flow — error-styled, because another kimchi process owning
	// the cloud run (and the double-opened session that implies) is a warning,
	// not info. Custom entries do not participate in LLM context.
	pi.registerEntryRenderer<{ message: string }>("remote_run:notice", (entry, _options, theme) => {
		if (!entry.data) return undefined
		return new Text(`${theme.fg("error", "✗")} ${theme.bold(entry.data.message)}`, 0, 0)
	})

	let skippedAgentFiles: SkippedAgentFile[] = []
	const reportedSkippedAgentFiles = new Set<string>()
	// Identifies the current session start for the skipped-files notice. Every
	// report writes it into its entry, and the renderer hides entries carrying
	// another one — so a resumed session shows today's notice, not one per
	// resume. Undefined until the first session_start.
	let noticeToken: string | undefined

	pi.registerEntryRenderer(
		SKIPPED_AGENT_FILES_ENTRY,
		createSkippedAgentFilesRenderer(() => noticeToken),
	)

	const reloadCustomAgents = (cwd: string) => {
		const { agents, skipped } = loadCustomAgents(cwd)
		registerAgents(agents)
		skippedAgentFiles = skipped
	}

	// Each skipped file is reported once per session, and again if its error changes.
	// TUI sessions get a collapsible transcript entry (the same look as the
	// skill issues line); ACP and headless keep the plain warning.
	const reportSkippedAgentFiles = (ctx: Pick<ExtensionContext, "hasUI" | "ui" | "cwd" | "mode">) => {
		const unreported = skippedAgentFiles.filter(
			({ path, reason }) => !reportedSkippedAgentFiles.has(`${path}\n${reason}`),
		)
		if (unreported.length === 0) return
		for (const { path, reason } of unreported) reportedSkippedAgentFiles.add(`${path}\n${reason}`)
		if (ctx.mode === "tui" && noticeToken) {
			pi.appendEntry<SkippedAgentFilesEntryData>(SKIPPED_AGENT_FILES_ENTRY, {
				token: noticeToken,
				files: unreported.map(({ path, reason }) => ({ path: displayPath(path, ctx.cwd), reason })),
			})
			return
		}
		notifyUser(ctx, formatSkippedAgentFiles(unreported, ctx.cwd), "warning")
	}

	const agentActivity = new Map<string, AgentActivity>()

	// ---- Cancellable pending notifications ----
	const NUDGE_HOLD_MS = 200
	const nudgeScheduler = new NudgeScheduler(NUDGE_HOLD_MS)

	function scheduleNudge(key: string, send: () => void, delay = NUDGE_HOLD_MS) {
		nudgeScheduler.schedule(key, send, delay)
	}

	function cancelNudge(key: string) {
		nudgeScheduler.cancel(key)
	}

	// A user stop silences only the attempt it ended, not a later resume.
	const stoppedByUser = (record: AgentRecord) => record.userStoppedAttemptId === record.currentAttemptId

	function emitIndividualNudge(record: AgentRecord) {
		if (record.visibility === "system") return
		if (record.resultConsumed) return

		const notification = formatTaskNotification(record, 500)
		const transcriptNote = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : ""

		try {
			pi.sendMessage<NotificationDetails>(
				{
					customType: "subagent-notification",
					content: notification + transcriptNote,
					display: true,
					details: buildNotificationDetails(record, 500, agentActivity.get(record.id)),
				},
				{ deliverAs: "followUp", triggerTurn: !stoppedByUser(record) },
			)
		} catch (err) {
			if (isStaleCtxError(err)) return
			throw err
		}
	}

	function sendIndividualNudge(record: AgentRecord, immediate = false) {
		agentActivity.delete(record.id)
		widget.markFinished(record.id)
		// A held non-opted ACP prompt needs the result queued before there are
		// no other continuations keeping that prompt alive. Post-turn paths keep
		// their usual 200 ms coalescing and cancellation hold.
		if (immediate) emitIndividualNudge(record)
		else scheduleNudge(record.id, () => emitIndividualNudge(record))
		widget.update()
	}

	// ---- Group join manager ----
	const groupJoin = new GroupJoinManager((records, partial) => {
		for (const r of records) {
			agentActivity.delete(r.id)
			widget.markFinished(r.id)
		}

		const groupKey = `group:${records.map((r) => r.id).join(",")}`
		scheduleNudge(groupKey, () => {
			const unconsumed = records.filter((r) => !r.resultConsumed)
			if (unconsumed.length === 0) {
				widget.update()
				return
			}

			const notifications = unconsumed.map((r) => formatTaskNotification(r, 300)).join("\n\n")
			const label = partial
				? `${unconsumed.length} agent(s) finished (partial - others still running)`
				: `${unconsumed.length} agent(s) finished`

			const [first, ...rest] = unconsumed
			const details = buildNotificationDetails(first, 300, agentActivity.get(first.id))
			if (rest.length > 0) {
				details.others = rest.map((r) => buildNotificationDetails(r, 300, agentActivity.get(r.id)))
			}

			try {
				pi.sendMessage<NotificationDetails>(
					{
						customType: "subagent-notification",
						content: `Background agent group completed: ${label}\n\n${notifications}\n\nUse get_subagent_result for full output.`,
						display: true,
						details,
					},
					{ deliverAs: "followUp", triggerTurn: !unconsumed.every(stoppedByUser) },
				)
			} catch (err) {
				if (isStaleCtxError(err)) return
				throw err
			}
		})
		widget.update()
	}, 30_000)

	function buildAgentLifecycleData(record: AgentRecord) {
		return {
			agentId: record.id,
			sessionId: record.sessionId ?? "",
			parentSessionId: record.parentSessionId ?? "",
			toolCallId: record.toolCallId,
			prompt: record.prompt ?? "",
			description: record.description,
			cwd: record.cwd ?? "",
			visibility: record.visibility,
			remote: record.remote ?? false,
			status: record.status,
			background: record.isBackground ?? false,
		}
	}

	function buildEventData(record: AgentRecord) {
		const durationMs = record.completedAt ? record.completedAt - record.startedAt : Date.now() - record.startedAt
		const u = record.lifetimeUsage
		const total = getLifetimeTotal(u)
		const tokens = total > 0 ? { input: u.input, output: u.output, total } : undefined
		return {
			...buildAgentLifecycleData(record),
			id: record.id,
			type: record.type,
			description: record.description,
			result: record.result,
			error: record.error,
			status: record.status,
			visibility: record.visibility,
			abortReason: record.abortReason,
			toolUses: record.toolUses,
			durationMs,
			tokens,
		}
	}

	function appendSubagentRecord(record: AgentRecord, delegatedPrompt?: string): void {
		pi.appendEntry("subagents:record", {
			id: record.id,
			type: record.type,
			description: record.description,
			...(delegatedPrompt !== undefined ? { prompt: delegatedPrompt } : {}),
			agentId: record.id,
			sessionId: record.sessionId ?? "",
			parentSessionId: record.parentSessionId ?? "",
			toolCallId: record.toolCallId,
			cwd: record.cwd ?? "",
			visibility: record.visibility,
			remote: record.remote ?? false,
			background: record.isBackground ?? false,
			status: record.status,
			abortReason: record.abortReason,
			result: record.result,
			error: record.error,
			startedAt: record.startedAt,
			completedAt: record.completedAt,
			// Persist file paths so export post-processing can read the
			// full transcript and attach it to the export. Stripped from
			// the export output after reading.
			outputFile: record.outputFile,
			sessionFile: record.sessionFile,
			systemPrompt: record.systemPrompt,
			parentSessionFile: record.parentSessionFile,
		})
	}

	/** Emit a `subagents:*` lifecycle event, tolerating a session that was
	 * replaced/reloaded mid-run: pi.events.emit asserts active on every
	 * call, and the event serves the now-dead session's UI (widget rows,
	 * steer-outcome watchers) — dropping it is the correct degradation, not
	 * queuing it for a session that never knew about the agent. Any other
	 * error still propagates. Only the temporally-deferred emissions route
	 * through here; entry-time ones (subagents:ready, subagents:created)
	 * evaluate while the runtime is fresh and stay direct. */
	function emitSubagentEvent(channel: string, data: unknown): void {
		try {
			pi.events.emit(channel, data)
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	}

	/** Append the auxiliary `subagents:record` entry for export-transcript
	 * enrichment, tolerating a stale runtime: the entry cannot be written
	 * once the session is replaced, and it is auxiliary — the run's result
	 * still reaches the orchestrator. Any other error still propagates. */
	function appendSubagentRecordSafe(record: AgentRecord, delegatedPrompt?: string): void {
		try {
			appendSubagentRecord(record, delegatedPrompt)
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	}

	/** Persist `remote_run:state` for resume-after-restart, tolerating a stale
	 * runtime (the entry serves the now-dead session's transcript). Any other
	 * error still propagates. */
	function persistRemoteRunStateSafe(state: RemoteRunState): void {
		try {
			persistRemoteRunState(pi, state)
		} catch (err) {
			if (!isStaleCtxError(err)) throw err
		}
	}

	let currentBatchAgents: { id: string; joinMode: JoinMode }[] = []
	let batchFinalizeTimer: ReturnType<typeof setTimeout> | undefined
	let batchCounter = 0

	function finalizeBatch() {
		batchFinalizeTimer = undefined
		const batchAgents = [...currentBatchAgents]
		currentBatchAgents = []

		const smartAgents = batchAgents.filter((a) => a.joinMode === "smart" || a.joinMode === "group")
		if (smartAgents.length >= 2) {
			const groupId = `batch-${++batchCounter}`
			const ids = smartAgents.map((a) => a.id)
			groupJoin.registerGroup(groupId, ids)
			for (const id of ids) {
				const record = manager.getRecord(id)
				if (!record) continue
				record.groupId = groupId
				if (record.completedAt != null && !record.resultConsumed) {
					groupJoin.onAgentComplete(record)
				}
			}
		} else {
			for (const { id } of batchAgents) {
				const record = manager.getRecord(id)
				if (record?.completedAt != null && !record.resultConsumed) {
					sendIndividualNudge(record)
				}
			}
		}
	}

	// When the user last aborted a main turn (Escape during a streaming run — the
	// turn ends with stopReason "aborted"; the same signal the ferment extension
	// uses to pause ferments on Esc). Background cloud agents check this at
	// completion: a run the user aborted out of still finishes on its own, but
	// its completion must not surface the dropdown.
	let lastUserAbortAt: number | undefined

	// A non-opted ACP client cannot represent a post-prompt continuation.
	// Keep yielded foreground children in the SAME prompt by queuing an
	// in-prompt join reminder, then delivering their completion through that
	// held prompt. Revalidation and the delivery ledger prevent stale guards
	// and duplicate result notifications from keeping this open indefinitely.
	const FOREGROUND_JOIN_GUARD_TYPE = "subagent-foreground-join-guard"
	// Once delivered, a reminder stays outstanding until its work resolves or
	// a fresh queued-input yield deliberately re-arms it. The engine, not a
	// separate stop-reason flag, owns prompt retention. Its registered gate
	// permits delivery after any stop.
	let foregroundJoinGuardOutstanding = false
	let foregroundJoinDeliveryArmed = false
	const foregroundResultDelivered = new Set<string>()
	// Cancellation retires automatic continuation for the current prompt only.
	// A fresh queued-input yield removes the record from this weak retiree set.
	const retiredYieldedForeground = new WeakSet<AgentRecord>()
	// An explicit blocking join owns the tool result while it waits. Suppress
	// only its automatic completion notification, not its prompt ownership.
	const foregroundManualJoins = new WeakSet<AgentRecord>()

	function unresolvedYieldedForeground(): AgentRecord[] {
		return manager
			.listAgents()
			.filter(
				(record) =>
					record.isBackground === false &&
					record.foregroundCompletionCanWake === false &&
					record.visibility !== "system" &&
					!record.resultConsumed &&
					!retiredYieldedForeground.has(record),
			)
	}

	function retireForegroundContinuation(): void {
		for (const record of unresolvedYieldedForeground()) retiredYieldedForeground.add(record)
		foregroundJoinDeliveryArmed = false
		foregroundJoinGuardOutstanding = false
		foregroundResultDelivered.clear()
	}

	// AcpServer consults this existing state when its initial model chain
	// drains. The session-manager key keeps concurrent sessions independent.
	let foregroundJoinGateEnabled = false
	const foregroundJoinGate = {
		hasPending: () => unresolvedYieldedForeground().some((record) => isActiveStatus(record.status)),
		shouldDeliver: (record: AgentRecord) =>
			(foregroundJoinGateEnabled || foregroundJoinDeliveryArmed) &&
			!foregroundManualJoins.has(record) &&
			unresolvedYieldedForeground().includes(record),
		cancel: retireForegroundContinuation,
	}

	function deliverForegroundResultInHeldPrompt(record: AgentRecord): boolean {
		if (foregroundResultDelivered.has(record.id) || record.resultConsumed || record.visibility === "system") {
			return false
		}
		foregroundResultDelivered.add(record.id)
		sendIndividualNudge(record, true)
		return true
	}

	function foregroundJoinGuardContent(running: AgentRecord[]): string {
		const ids = running.map((record) => record.id).join(", ")
		if (!pi.getActiveTools().includes("get_subagent_result")) {
			return `Foreground subagent(s) ${ids} are still running in this prompt. Do not repeat or replace their work. Their results will be delivered through this same prompt when they finish; report those results before ending the prompt.`
		}
		return `Foreground subagent(s) ${ids} are still unresolved. Before ending this prompt, call get_subagent_result for each listed agent with { agent_id: "<id>", wait: true }. If queued user input releases that wait, answer the message and rejoin. Report every result; do not start replacement agents or leave this prompt while they run.`
	}

	pi.on("turn_end", (event) => {
		const message = event.message
		if (message.role !== "assistant") return
		if (message.stopReason === "aborted") lastUserAbortAt = Date.now()

		if (message.stopReason === "aborted" || (message.stopReason === "error" && !foregroundJoinGateEnabled)) {
			// Cancellation is authoritative. Retire every unresolved record
			// belonging to this prompt before releasing its guard and ledger.
			// A provider error can be retried inside this same agent run; the ACP
			// server retires the gate only when the whole prompt actually fails.
			retireForegroundContinuation()
			return
		}
		if (message.stopReason !== "stop") return

		const pending = unresolvedYieldedForeground()
		const running = pending.filter((record) => isActiveStatus(record.status))
		let queuedTerminalResults = false
		for (const record of pending) {
			if (!isActiveStatus(record.status)) {
				queuedTerminalResults = deliverForegroundResultInHeldPrompt(record) || queuedTerminalResults
			}
		}

		if (running.length === 0) {
			foregroundJoinDeliveryArmed = queuedTerminalResults
			foregroundJoinGuardOutstanding = false
			return
		}
		foregroundJoinDeliveryArmed = true
		if (foregroundJoinGuardOutstanding) return
		foregroundJoinGuardOutstanding = true
		try {
			pi.sendMessage(
				{
					customType: FOREGROUND_JOIN_GUARD_TYPE,
					content: [{ type: "text", text: foregroundJoinGuardContent(running) }],
					display: false,
					details: { ids: running.map((record) => record.id) },
				},
				{ deliverAs: "followUp" },
			)
		} catch {
			foregroundJoinGuardOutstanding = false
		}
	})

	pi.on("message_end", (event) => {
		const message = event.message
		if (message?.role !== "custom" || message.customType !== FOREGROUND_JOIN_GUARD_TYPE) return
		const running = unresolvedYieldedForeground().filter((record) => isActiveStatus(record.status))
		return {
			message: {
				...message,
				content: [
					{
						type: "text",
						text:
							running.length > 0
								? foregroundJoinGuardContent(running)
								: "[Foreground join reminder resolved: every running child has finished or its result was consumed. Deliver or report its already-queued result, then continue. Do not start replacement agents.]",
					},
				],
				details: { ids: running.map((record) => record.id) },
				timestamp: message.timestamp,
			},
		}
	})

	async function retirePlainRemote(record: AgentRecord): Promise<void> {
		if (record.gitWorkflow || !record.remoteSession) return
		const credentials = resolveGatewayCredentials(loadConfig())
		if (credentials.token)
			await deleteRemoteSession(record.remoteSession, credentials, {
				endpoint: process.env.KIMCHI_REMOTE_ENDPOINT,
			}).catch((err) => {
				console.warn(`[agents] failed to retire remote session: ${err}`)
			})
	}

	let sessionShuttingDown = false
	const manager = new AgentManager(
		(record) => {
			if (record.remote && sessionShuttingDown) return
			const retryCandidate = budgetRetryCandidates.get(record.id)
			budgetRetryCandidates.delete(record.id)
			blockBudgetRetryIfNeeded(record, retryCandidate)

			const isError = record.status === "error" || record.status === "stopped" || record.status === "aborted"
			const userAbortedRun = !isError && lastUserAbortAt !== undefined && lastUserAbortAt >= record.startedAt
			const eventData = buildEventData(record)
			if (isError) {
				emitSubagentEvent("subagents:failed", eventData)
			} else {
				emitSubagentEvent("subagents:completed", eventData)
			}

			appendSubagentRecordSafe(record)
			// Overwrite the persisted running state with the terminal outcome — a
			// later session resume must not reattach to a finished run.
			let completionState: RemoteRunState | undefined
			if (record.remote && record.acpSessionId && record.remoteSession) {
				completionState = {
					id: record.id,
					description: record.description,
					remoteSession: record.remoteSession,
					acpSessionId: record.acpSessionId,
					remoteOrigin: record.remoteOrigin,
					fermentId: record.fermentId,
					gitWorkflow: record.gitWorkflow,
					outputFile: record.outputFile,
					startedAt: record.startedAt,
					status:
						record.status === "error"
							? "error"
							: record.status === "completed" || record.status === "steered"
								? "completed"
								: "stopped",
					...(record.triggersRemoteCompletion && !isError && !userAbortedRun
						? { completionPending: true, result: record.result ?? "" }
						: {}),
				}
				persistRemoteRunStateSafe(completionState)
				if (!isError && !completionState.completionPending) void retirePlainRemote(record)
			}

			// A yielded foreground child stays foreground. Opted-in ACP and TUI
			// parents may receive its usual post-turn nudge; a non-opted ACP parent
			// receives eligible results while the engine retains its original prompt,
			// independently of whether the latest model turn stopped or hit a limit.
			if (record.isBackground === false) {
				if (
					record.visibility !== "system" &&
					!record.resultConsumed &&
					(record.foregroundCompletionCanWake === true || foregroundJoinGate.shouldDeliver(record))
				) {
					if (record.foregroundCompletionCanWake) sendIndividualNudge(record)
					else if (deliverForegroundResultInHeldPrompt(record)) return
				}
				agentActivity.delete(record.id)
				widget.markFinished(record.id)
				widget.update()
				return
			}

			// A consumed result normally suppresses the completion surface — but
			// never for remote runs: polling a remote background agent with
			// get_subagent_result consumes its result, and bailing here would
			// silently kill the user's post-completion dropdown (sync/review/push),
			// stranding the changes on the sandbox. The dropdown fires at most once
			// (the flag is reset in that branch below).
			if (record.resultConsumed && !record.triggersRemoteCompletion) {
				agentActivity.delete(record.id)
				widget.markFinished(record.id)
				widget.update()
				return
			}

			if (record.visibility === "system") {
				// System agents never appear in the widget (AgentWidget filters them
				// out at render time), so markFinished/update are no-ops that would
				// just accrue dead state in `finishedTurnAge` and trigger spurious
				// repaints. Just drop the activity entry and bail.
				agentActivity.delete(record.id)
				return
			}

			if (currentBatchAgents.some((a) => a.id === record.id)) {
				widget.update()
				return
			}

			// Remote agents spawned as background get the post-completion dropdown
			// (Review / Sync / Done) instead of the normal nudge path.
			if (record.triggersRemoteCompletion) {
				record.triggersRemoteCompletion = false
				trackRemoteExecution(
					isError ? "failed" : "completed",
					record.remoteOrigin ?? "plan",
					buildRemoteExecutionStats(record),
					trySessionId(record.spawnCtx),
				)
				// spawnCtx is captured at spawn time — don't fall back to a stale
				// global context.
				const completionCtx = record.spawnCtx
				// A user abort (Escape) after this agent started means the user opted
				// out of the cloud run — it finishes on its own, but its completion is
				// surfaced nowhere.
				if (isError) {
					// Errored runs have no result to review/sync — no completion
					// dropdown. handleRemoteFailure notifies the user (or steers a
					// headless agent, which would otherwise see nothing) and resumes
					// the ferment paused for cloud execution. Guarded: a stale runtime
					// means the spawning session was replaced mid-run — resumeFerment
					// (first statement, no ctx access) still ran, and the dead
					// session's notification surface is correctly dropped.
					try {
						handleRemoteFailure(pi, completionCtx, record.remoteOrigin ?? "plan", {
							error: record.error,
							recoveryNote: record.recoveryNote,
							fermentId: record.fermentId,
							stoppedByUser: record.status === "stopped",
						})
					} catch (err) {
						if (!isStaleCtxError(err)) throw err
					}
				} else if (!userAbortedRun && completionCtx) {
					void handleRemoteCompletion(pi, completionCtx, record.result ?? "", record.remoteOrigin ?? "plan", {
						transcriptPath: record.outputFile,
						agentId: record.id,
						remoteSession: record.remoteSession,
						acpSessionId: record.acpSessionId,
						fermentId: record.fermentId,
						gitWorkflow: record.gitWorkflow,
						recoveryNote: record.recoveryNote,
					})
						.then(async () => {
							if (sessionShuttingDown || !completionState) return
							persistRemoteRunStateSafe({ ...completionState, completionPending: false })
							await retirePlainRemote(record)
						})
						.catch((err) => {
							if (isStaleCtxError(err)) return
							currentUi?.notify(
								`Remote completion failed: ${err instanceof Error ? err.message : String(err)}`,
								"warning",
							)
						})
				} else if (!userAbortedRun) {
					currentUi?.notify("Remote agent completed but result could not be surfaced (no active context).", "warning")
				} else if (record.fermentId) {
					// Suppressed by a user abort — no dropdown, no steer, no state change.
					// Esc is the product's ferment-pause signal (the ferment extension
					// pauses and says "Run /ferment resume to continue"), so the ferment
					// stays paused. Only leave a breadcrumb so the finished run isn't
					// forgotten. Guarded: a stale spawnCtx (session replaced mid-run)
					// must not turn this suppressed completion into an onComplete throw —
					// the manager chain would mark the successful run as failed and skip
					// its queue draining. On stale, the breadcrumb still reaches
					// currentUi (the live session's surface).
					let ui: ExtensionUIContext | undefined = currentUi
					try {
						if (completionCtx?.hasUI) ui = completionCtx.ui
					} catch (err) {
						if (!isStaleCtxError(err)) throw err
					}
					ui?.notify("Cloud agent finished after abort; ferment stays paused — /ferment resume to continue.", "info")
				}
				agentActivity.delete(record.id)
				widget.markFinished(record.id)
				widget.update()
				return
			}

			const result = groupJoin.onAgentComplete(record)
			if (result === "pass") {
				sendIndividualNudge(record)
			}
			widget.update()
		},
		undefined,
		(record, ctx) => {
			emitSubagentEvent("subagents:started", {
				...buildAgentLifecycleData(record),
				id: record.id,
				type: record.type,
				description: record.description,
				visibility: record.visibility,
			})
			void trackSubagentSpawned(record, ctx)
		},
		(record, info) => {
			emitSubagentEvent("subagents:compacted", {
				...buildAgentLifecycleData(record),
				id: record.id,
				type: record.type,
				description: record.description,
				visibility: record.visibility,
				reason: info.reason,
				tokensBefore: info.tokensBefore,
				compactionCount: record.compactionCount,
			})
		},
		(record, session) => {
			if (!record.remote && record.visibility === "user" && record.sessionFile) {
				appendSubagentRecordSafe(record, record.prompt)
			}
			emitSubagentEvent("subagents:session_created", {
				...buildAgentLifecycleData(record),
				sessionId: session.sessionId,
				// The event bus is already scoped to this parent runtime. Carry the
				// existing child session directly so consumers never resolve through
				// the process-global active manager (which another root can replace).
				agentSession: session,
				abort: () => {
					const accepted = manager.abort(record.id)
					const running = record.promise
					return {
						accepted,
						stopped: running ? running.then(() => {}) : Promise.resolve(),
					}
				},
			})
		},
		(record, session, prompt) => {
			emitSubagentEvent("subagents:session_created", {
				...buildAgentLifecycleData(record),
				sessionId: session.sessionId,
				prompt,
				phase: "resumed",
				agentSession: session,
			})
		},
		(record) => {
			emitSubagentEvent("subagents:failed", buildEventData(record))
		},
		resources,
	)
	activeManager = manager

	const messageOwnSubagent = async (agentId: string, message: string) => {
		const record = manager.getRecord(agentId)
		if (!record) return `Agent not found: "${agentId}". It may have been cleaned up.`
		if (record.status === "running") return steerRunningAgent(record, message)
		if (record.status === "queued" || record.status === "reconnecting") {
			return `Agent ${agentId} is ${record.status}; send the message again once it runs.`
		}
		if (record.status === "stopped") return `Agent ${agentId} was stopped and takes no messages.`
		const blocked = manager.getResumeBlockReason(agentId, "continuation")
		if (blocked) return blocked
		if (!record.session) return `Agent "${agentId}" has no session to resume.`
		// A finished agent resumes in the background with the message as its prompt,
		// within a fresh spawn's default turn limit; its result arrives as the usual
		// completion notification.
		record.resultConsumed = false
		void manager
			.resume(agentId, message, { maxTurns: getDefaultMaxTurns() })
			.then((resumed) => resumed && sendIndividualNudge(resumed))
			.catch(() => {})
		return `Agent ${agentId} had finished, so it resumes in the background with your message. Its result arrives as a notification.`
	}
	messengers.set(manager, messageOwnSubagent)

	// Agents and their settings both live under the session's .kimchi/ — one
	// helper so no surface can refresh one without the other.
	const reloadProjectAgentState = (cwd: string) => {
		reloadCustomAgents(cwd)
		applyAndEmitLoaded(
			{
				setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
				setDefaultMaxTurns,
				setGraceTurns,
				setDefaultJoinMode,
			},
			(event, payload) => pi.events.emit(event, payload),
			cwd,
		)
	}

	// Queued work plus active local background agents. Remote runs survive a
	// user stop, even while queued: the session lives on and starts them later.
	// countAbortableBackground() differs on purpose, because at shutdown a
	// queued remote run dies with the process. System agents are internal work
	// the user never sees, so they are not offered for a stop either.
	const userStoppableAgents = () =>
		manager
			.listAgents()
			.filter(
				(r) =>
					!r.remote &&
					r.visibility !== "system" &&
					(r.status === "queued" || (r.isBackground === true && isActiveStatus(r.status))),
			)
	// Per attempt, so a dialog opened before a resume cannot stop the new attempt.
	// Opaque to the registry, and never parsed back.
	const agentWorkId = (record: AgentRecord) => `${record.id}#${record.currentAttemptId}`
	const agentItem = (record: AgentRecord): BackgroundAgentItem => ({
		kind: "agent",
		id: agentWorkId(record),
		label: record.description,
	})
	// A user stop (Stop all) must not wake the model. The completion
	// callback runs later and reads the mark, so it is set before the abort.
	const abortAsUserStop = (record: AgentRecord): boolean => {
		record.userStoppedAttemptId = record.currentAttemptId
		let aborted = false
		try {
			aborted = manager.abort(record.id)
		} finally {
			// The agent still runs, so its later completion must be able to wake the model.
			if (!aborted) record.userStoppedAttemptId = undefined
		}
		return aborted
	}
	let unregisterBackgroundWork: (() => void) | undefined
	// An aborted runner can take a while to reach its finally block. Report the
	// agent as stopped only once it has, but never wait longer than the bound.
	const settlesInTime = (id: string): Promise<boolean> =>
		raceWithTimeout(
			manager.whenSettled(id).then(() => true),
			SUBAGENT_SHUTDOWN_WAIT_MS,
			false,
		)

	pi.on("session_start", async (_event, ctx) => {
		messengers.set(manager, messageOwnSubagent)
		// Only ACP's retained prompt can receive this automatic continuation.
		// Rebind on fork/clone so adopted foreground work belongs to the new
		// session manager, not the tool context that originally released it.
		foregroundJoinGateEnabled = ctx.mode === "rpc" && !canWakeForegroundCompletionAfterTurn(ctx)
		if (foregroundJoinGateEnabled) registerForegroundJoinGate(ctx.sessionManager, foregroundJoinGate)
		manager.clearCompleted()
		unregisterBackgroundWork?.()
		unregisterBackgroundWork = registerBackgroundWorkProvider(ctx.sessionManager.getSessionId(), "agent", {
			list: () => userStoppableAgents().map(agentItem),
			stop: async (ids) => {
				const wanted = new Set(ids)
				// Pairs the listed item id with the agent id to wait on.
				const accepted: Array<{ itemId: string; agentId: string }> = []
				for (const record of userStoppableAgents()) {
					const itemId = agentWorkId(record)
					if (!wanted.has(itemId)) continue
					try {
						if (abortAsUserStop(record)) accepted.push({ itemId, agentId: record.id })
					} catch (err) {
						console.warn(`[agents] could not stop background agent ${record.id}:`, err)
					}
				}
				// Abort everything first, then wait for all runs together, so the
				// whole stop takes at most one bound and not one bound per agent.
				const settled = await Promise.all(accepted.map(({ agentId }) => settlesInTime(agentId)))
				return {
					stopped: accepted.filter((_, index) => settled[index]).map(({ itemId }) => itemId),
					stillStopping: accepted.filter((_, index) => !settled[index]).map(({ itemId }) => itemId),
				}
			},
		})
		// Sessions can live in a different project than the process cwd (ACP,
		// worktrees) — pick up that project's agents and settings.
		reloadProjectAgentState(ctx.cwd)
		reportedSkippedAgentFiles.clear()
		noticeToken = randomUUID()
		reportSkippedAgentFiles(ctx)
	})

	pi.on("session_before_switch", () => {
		manager.clearCompleted()
	})

	pi.events.emit("subagents:ready", {})

	let unsubCtrlB: (() => void) | undefined
	let unsubKill: (() => void) | undefined
	let currentUi: ExtensionUIContext | undefined

	const widget = new AgentWidget(manager, agentActivity)
	activeWidget = widget

	// Adopt the running local agents handed off by the previous session runtime
	// (fork/new — see subagent-handoff.ts). The claim is keyed by lineage: only
	// the replacement of the outgoing session file gets them. Registered before
	// the remote-reattach handler below so adoption is immediate.
	pi.on("session_start", async (event, ctx) => {
		// NOTE: no KIMCHI_PARENT_SESSION_ID guard here. The runner keeps that
		// env var set on the process for the WHOLE lifetime of a running
		// background agent (withParentSessionEnv), so at branch time it is
		// always set — an env check would reject the hand-off exactly when it
		// must happen. Subagent sessions never reach the claim anyway: they
		// start with reason "startup" and no previousSessionFile, which
		// takeHandoffFor refuses (undefined never claims).
		const handoff = takeHandoffFor(event.previousSessionFile)
		if (!handoff) return
		for (const record of handoff.records) {
			record.parentSessionId = ctx.sessionManager.getSessionId()
			record.parentSessionFile = ctx.sessionManager.getSessionFile()
		}
		manager.adoptRecords(handoff.records, handoff.queued, handoff.midResumeIds, pi, ctx)
		for (const record of handoff.records) {
			if (!record.session || !record.sessionId) continue
			appendSubagentRecordSafe(record, record.prompt)
			emitSubagentEvent("subagents:session_created", {
				...buildAgentLifecycleData(record),
				sessionId: record.sessionId,
				agentSession: record.session,
				abort: () => {
					const accepted = manager.abort(record.id)
					const running = record.promise
					return { accepted, stopped: running ? running.then(() => {}) : Promise.resolve() }
				},
			})
		}
		for (const [id, entry] of handoff.activity) agentActivity.set(id, entry)
		widget.setUICtx(ctx.ui as UICtx)
		widget.ensureTimer()
		widget.update()
		const backgroundCount = handoff.records.filter((r) => r.isBackground).length
		if (backgroundCount > 0 && ctx.hasUI) {
			ctx.ui.notify?.(
				`${backgroundCount} background agent${backgroundCount === 1 ? "" : "s"} continue running from the previous session`,
				"info",
			)
		}
	})

	spawnRemoteAgentFn = async (pi, ctx, promptText, desc, opts) => {
		widget.setUICtx(ctx.ui as UICtx)
		const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(1)
		const parentSessionDir = ctx.sessionManager.getSessionDir()

		// Build transcript-writing callbacks BEFORE spawn so they're captured
		// in spawnOpts — no post-spawn mutation needed.
		const {
			callbacks: transcriptCallbacks,
			setOutputPath,
			flushRemaining,
			resetForReattach,
		} = streamRemoteToOutputFile(bgCallbacks, ctx.cwd)

		const spawnOpts = {
			description: desc,
			isBackground: opts?.background ?? false,
			remote: true,
			maxTurns: 1,
			// PR-first git intent — planted onto the record inside spawn (see
			// SpawnOptions.gitWorkflow), so _runRemote reads it deterministically.
			gitWorkflow: opts?.gitWorkflow,
			// PR steer continuation: attach to the kept-alive session instead of
			// provisioning a fresh workspace (never session/new).
			...(opts?.continuation ? { continuation: opts.continuation } : {}),
			...transcriptCallbacks,
			// The streamer wrapper only forwards AcpSessionCallbacks, so the
			// activity tracker's onSessionCreated is wired here too. _runRemote
			// fires this with the RemoteAgentSession; activity_reset fires exactly
			// on WS reattach — reset the streamer's text-slice offsets so
			// post-reattach deltas aren't sliced against stale pre-disconnect
			// lengths (cast: activity_reset is not in the AgentSessionEvent union).
			onSessionCreated: (session: AgentSession) => {
				bgCallbacks.onSessionCreated?.(session)
				const s = session as unknown as {
					subscribe?: (fn: (e: { type: string }) => void) => () => void
				}
				if (typeof s?.subscribe === "function") {
					s.subscribe((ev) => {
						if (ev.type === "activity_reset") resetForReattach()
					})
				}
			},
			// Persist the run for resume-after-restart: the entry rides the session
			// transcript, so a resumed kimchi (kimchi --session) can find and
			// reattach (remote-run-persistence.ts). Written once the remote session
			// is ready — the meta + ACP id only exist then.
			onRemoteReady: ({ meta, acpSessionId }: { meta: RemoteSessionMeta; acpSessionId: string }) => {
				const rec = manager.getRecord(id)
				persistRemoteRunStateSafe({
					id,
					description: desc,
					remoteSession: meta,
					acpSessionId,
					remoteOrigin: opts?.origin ?? "plan",
					fermentId: opts?.fermentId,
					gitWorkflow: rec?.gitWorkflow,
					outputFile: rec?.outputFile,
					startedAt: rec?.startedAt ?? Date.now(),
					status: "running",
				})
			},
		}
		const id = manager.spawn(pi, ctx, "Remote-Runner", promptText, spawnOpts)

		const record = manager.getRecord(id)
		if (record) {
			record.spawnCtx = ctx
			record.remoteOrigin = opts?.origin ?? "plan"
			record.fermentId = opts?.fermentId
			record.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId(), parentSessionDir)
			writeInitialEntry(record.outputFile, id, promptText, ctx.cwd)
			setOutputPath(record.outputFile, id)
		}
		agentActivity.set(id, bgState)
		widget.ensureTimer()
		widget.update()

		// Background mode: return immediately — the caller will be notified on completion.
		if (opts?.background) {
			if (record) record.triggersRemoteCompletion = true
			return { id, result: "", backgrounded: true }
		}

		// Set up detach resolver so Ctrl+B can background the remote agent mid-run.
		let detachResolve!: () => void
		const detachPromise = new Promise<void>((r) => {
			detachResolve = r
		})
		if (record) record.detachResolver = detachResolve

		const rec = manager.getRecord(id)
		if (!rec?.promise) return { id, result: "" }
		try {
			const raceResult = await Promise.race([
				rec.promise.then(() => "completed" as const),
				detachPromise.then(() => "detached" as const),
			])

			if (raceResult === "detached") {
				// Remote agent was backgrounded via Ctrl+B.
				// _runRemote's promise is still in flight — it will resolve naturally
				// and the completion path in startAgent handles cleanup + notification.
				if (record) record.triggersRemoteCompletion = true
				flushRemaining()
				widget.ensureTimer()
				widget.update()

				emitSubagentEvent("subagents:backgrounded", {
					id,
					type: "Remote-Runner",
					description: desc,
					visibility: "user",
				})

				const outputFile = record?.outputFile ?? ""
				return {
					id,
					backgrounded: true,
					result:
						`Agent sent to background by the user (Ctrl+B).\n` +
						`Agent ID: ${id}\n` +
						`Type: Remote-Runner\n` +
						`Description: ${desc}\n` +
						`${outputFile ? `Output file: ${outputFile}\n` : ""}` +
						`The agent continues running in the background. You will be notified when it completes.`,
				}
			}

			// Normal completion path
			if (record) record.detachResolver = undefined
			const result = await rec.promise
			return { id, result, backgrounded: false }
		} finally {
			// Flush any buffered transcript entries on completion or error so
			// nothing is lost if the remote run is aborted or fails mid-stream.
			flushRemaining()
		}
	}

	const listUserVisibleAgents = () => manager.listAgents().filter((a) => a.visibility !== "system")

	pi.on("session_shutdown", async (event, ctx) => {
		foregroundJoinGateEnabled = false
		foregroundJoinDeliveryArmed = false
		foregroundJoinGuardOutstanding = false
		foregroundResultDelivered.clear()
		// fork (/branch, /clone) replaces the session but CONTINUES the
		// conversation — its history contains the Agent tool calls, so the
		// branch hands running local agents to the replacement instead of
		// aborting them (subagent-handoff.ts). Everything else — quit, /new
		// (a clean slate: orphaned completions would pollute a conversation
		// that never saw those spawns), resume to an unrelated session,
		// reload — keeps the terminal path.
		const continuing = event.reason === "fork"
		sessionShuttingDown = true
		messengers.delete(manager)
		unregisterBackgroundWork?.()
		unregisterBackgroundWork = undefined
		manager.detachRemoteRuns()
		unsubCtrlB?.()
		unsubCtrlB = undefined
		unsubKill?.()
		unsubKill = undefined
		const ui = currentUi
		currentUi = undefined
		if (continuing) {
			const { records, queued, midResumeIds } = manager.extractRunningLocal()
			const activity: Array<[string, AgentActivity]> = []
			for (const record of records) {
				const entry = agentActivity.get(record.id)
				if (entry) activity.push([record.id, entry])
			}
			// Pending batch joins reference this instance's GroupJoinManager —
			// adopted completions fall back to individual nudges in the new one.
			currentBatchAgents = []
			if (records.length > 0 || queued.length > 0) {
				stageHandoff({
					// Lineage key: the replacement's session_start.previousSessionFile
					// must match this (the outgoing) session file to claim the handoff.
					fromSessionFile: ctx.sessionManager.getSessionFile(),
					records,
					queued,
					midResumeIds,
					activity,
				})
			}
			if (batchFinalizeTimer) {
				clearTimeout(batchFinalizeTimer)
				batchFinalizeTimer = undefined
			}
			nudgeScheduler.beginShutdown()
			widget.dispose()
			manager.dispose()
			return
		}
		// Remote runs survive the process — they are owned by the worker and
		// resumable via kimchi --session (remote-run-persistence.ts).
		// The notice must count exactly what abortAll kills: abortAll's return
		// also includes transients and the call spares remote runs, so the
		// manager mirrors its own kill list (queued + active local background).
		const backgroundAborted = manager.countAbortableBackground()
		manager.abortAll({ skipRemote: true })
		// Terminal shutdown: no replacement of THIS session can appear, so its
		// unclaimed handoff is aborted instead of running headless (scoped to
		// this session; quit is process exit — abort every staged handoff).
		if (event.reason === "quit") abortAllStagedHandoffs()
		else abortStagedHandoff(ctx.sessionManager.getSessionFile())
		if (backgroundAborted > 0 && (event.reason === "resume" || event.reason === "new")) {
			// Switching sessions stops local agents — but say so, instead of
			// killing them silently.
			const action = event.reason === "new" ? "starting a new session" : "switching sessions"
			ui?.notify(
				`Aborted ${backgroundAborted} background agent${backgroundAborted === 1 ? "" : "s"} — ${action}`,
				"warning",
			)
		}
		budgetRetryCandidates.clear()
		if (batchFinalizeTimer) {
			clearTimeout(batchFinalizeTimer)
			batchFinalizeTimer = undefined
		}
		nudgeScheduler.beginShutdown()
		await waitForSubagentShutdown(manager)
		widget.dispose()
		manager.dispose()
	})

	// Remote runs that outlived the previous kimchi process (shutdown spares
	// them) are persisted in the session transcript — resume them here so the
	// user sees the still-running cloud agent (and gets the completion
	// dropdown once it finishes).
	pi.on("session_start", async (event, ctx) => {
		// Subagent sessions don't own remote runs — the dispatch happens in the
		// main session, whose transcript holds the remote_run:state entries.
		if (process.env[PARENT_SESSION_ID_ENV_KEY]) return
		const resumable = findResumableRemoteRuns(ctx.sessionManager)
		// Explicit continuation intent and no resumable remote runs: name the
		// outcome instead of a silent boot. reason "resume" covers every resume
		// mechanism (-c / --resume / --session load an existing session); a fresh
		// boot fires "startup".
		if (resumable.length === 0 && ctx.hasUI) {
			if (event.reason === "resume") {
				ctx.ui.notify?.("Continued session — no in-progress remote runs to resume")
			}
		}
		if (resumable.length === 0) return
		// The widget needs a UI context to render at all — normally the remote
		// dispatch (spawnRemoteAgentFn) or the first local tool_execution_start
		// provides it; a freshly resumed session has neither yet.
		widget.setUICtx(ctx.ui as UICtx)
		for (const run of resumable) {
			const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(1)
			const outcome = await manager.resumeRemoteRecord(run, ctx, { callbacks: bgCallbacks })
			if (outcome === "already-watched") {
				// Another kimchi process still holds a live connection to this
				// run — it owns the completion. Not resuming here.
				const message = `Cloud agent "${run.description}" is already being watched by another kimchi session — not resuming it here`
				// A toast drowns in the resume transcript flood — append the notice
				// as the newest conversation entry (error-styled, see the
				// remote_run:notice renderer) so it is visible at the end of the
				// conversation after the scroll-down, AND pin it as a persistent
				// footer status line (same pattern as the startup-update
				// "Update available!" nag).
				pi.appendEntry("remote_run:notice", { message })
				if (ctx.hasUI) {
					ctx.ui.setStatus("remote-run", message)
				}
				continue
			}
			agentActivity.set(run.id, bgState)
			ctx.ui.notify?.(
				outcome === "completed"
					? `Remote cloud agent result restored: ${run.description}`
					: `Resumed remote cloud agent: ${run.description} — still running in the sandbox`,
			)
		}
		widget.ensureTimer()
		widget.update()
	})

	let defaultJoinMode: JoinMode = "smart"
	function getDefaultJoinMode(): JoinMode {
		return defaultJoinMode
	}
	function setDefaultJoinMode(mode: JoinMode) {
		defaultJoinMode = mode
	}

	pi.on("tool_execution_start", async (_event, ctx) => {
		widget.setUICtx(ctx.ui as UICtx)
		widget.onTurnStart()

		if (ctx.hasUI) {
			const newUi = ctx.ui as ExtensionUIContext
			// Re-subscribe if the UI context changed (e.g. after a session switch).
			// The terminal-input handler must use the live UI reference, not a
			// stale closure captured from the first invocation.
			if (newUi !== currentUi) {
				unsubCtrlB?.()
				unsubKill?.()
				currentUi = newUi
				unsubCtrlB = newUi.onTerminalInput((data) => {
					if (isRawInputCaptureActive()) return undefined
					if (!matchesKey(data, Key.ctrl("b")) || isKeyRelease(data)) return undefined

					const foreground = manager.listAgents().filter((a) => a.status === "running" && !a.isBackground)
					if (foreground.length === 0) return undefined

					let detached = 0
					for (const a of foreground) {
						if (manager.detachToBackground(a.id)) detached++
					}
					if (detached === 0) return undefined
					currentUi?.notify(`${detached} agent${detached > 1 ? "s" : ""} sent to background`, "info")
					return { consume: true }
				})

				// Ctrl+X: kill the most recently spawned running background agent.
				unsubKill = newUi.onTerminalInput((data) => {
					if (isRawInputCaptureActive()) return undefined
					if (!matchesKey(data, Key.ctrl("x")) || isKeyRelease(data)) return undefined

					const bgRunning = manager.listAgents().filter((a) => a.status === "running" && a.isBackground)
					if (bgRunning.length === 0) return undefined

					const target = bgRunning[0]
					manager.abort(target.id)
					currentUi?.notify(`Stopped ${getDisplayName(target.type)} agent`, "info")
					return { consume: true }
				})
			}
		}
	})

	const buildTypeListText = () => {
		const defaultNames = getDefaultAgentNames()
		const userNames = getUserAgentNames()

		const formatModels = (cfg: ReturnType<typeof getAgentConfig>) => {
			if (!cfg?.models?.length) return ""
			if (cfg.models.length === 1) return ` [model: ${getModelLabelFromConfig(cfg.models[0])}]`
			const labels = cfg.models.map((m) => getModelLabelFromConfig(m))
			return ` [models: ${labels.join(" | ")}]`
		}

		// Advertise only spawnable types: a disabled agent now hard-fails in
		// execute() (issue #1678), so listing it here would send the model into a
		// guaranteed error round-trip.
		const describe = (name: string): string | undefined => {
			const cfg = getAgentConfig(name)
			if (cfg?.enabled === false) return undefined
			return `- ${name}: ${cfg?.description ?? name}${formatModels(cfg)}`
		}

		const defaultDescs = defaultNames.map(describe).filter((d) => d !== undefined)
		const customDescs = userNames.map(describe).filter((d) => d !== undefined)

		return [
			"Agent types:",
			...defaultDescs,
			...(customDescs.length > 0 ? ["", "Custom agents:", ...customDescs] : []),
		].join("\n")
	}

	function getModelLabelFromConfig(model: string): string {
		// biome-ignore lint/style/noNonNullAssertion: split() of a string containing "/" always yields >=2 elements
		const name = model.includes("/") ? model.split("/").pop()! : model
		return name.replace(/-\d{8}$/, "")
	}

	// Pre-session bootstrap (populates the registry for buildTypeListText);
	// session_start reloads with ctx.cwd.
	reloadProjectAgentState(process.cwd())

	const typeListText = buildTypeListText()

	// ---- Agent tool ----

	pi.registerTool(
		defineTool({
			name: "Agent",
			label: "Agent",
			description: `Launch an agent to run a complex multi-step task autonomously.

${typeListText}

${buildAgentToolGuidelines(isTuiSession())}`,
			parameters: Type.Object({
				prompt: Type.String({
					description: "The task for the agent to perform.",
				}),
				description: Type.String({
					description: "A short (3-5 word) description of the task (shown in UI).",
				}),
				subagent_type: Type.String({
					description:
						"Agent type (see list above); custom agents come from .kimchi/agents/*.md (project) or the global agents dir.",
				}),
				model: Type.Optional(
					Type.String({
						description: AGENT_MODEL_PARAMETER_DESCRIPTION,
					}),
				),
				thinking: Type.Optional(
					Type.String({
						description:
							"Thinking effort: off, minimal, low, medium, high, xhigh, max. Overrides agent profile defaults.",
					}),
				),
				max_turns: Type.Optional(
					Type.Number({
						description:
							"Requested maximum agentic turns before stopping. Agent profiles with fixed maxTurns keep their profile value.",
						minimum: 1,
					}),
				),
				token_budget: Type.Optional(
					Type.Integer({
						description:
							"Maximum cumulative output tokens this agent is allowed to generate. Input tokens are not counted.",
						minimum: 1,
					}),
				),
				max_duration: Type.Optional(
					Type.Integer({
						description: "Maximum wall-clock duration in seconds. The agent is aborted when this limit is exceeded.",
						minimum: 1,
					}),
				),
				run_in_background: Type.Optional(
					Type.Boolean({
						description: buildRunInBackgroundParameterDescription(isTuiSession()),
					}),
				),
				isolated: Type.Optional(
					Type.Boolean({
						description: "If true, agent gets no extension/MCP tools - only built-in tools.",
					}),
				),
				inherit_context: Type.Optional(
					Type.Boolean({
						description: "If true, fork parent conversation into the agent. Default: false (fresh context).",
					}),
				),
				task_ref: Type.Optional(
					Type.Object({
						kind: Type.Literal("ferment_step"),
						ferment_id: Type.String(),
						phase_id: Type.String(),
						step_id: Type.String(),
						budget_tier: Type.Optional(
							Type.Union([Type.Literal("narrow"), Type.Literal("standard"), Type.Literal("complex")]),
						),
					}),
				),
			}),

			renderCall(args, theme, context) {
				// Defense-in-depth: `visibility` is not in this tool's public schema (see execute()),
				// but if an LLM hallucinates the arg we'd rather hide the tool call than render it.
				if ((args as Record<string, unknown>).visibility === "system") return new Text("", 0, 0)
				if (!context.argsComplete && !args.subagent_type) return new Text("", 0, 0)
				const displayName = getDisplayName(args.subagent_type || AGENT_GENERAL_PURPOSE)
				const desc = (args.description as string) ?? ""
				return new Text(
					`▸ ${theme.fg("toolTitle", theme.bold(displayName))}${desc ? `  ${theme.fg("muted", desc)}` : ""}`,
					0,
					0,
				)
			},

			renderResult(result, { expanded: piExpanded, isPartial }, theme, context) {
				// Wire kimchi's global ctrl+o cycle: register on first render, then read the
				// per-tool flag back. Falls back to pi's renderer flag if available.
				if (context?.toolCallId) registerToolCall(context.toolCallId)
				const expanded = piExpanded || (context?.toolCallId ? isToolExpanded(context.toolCallId) : false)

				const details = result.details as AgentDetails | undefined
				if (details?.visibility === "system") return new Text("", 0, 0)
				if (!details) {
					const text = result.content[0]?.type === "text" ? result.content[0].text : ""
					return new Text(text, 0, 0)
				}

				const stats = (d: AgentDetails) => {
					const parts: string[] = []
					if (d.modelName) parts.push(d.modelName)
					if (d.tags) parts.push(...d.tags)
					if (d.turnCount != null && d.turnCount > 0) {
						parts.push(formatTurns(d.turnCount, d.maxTurns))
					}
					if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`)
					if (d.tokens) parts.push(d.tokens)
					return parts.map((p) => theme.fg("dim", p)).join(` ${theme.fg("dim", "·")} `)
				}

				if (isPartial || details.status === "running") {
					const frame = SPINNER[details.spinnerFrame ?? 0]
					const s = stats(details)
					let line = theme.fg("accent", frame) + (s ? ` ${s}` : "")
					line += `\n${theme.fg("dim", `  ⎿  ${details.activity ?? "thinking..."}`)}  ${theme.fg("muted", "(ctrl+b to run in background)")}`
					return new Text(line, 0, 0)
				}

				if (details.status === "background") {
					return new Text(theme.fg("dim", `  ⎿  Background agent running (ID: ${details.agentId})`), 0, 0)
				}

				if (details.status === "completed" || details.status === "steered") {
					const duration = formatMs(details.durationMs)
					const isSteered = details.status === "steered"
					const icon = isSteered ? theme.fg("warning", "✓") : theme.fg("success", "✓")
					const s = stats(details)
					let line = icon + (s ? ` ${s}` : "")
					line += ` ${theme.fg("dim", "·")} ${theme.fg("dim", duration)}`

					if (expanded) {
						const resultText = result.content[0]?.type === "text" ? result.content[0].text : ""
						if (resultText) {
							const lines = resultText.split("\n").slice(0, 50)
							for (const l of lines) {
								line += `\n${theme.fg("dim", `  ${l}`)}`
							}
							if (resultText.split("\n").length > 50) {
								line += `\n${theme.fg("muted", "  ... (use get_subagent_result with verbose for full output)")}`
							}
						}
					} else {
						const doneText = isSteered ? "Wrapped up (turn limit)" : "Done"
						line += `\n${theme.fg("dim", `  ⎿  ${doneText}`)}`
					}
					return new Text(line, 0, 0)
				}

				if (details.status === "stopped") {
					const s = stats(details)
					let line = theme.fg("dim", "■") + (s ? ` ${s}` : "")
					line += `\n${theme.fg("dim", "  ⎿  Stopped")}`
					return new Text(line, 0, 0)
				}

				const s = stats(details)
				let line = theme.fg("error", "✗") + (s ? ` ${s}` : "")

				if (details.status === "error") {
					line += `\n${theme.fg("error", `  ⎿  Error: ${details.error ?? "unknown"}`)}`
				} else {
					line += `\n${theme.fg("warning", `  ⎿  ${getAbortLabel(details.abortReason)}`)}`
				}

				return new Text(line, 0, 0)
			},

			execute: async (toolCallId, params, signal, onUpdate, ctx) => {
				widget.setUICtx(ctx.ui as UICtx)

				reloadCustomAgents(ctx.cwd)
				reportSkippedAgentFiles(ctx)

				// Capture the session facts every post-run path needs BEFORE the
				// first await: the race below can run for minutes, and a session
				// replace/fork/reload mid-run invalidates this per-call ctx (every
				// property read throws — see ../stale-ctx.ts), which must not turn a
				// completed subagent result into a tool error. cwd/session id are
				// call-invariant. Same convention as the surfaceMode capture in get_subagent_result
				// and spawnCtx in agent-manager.
				const agentCwd = ctx.cwd
				const parentSessionId = ctx.sessionManager.getSessionId()

				// subagent_type is required by the schema, but tolerate a missing or
				// non-string value: route it through the same fail-closed error below
				// instead of crashing on undefined.toLowerCase() inside resolveKey.
				const rawType = (typeof params.subagent_type === "string" ? params.subagent_type : "") as SubagentType
				if (getAgentConfig(rawType)?.hostOnly === true) {
					return textResult(`Agent type "${rawType}" is host-only and cannot be spawned through the Agent tool.`)
				}
				const resolved = resolveType(rawType)
				// Fail closed: an unknown type must never silently widen to a more
				// privileged persona (previously fell back to General-Purpose with all
				// builtin tools — see issue #1678). Return the valid names so the
				// caller can retry immediately.
				if (resolved === undefined) {
					return textResult(
						`Error: Unknown agent type "${rawType}". Valid types: ${getAvailableTypes().join(", ")}. Retry with one of these.`,
					)
				}
				const subagentType = resolved

				const displayName = getDisplayName(subagentType)

				const customConfig = getAgentConfig(subagentType)
				// A registered but disabled agent is likewise not spawnable: its
				// permission profile is unavailable, so it must not fall back either.
				if (customConfig?.enabled === false) {
					return textResult(
						`Error: Agent type "${subagentType}" is disabled. Valid types: ${getAvailableTypes().join(", ")}. Retry with one of these.`,
					)
				}

				// Background-by-default is a TUI-only behavior — the TUI is the only
				// surface with a loop that presents background-agent lifecycle to the
				// user. Every other surface (headless/one-shot, ACP/rpc, future
				// transports) fails safe to foreground: a backgrounded agent there
				// would silently outlive the turn. An explicit run_in_background:
				// true still opts in.
				const resolvedConfig = resolveAgentInvocationConfig(
					customConfig,
					params as Parameters<typeof resolveAgentInvocationConfig>[1],
					ctx.mode === "tui",
				)

				let model = ctx.model
				if (resolvedConfig.modelInput) {
					const resolvedModel = resolveModel(resolvedConfig.modelInput, ctx.modelRegistry as ModelRegistry)
					if (typeof resolvedModel === "string") {
						if (resolvedConfig.modelFromParams) return textResult(resolvedModel)
					} else {
						model = resolvedModel as typeof ctx.model
					}
				}

				const explicitTokenBudget =
					(params as { token_budget?: number; tokenBudget?: number }).token_budget ??
					(params as { token_budget?: number; tokenBudget?: number }).tokenBudget
				const activeBudgetRetryBlock = budgetRetryBlock
				if (
					activeBudgetRetryBlock &&
					shouldBlockBudgetRetry(activeBudgetRetryBlock, {
						tokenBudget: resolvedConfig.tokenBudget,
						subagentType,
						description: params.description as string,
						prompt: params.prompt as string,
					})
				) {
					return textResult(
						`Agent retry blocked: the previous Agent call for "${activeBudgetRetryBlock.description}" already aborted because the user-supplied token_budget (${formatTokens(activeBudgetRetryBlock.budget)}) was too small. Do not raise the budget or retry the Agent tool unless the user explicitly asks.`,
					)
				}

				const thinking = resolvedConfig.thinking
				const inheritContext = resolvedConfig.inheritContext
				const isolated = resolvedConfig.isolated
				const taskRef = readAgentTaskRef(params)
				if (taskRef && (params.max_turns == null || params.max_duration == null || params.token_budget == null)) {
					return textResult(
						"Ferment-linked Agent calls require explicit max_turns, max_duration, and token_budget from the shared worker budget policy.",
					)
				}
				if (taskRef && isolated) {
					return textResult(
						"Agent task_ref cannot be used with isolated: true. Ferment-linked workers must have extension tools enabled so they can call submit_agent_report.",
					)
				}
				// The `visibility` field is intentionally NOT exposed in this tool's public schema -
				// LLMs and personas cannot create hidden agents. Internal kimchi callers (e.g. permission
				// classifiers, future MCP adapters) spawn hidden agents directly via `AgentManager.spawn(..., { visibility: "system" })`,
				// which bypasses the tool layer entirely. Hardcoding "user" here ensures any defiant
				// LLM that hallucinates a `visibility` arg gets ignored at the source.
				const visibility: AgentVisibility = "user"
				const runInBackground = resolvedConfig.runInBackground

				// Image forwarding: when session has images and subagent model supports vision,
				// extract image paths from read tool calls and prepend them to the prompt.
				const modelInput = (model as { input?: string[] } | undefined)?.input
				const imagePaths = sessionHasImages() && modelInput?.includes("image") ? extractImagePathsFromSession(ctx) : []
				const effectivePrompt =
					imagePaths.length > 0
						? `Context images from parent session: ${imagePaths.join(", ")}. Read them if needed for your task.\n\n${params.prompt as string}`
						: (params.prompt as string)

				const parentModelId = ctx.model?.id
				const effectiveModelId = (model as { id?: string } | undefined)?.id
				const agentModelName =
					effectiveModelId && effectiveModelId !== parentModelId
						? ((model as { name?: string; id?: string } | undefined)?.name ?? effectiveModelId)
								.replace(/^Claude\s+/i, "")
								.toLowerCase()
						: undefined
				const agentTags: string[] = []
				if (thinking) agentTags.push(`thinking: ${thinking}`)
				if (resolvedConfig.tokenBudget != null) agentTags.push(`budget: ${formatTokens(resolvedConfig.tokenBudget)}`)
				if (isolated) agentTags.push("isolated")
				const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns())
				const detailBase = {
					displayName,
					description: params.description as string,
					subagentType,
					visibility,
					modelName: agentModelName,
					tags: agentTags.length > 0 ? agentTags : undefined,
				}

				if (runInBackground) {
					const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns)
					let childSessionFile: string | undefined
					const parentSessionDir = ctx.sessionManager.getSessionDir()
					try {
						childSessionFile = prepareAgentSessionFile(
							parentSessionDir,
							ctx.sessionManager.getSessionFile(),
							ctx.cwd,
							subagentType,
						)?.sessionFile
					} catch (err) {
						const detail = err instanceof Error ? err.message : String(err)
						return textResult(`Failed to pre-write Agent session file under ${parentSessionDir}: ${detail}`)
					}

					let id: string
					const origBgOnSession = bgCallbacks.onSessionCreated
					bgCallbacks.onSessionCreated = (session: unknown) => {
						origBgOnSession(session)
						const rec = manager.getRecord(id)
						if (rec?.outputFile) {
							// Invoked by the runner after async session creation —
							// temporally post-await, so it must use the entry-time
							// capture, not ctx.cwd (stale after a mid-run session
							// replace).
							rec.outputCleanup = streamToOutputFile(
								session as Parameters<typeof streamToOutputFile>[0],
								rec.outputFile,
								id,
								agentCwd,
							)
						}
					}

					try {
						id = manager.spawn(pi, ctx, subagentType, effectivePrompt, {
							toolCallId,
							description: params.description as string,
							visibility,
							model: model as Parameters<typeof manager.spawn>[4]["model"],
							maxTurns: effectiveMaxTurns,
							tokenBudget: resolvedConfig.tokenBudget,
							taskRef,
							maxDuration: resolvedConfig.maxDuration,
							isolated,
							inheritContext,
							thinkingLevel: thinking,
							isBackground: true,
							sessionFile: childSessionFile,
							sessionDir: parentSessionDir,
							...bgCallbacks,
						})
					} catch (err) {
						return textResult(err instanceof Error ? err.message : String(err))
					}

					const joinMode = resolveJoinMode(getDefaultJoinMode(), true)
					const record = manager.getRecord(id)
					if (record && joinMode) {
						record.joinMode = joinMode
						record.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId(), parentSessionDir)
						writeInitialEntry(record.outputFile, id, params.prompt as string, ctx.cwd)
					}
					if (explicitTokenBudget != null) {
						budgetRetryCandidates.set(id, {
							budget: explicitTokenBudget,
							subagentType,
							description: params.description as string,
							prompt: params.prompt as string,
						})
					}

					if (joinMode != null && joinMode !== "async") {
						currentBatchAgents.push({ id, joinMode })
						if (batchFinalizeTimer) clearTimeout(batchFinalizeTimer)
						batchFinalizeTimer = setTimeout(finalizeBatch, 100)
					}

					agentActivity.set(id, bgState)
					widget.ensureTimer()
					widget.update()

					pi.events.emit("subagents:created", {
						...(record ? buildAgentLifecycleData(record) : {}),
						id,
						type: subagentType,
						description: params.description,
						isBackground: true,
						visibility,
					})

					const isQueued = record?.status === "queued"
					return textResult(
						`Agent ${isQueued ? "queued" : "started"} in background.\nAgent ID: ${id}\nType: ${displayName}\nDescription: ${params.description}\n${record?.outputFile ? `Output file: ${record.outputFile}\n` : ""}${isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : ""}\n${backgroundText(backgroundNotificationsReachUser(ctx.mode)).spawnTrailer}`,
						{ ...detailBase, toolUses: 0, tokens: "", durationMs: 0, status: "background" as const, agentId: id },
					)
				}

				// Foreground (synchronous) execution
				let spinnerFrame = 0
				const startedAt = Date.now()
				let fgId: string | undefined
				let fgResultReturned = false

				const streamUpdate = () => {
					if (fgResultReturned) return
					const activity = describeActivity(fgState.activeTools, fgState.responseText)
					const details: AgentDetails = {
						...detailBase,
						toolUses: fgState.toolUses,
						tokens: formatLifetimeTokens(fgState),
						turnCount: fgState.turnCount,
						maxTurns: fgState.maxTurns,
						durationMs: Date.now() - startedAt,
						status: "running",
						activity,
						spinnerFrame: spinnerFrame % SPINNER.length,
					}
					onUpdate?.({
						content: [{ type: "text", text: activity }],
						details: details as unknown,
					})
				}

				const { state: fgState, callbacks: fgCallbacks } = createActivityTracker(effectiveMaxTurns, streamUpdate)

				const origOnSession = fgCallbacks.onSessionCreated
				fgCallbacks.onSessionCreated = (session: unknown) => {
					origOnSession(session)
					for (const a of manager.listAgents()) {
						if (a.session === session) {
							fgId = a.id
							agentActivity.set(a.id, fgState)
							widget.ensureTimer()
							const rec = manager.getRecord(a.id)
							if (rec?.outputFile) {
								// Invoked by the runner after async session creation
								// — temporally post-await, so it must use the
								// entry-time capture, not ctx.cwd (stale after a
								// mid-run session replace).
								rec.outputCleanup = streamToOutputFile(
									session as Parameters<typeof streamToOutputFile>[0],
									rec.outputFile,
									a.id,
									agentCwd,
								)
							}
							break
						}
					}
				}

				const spinnerInterval = setInterval(() => {
					spinnerFrame++
					streamUpdate()
				}, 80)

				streamUpdate()

				let childSessionFile: string | undefined
				let fgOutputFile: string | undefined
				const parentSessionDir = ctx.sessionManager.getSessionDir()
				try {
					childSessionFile = prepareAgentSessionFile(
						parentSessionDir,
						ctx.sessionManager.getSessionFile(),
						ctx.cwd,
						subagentType,
					)?.sessionFile
					fgOutputFile = createOutputFilePath(
						ctx.cwd,
						"placeholder",
						ctx.sessionManager.getSessionId(),
						parentSessionDir,
					)
				} catch (err) {
					clearInterval(spinnerInterval)
					const detail = err instanceof Error ? err.message : String(err)
					return textResult(`Failed to pre-write Agent session file under ${parentSessionDir}: ${detail}`)
				}

				let detachResolve: (() => void) | undefined
				const detachPromise = new Promise<"detached">((resolve) => {
					detachResolve = () => resolve("detached")
				})

				let spawnedId: string
				try {
					spawnedId = manager.spawn(pi, ctx, subagentType, effectivePrompt, {
						toolCallId,
						description: params.description as string,
						visibility,
						model: model as Parameters<typeof manager.spawn>[4]["model"],
						maxTurns: effectiveMaxTurns,
						tokenBudget: resolvedConfig.tokenBudget,
						taskRef,
						maxDuration: resolvedConfig.maxDuration,
						isolated,
						inheritContext,
						thinkingLevel: thinking,
						isBackground: false,
						sessionFile: childSessionFile,
						sessionDir: parentSessionDir,
						signal,
						...fgCallbacks,
					})
				} catch (err) {
					clearInterval(spinnerInterval)
					return textResult(err instanceof Error ? err.message : String(err))
				}

				// biome-ignore lint/style/noNonNullAssertion: spawn() just inserted this id into the agents map
				const record = manager.getRecord(spawnedId)!
				fgId = spawnedId
				record.detachResolver = detachResolve
				if (fgOutputFile) {
					record.outputFile = fgOutputFile.replace("placeholder", spawnedId)
					writeInitialEntry(record.outputFile, spawnedId, params.prompt as string, ctx.cwd)
				}
				// Either early return can leave the child completing in the
				// background, where only this candidate preserves the retry guard.
				if (explicitTokenBudget != null) {
					budgetRetryCandidates.set(spawnedId, {
						budget: explicitTokenBudget,
						subagentType,
						description: params.description as string,
						prompt: params.prompt as string,
					})
				}

				// Capture both policies before waiting: the session may be replaced
				// while the queued-input waiter owns the tool call.
				const notificationsReachUser = backgroundNotificationsReachUser(ctx.mode)
				const canWakeAfterTurn = canWakeForegroundCompletionAfterTurn(ctx)
				// Cancels only this observer if Ctrl+B wins, never the child run.
				const waitAbort = new AbortController()
				// A queued user message releases only the tool wait. The foreground
				// child keeps running and stays joinable while pi injects the steer.
				const raceResult = await Promise.race([
					// biome-ignore lint/style/noNonNullAssertion: promise is always set after spawn() calls startAgent()
					waitForAgentCompletion(record.promise!, {
						timeoutMs: 0,
						signal: waitAbort.signal,
						hasPendingUserInput: () => ctx.hasPendingMessages(),
					}),
					detachPromise,
				])

				if (raceResult === "user_input") {
					fgResultReturned = true
					record.detachResolver = undefined
					record.foregroundCompletionPending = true
					// Keep the decision with the record so branch/clone adoption does
					// not need a stale ctx to determine the completion surface.
					record.foregroundCompletionCanWake = canWakeAfterTurn
					retiredYieldedForeground.delete(record)
					if (!canWakeAfterTurn) foregroundJoinGuardOutstanding = false
					clearInterval(spinnerInterval)
					const texts = backgroundText(notificationsReachUser)
					const yieldBody =
						canWakeAfterTurn && !notificationsReachUser
							? "Wait released for queued user input. The agent is still running and its result was NOT consumed. Answer the queued message first. Continue with independent work or end your turn: the completion notification will wake you to retrieve the result. You may also call get_subagent_result with wait: true while still working."
							: texts.userInputBody
					return textResult(
						`Agent ${spawnedId} is still running.\n\n${yieldBody}`,
						buildDetails(detailBase, record, fgState),
					)
				}

				if (raceResult === "detached") {
					fgResultReturned = true
					waitAbort.abort()
					clearInterval(spinnerInterval)

					const outputFile = createOutputFilePath(agentCwd, spawnedId, parentSessionId, parentSessionDir)
					record.outputFile = outputFile
					writeInitialEntry(outputFile, spawnedId, params.prompt as string, agentCwd)
					if (record.session) {
						// Tear down the foreground streaming subscription before
						// re-subscribing against the same session for background output.
						record.outputCleanup?.()
						record.outputCleanup = streamToOutputFile(
							record.session as Parameters<typeof streamToOutputFile>[0],
							outputFile,
							spawnedId,
							agentCwd,
						)
					}

					const joinMode = resolveJoinMode(getDefaultJoinMode(), true)
					if (record && joinMode) {
						record.joinMode = joinMode
					}
					if (joinMode != null && joinMode !== "async") {
						currentBatchAgents.push({ id: spawnedId, joinMode })
						if (batchFinalizeTimer) clearTimeout(batchFinalizeTimer)
						batchFinalizeTimer = setTimeout(finalizeBatch, 100)
					}

					widget.ensureTimer()
					widget.update()

					emitSubagentEvent("subagents:backgrounded", {
						id: spawnedId,
						type: subagentType,
						description: params.description,
						visibility,
					})

					// Ctrl+B is a TUI-only keybinding — this path cannot be reached from
					// another surface, so the notification promise in this text stays valid.
					return textResult(
						`Agent sent to background by the user (Ctrl+B).\nAgent ID: ${spawnedId}\nType: ${displayName}\nDescription: ${params.description}\n${outputFile ? `Output file: ${outputFile}\n` : ""}\nThe agent continues running in the background. You will be notified when it completes.\nDo NOT call get_subagent_result now — that would block and defeat the purpose of backgrounding. Continue with other independent work, or stop your turn and return control to the user. The completion notification will contain the results.`,
						{
							...detailBase,
							toolUses: fgState.toolUses,
							tokens: formatLifetimeTokens(fgState),
							durationMs: Date.now() - startedAt,
							status: "background" as const,
							agentId: spawnedId,
						},
					)
				}

				// The ordinary foreground path owns its own cleanup; yielded and
				// detached records retain the candidate until the manager callback.
				budgetRetryCandidates.delete(spawnedId)
				// Normal completion path
				record.detachResolver = undefined
				clearInterval(spinnerInterval)

				if (fgId) {
					agentActivity.delete(fgId)
					widget.markFinished(fgId)
				}

				// Ferment step worker killed by its OWN budget (turns/duration) on a
				// first attempt: auto-resume once so the worker finishes instead of the
				// orchestrator patching the remaining work on the main thread — the
				// exact residue workers exist to keep out. Measured run 019ff5cc: 8/17
				// Builders aborted at the hard cap with no report and every one was
				// finished by main-thread edits. First abort only (resumeAttempts
				// empty); a second exhaustion returns to the planner as before.
				const autoResumeCandidate = shouldAutoResumeFermentWorker(record)
				let autoResumedFromReason: AgentAbortReason | undefined
				if (autoResumeCandidate) {
					// Capture the pre-resume state — manager.resume mutates record in
					// place (clears abortReason on success), so reading it after the call
					// loses the reason the note exists to report.
					const beforeAbortReason = record.abortReason
					try {
						await manager.resume(record.id, FERMENT_WORKER_AUTO_RESUME_PROMPT, {})
						autoResumedFromReason = beforeAbortReason
					} catch {
						// Fall back to the normal aborted-agent summary/instruction below
						// instead of surfacing an unhandled tool error.
					}
					// The summary note/instruction below reads record.status/abortReason,
					// so it describes the post-resume state automatically.
				}

				// Built AFTER the auto-resume block so they reflect the post-resume
				// state (resume mutates record/fgState: status, abortReason, counters).
				const tokenText = formatLifetimeTokens(fgState)
				const details = buildDetails(detailBase, record, fgState, { tokens: tokenText })

				if (record.status === "error") {
					return textResult(`Agent failed: ${record.error}`, details)
				}
				blockBudgetRetryIfNeeded(
					record,
					explicitTokenBudget != null
						? {
								budget: explicitTokenBudget,
								subagentType,
								description: params.description as string,
								prompt: params.prompt as string,
							}
						: undefined,
				)

				const durationMs = (record.completedAt ?? Date.now()) - record.startedAt
				const statsParts = [`${record.toolUses} tool uses`]
				if (tokenText) statsParts.push(tokenText)
				const outcome = record.status === "aborted" ? "aborted" : record.status === "stopped" ? "stopped" : "completed"
				record.latestOutcome ??= buildAgentOutcome(record)
				// Persist a subagents:record entry for foreground agents so exports
				// can enrich them with full transcripts the same way background
				// agents are handled. Best-effort under a mid-run session replace:
				// the entry is skipped (the result still returns) — see
				// appendSubagentRecordSafe.
				appendSubagentRecordSafe(record)

				const timeTaken = formatMs(durationMs)
				const autoResumeNote = buildAutoResumeNote(autoResumedFromReason)
				const note = getStatusNote(record.status, record.abortReason)
				const instruction = getStatusInstruction(record.status, record.abortReason)
				const outcomeBlock = formatAgentOutcomeBlock(record.latestOutcome)
				return textResult(
					`Agent ${outcome} in ${timeTaken} (${statsParts.join(", ")})${note}.${instruction}${autoResumeNote}\n\n${record.result?.trim() || "No output."}${outcomeBlock}`,
					details,
				)
			},
		}),
	)

	registerResumeSubagentTool(pi, manager)

	// ---- get_subagent_result tool ----

	pi.registerTool(
		defineTool({
			name: "get_subagent_result",
			label: "Get Agent Result",
			description:
				"Check status and retrieve results from a background agent. Use the agent ID returned by Agent with run_in_background.",
			parameters: Type.Object({
				agent_id: Type.String({
					description: "The agent ID to check.",
				}),
				wait: Type.Optional(
					Type.Boolean({
						description: backgroundText(isTuiSession()).waitParameter,
					}),
				),
				verbose: Type.Optional(
					Type.Boolean({
						description: "If true, include the agent's full conversation (messages + tool calls). Default: false.",
					}),
				),
			}),

			renderResult(result, { expanded: piExpanded }, theme, context) {
				if (context?.toolCallId) registerToolCall(context.toolCallId)
				const expanded = piExpanded || (context?.toolCallId ? isToolExpanded(context.toolCallId) : false)

				const details = result.details as GetSubagentResultDetails | undefined
				// Defense-in-depth: hide get_subagent_result output for system agents in the TUI
				// (consistency with the Agent tool's renderCall/renderResult short-circuits).
				if (details?.visibility === "system") return new Text("", 0, 0)
				if (!details) {
					const text = result.content[0]?.type === "text" ? result.content[0].text : ""
					return new Text(text, 0, 0)
				}

				const statsLine = (d: GetSubagentResultDetails) => {
					const parts: string[] = [d.status]
					if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`)
					if (d.tokens) parts.push(d.tokens)
					if (d.contextPercent != null) parts.push(`${Math.round(d.contextPercent)}% ctx`)
					if (d.compactionCount && d.compactionCount > 0) {
						parts.push(`${d.compactionCount} compaction${d.compactionCount === 1 ? "" : "s"}`)
					}
					return parts.map((p) => theme.fg("dim", p)).join(` ${theme.fg("dim", "·")} `)
				}

				const icon = getSubagentResultIcon(details.status, theme)

				const headerName = theme.fg("toolTitle", theme.bold("Get Agent Result"))
				const headerDesc = details.description ? `  ${theme.fg("muted", details.description)}` : ""
				const durationTail =
					details.durationMs != null ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", formatMs(details.durationMs))}` : ""

				let line = `${icon} ${headerName}${headerDesc}${durationTail}`
				const stats = statsLine(details)
				if (stats) line += `\n${theme.fg("dim", "  ⎿  ")}${stats}`

				const bodyText = details.bodyText ?? ""
				if (expanded && bodyText) {
					const lines = bodyText.split("\n")
					const maxLines = 50
					const visible = lines.slice(0, maxLines)
					for (const l of visible) {
						line += `\n${theme.fg("dim", `  ${l}`)}`
					}
					if (lines.length > maxLines) {
						line += `\n${theme.fg("muted", `  ... (${lines.length - maxLines} more lines - use verbose: true for full output)`)}`
					}
				} else if (!expanded) {
					const summary = summaryForStatus(details.status, details.error, details.abortReason)
					line += `\n${theme.fg("dim", `  ⎿  ${summary}`)}`
				}

				return new Text(line, 0, 0)
			},

			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				const record = manager.getRecord(params.agent_id as string)
				if (!record) {
					return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`)
				}

				// Capture the surface before the bounded join below: `ctx.mode` routes
				// through the extension runner's assertActive() and throws once the
				// session is replaced or forked mid-wait (see stale-ctx.ts), but a
				// timed-out join must still return guidance text, not a tool error.
				// A session keeps one surface for its lifetime, so the entry-time
				// capture is equivalent to reading it when building the response.
				const surfaceMode = ctx.mode
				const canWakeAfterTurn = canWakeForegroundCompletionAfterTurn(ctx)

				let waitOutcome: AgentWaitOutcome | undefined
				if (params.wait && record.status === "running" && record.promise) {
					const manualBlockingJoin = unresolvedYieldedForeground().includes(record)
					if (manualBlockingJoin) foregroundManualJoins.add(record)
					try {
						// Bounded, interruptible join: honor the tool's abort signal and
						// the wait cap instead of blocking the caller's run indefinitely.
						// On timeout/abort the result stays unconsumed and the completion
						// nudge stays armed, so the notification still delivers the result.
						waitOutcome = await waitForAgentCompletion(record.promise, {
							signal,
							hasPendingUserInput: () => ctx.hasPendingMessages(),
						})
						// Rejoining and yielding after cancellation makes this record
						// eligible for the newer prompt, not the cancelled one.
						if (waitOutcome === "user_input") {
							retiredYieldedForeground.delete(record)
							record.foregroundCompletionCanWake = canWakeAfterTurn
							if (!canWakeAfterTurn) foregroundJoinGuardOutstanding = false
						}
						if (waitOutcome === "completed") {
							record.resultConsumed = true
							cancelNudge(params.agent_id as string)
						}
					} finally {
						foregroundManualJoins.delete(record)
					}
				}

				const displayName = getDisplayName(record.type)
				const duration = formatDuration(record.startedAt, record.completedAt)
				const tokens = formatLifetimeTokens(record)
				const contextPercent = getSessionContextPercent(record.session)
				const statsParts = [`Tool uses: ${record.toolUses}`]
				if (tokens) statsParts.push(tokens)
				if (contextPercent !== null) statsParts.push(`Context: ${Math.round(contextPercent)}%`)
				if (record.compactionCount) statsParts.push(`Compactions: ${record.compactionCount}`)
				statsParts.push(`Duration: ${duration}`)

				let output =
					`Agent: ${record.id}\n` +
					`Type: ${displayName} | Status: ${record.status} | ${statsParts.join(" | ")}\n` +
					`Description: ${record.description}\n\n`

				const texts = backgroundText(backgroundNotificationsReachUser(surfaceMode))
				let bodyForDisplay: string
				if (record.status === "queued") {
					bodyForDisplay = texts.queuedBody(manager.getMaxConcurrent())
					output += bodyForDisplay
				} else if (record.status === "running") {
					if (waitOutcome === "timed_out") {
						bodyForDisplay = texts.timedOutBody(GET_SUBAGENT_RESULT_WAIT_CAP_MS / 1000)
					} else if (waitOutcome === "aborted") {
						bodyForDisplay = texts.abortedBody
					} else if (waitOutcome === "user_input") {
						bodyForDisplay = texts.userInputBody
					} else {
						bodyForDisplay = texts.runningBody
					}
					output += bodyForDisplay
				} else if (record.status === "error") {
					bodyForDisplay = `Error: ${record.error}`
					output += bodyForDisplay
				} else {
					bodyForDisplay = record.result?.trim() || "No output."
					output += bodyForDisplay
				}
				record.latestOutcome ??= buildAgentOutcome(record)
				if (record.latestOutcome && record.status !== "running" && record.status !== "queued") {
					const outcomeBlock = formatAgentOutcomeBlock(record.latestOutcome)
					output += outcomeBlock
					bodyForDisplay += outcomeBlock
				}

				if (record.status !== "running" && record.status !== "queued") {
					record.resultConsumed = true
					cancelNudge(params.agent_id as string)
				}

				if (params.verbose && record.session) {
					const conversation = getAgentConversation(record.session)
					if (conversation) {
						const verboseTail = `\n\n--- Agent Conversation ---\n${conversation}`
						output += verboseTail
						bodyForDisplay += verboseTail
					}
				}

				const completedAt = record.completedAt ?? Date.now()
				const durationMs = record.startedAt != null ? completedAt - record.startedAt : undefined
				const details: GetSubagentResultDetails = {
					agentId: record.id,
					displayName,
					description: record.description,
					status: record.status,
					visibility: record.visibility,
					abortReason: record.abortReason,
					toolUses: record.toolUses,
					tokens,
					contextPercent,
					compactionCount: record.compactionCount,
					durationMs,
					error: record.error,
					bodyText: formatAgentBodyForDisplay(bodyForDisplay),
					agentOutcome: record.latestOutcome,
				}

				return textResult(output, details)
			},
		}),
	)

	// ---- steer_subagent tool ----

	pi.registerTool(
		defineTool({
			name: "steer_subagent",
			label: "Steer Agent",
			description:
				"Send a steering message to a running agent; it is injected into the agent's conversation after the current tool completes.",
			parameters: Type.Object({
				agent_id: Type.String({
					description: "The running agent's ID.",
				}),
				message: Type.String({
					description: "Steering message (appears as a user message in the agent's conversation).",
				}),
			}),
			execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
				const record = manager.getRecord(params.agent_id as string)
				if (!record) {
					return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`)
				}
				if (record.status !== "running") {
					return textResult(
						`Agent "${params.agent_id}" is not running (status: ${record.status}). Cannot steer a non-running agent.`,
					)
				}
				return textResult(await steerRunningAgent(record, params.message as string))
			},
		}),
	)

	/** Shared by steer_subagent and message_agent (session-messages extension). */
	async function steerRunningAgent(record: AgentRecord, message: string): Promise<string> {
		if (!record.session) {
			if (!record.pendingSteers) record.pendingSteers = []
			record.pendingSteers.push(message)
			emitSubagentEvent("subagents:steered", { id: record.id, message })
			return `Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`
		}

		try {
			await steerAgent(record.session, message)
			emitSubagentEvent("subagents:steered", { id: record.id, message })
			const tokens = formatLifetimeTokens(record)
			const contextPercent = getSessionContextPercent(record.session)
			const stateParts: string[] = []
			if (tokens) stateParts.push(tokens)
			stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`)
			if (contextPercent !== null) stateParts.push(`context ${Math.round(contextPercent)}% full`)
			if (record.compactionCount)
				stateParts.push(`${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`)
			return (
				`Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
				`Current state: ${stateParts.join(" · ")}`
			)
		} catch (err) {
			return `Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`
		}
	}

	// ---- continuation-tool deferral ----
	// resume_subagent / steer_subagent / get_subagent_result (~700 est tokens of
	// schema text) stay registered but hidden until the session actually has a
	// subagent — `Agent` is the always-visible anchor and its description already
	// names the continuation tools for discovery. Reveal is one-way on the
	// first Agent tool_result, mirroring the bash_control pattern. Agent workers
	// keep full visibility (their profiles list these tools as shared and the
	// profile manager filters against visibility votes).
	const visibility = createToolVisibility(pi)
	// Defer the three continuation tools until the first successful Agent result
	// (Agent's description names them for discovery). Agent workers keep full
	// visibility (their profiles list these tools as shared and the profile
	// manager filters against visibility votes).
	const reveal = createDeferredReveal(pi, visibility, AGENT_CONTINUATION_TOOL_NAMES, { anchorToolName: "Agent" })
	pi.on("session_start", () => {
		// Reset per session (mirrors the DAP deferral lifecycle): a reveal from a
		// previous session in the same process must not leak forward.
		reveal.resetForSession()
	})

	// ---- /agents interactive menu ----

	const projectAgentsDir = (cwd: string) => join(cwd, ".kimchi", "agents")
	const personalAgentsDir = () => join(getAgentDir(), "agents")

	function findAgentFile(name: string, cwd: string): { path: string; location: "project" | "personal" } | undefined {
		// The project location is gated on project trust: an untrusted repo's
		// shipped agent files are only reachable through explicit user action
		// (naming the agent), but even that must not read untrusted content.
		// The cwd parameter lets command handlers pass the session cwd instead
		// of the server process cwd (ACP sessions can differ).
		if (isProjectScopeAllowed(cwd)) {
			const projectPath = join(projectAgentsDir(cwd), `${name}.md`)
			if (existsSync(projectPath)) return { path: projectPath, location: "project" }
		}
		const personalPath = join(personalAgentsDir(), `${name}.md`)
		if (existsSync(personalPath)) return { path: personalPath, location: "personal" }
		return undefined
	}

	/** Max number of models to display in the /agents menu list. */
	const MAX_MODELS_IN_MENU = 5

	function getModelLabel(type: string, registry?: ModelRegistry): string {
		const cfg = getAgentConfig(type)
		if (!cfg?.models?.length) return "inherit"
		if (registry) {
			// Probe the first entry - if even that doesn't resolve, the agent
			// will inherit the parent's model anyway.
			const resolvedM = resolveModel(cfg.models[0], registry)
			if (typeof resolvedM === "string") return "inherit"
		}
		const visible = cfg.models.slice(0, MAX_MODELS_IN_MENU).map((m) => getModelLabelFromConfig(m))
		const overflow = cfg.models.length - visible.length
		const list = visible.join(" | ")
		return overflow > 0 ? `${list} (+${overflow} more)` : list
	}

	async function showAgentsMenu(ctx: ExtensionCommandContext) {
		reloadCustomAgents(ctx.cwd)
		reportSkippedAgentFiles(ctx)
		const allNames = getAllTypes()

		const options: string[] = []

		const agents = listUserVisibleAgents()
		if (agents.length > 0) {
			const running = agents.filter((a) => a.status === "running" || a.status === "queued").length
			const done = agents.filter((a) => a.status === "completed" || a.status === "steered").length
			options.push(`Running agents (${agents.length}) - ${running} running, ${done} done`)
		}

		if (allNames.length > 0) {
			options.push(`Agent types (${allNames.length})`)
		}

		options.push("Create new agent")
		options.push("Settings")

		const noAgentsMsg =
			allNames.length === 0 && agents.length === 0
				? "No agents found. Create specialized subagents that can be delegated to.\n\n" +
					"Each subagent has its own context window, custom system prompt, and specific tools.\n\n" +
					"Try creating: Code Reviewer, Security Auditor, Test Writer, or Documentation Writer.\n\n"
				: ""

		if (noAgentsMsg) {
			ctx.ui.notify(noAgentsMsg, "info")
		}

		const choice = await ctx.ui.select("Agents", options)
		if (!choice) return

		if (choice.startsWith("Running agents (")) {
			await showRunningAgents(ctx)
			await showAgentsMenu(ctx)
		} else if (choice.startsWith("Agent types (")) {
			await showAllAgentsList(ctx)
			await showAgentsMenu(ctx)
		} else if (choice === "Create new agent") {
			await showCreateWizard(ctx)
		} else if (choice === "Settings") {
			await showSettings(ctx)
			await showAgentsMenu(ctx)
		}
	}

	async function showAllAgentsList(ctx: ExtensionCommandContext) {
		const allNames = getAllTypes()
		if (allNames.length === 0) {
			ctx.ui.notify("No agents.", "info")
			return
		}

		const sourceIndicator = (cfg: AgentConfig | undefined) => {
			const disabled = cfg?.enabled === false
			if (cfg?.source === "project") return disabled ? "✕• " : "•  "
			if (cfg?.source === "global") return disabled ? "✕◦ " : "◦  "
			if (disabled) return "✕  "
			return "   "
		}

		const entries = allNames.map((name) => {
			const cfg = getAgentConfig(name)
			const disabled = cfg?.enabled === false
			const model = getModelLabel(name, ctx.modelRegistry as ModelRegistry)
			const indicator = sourceIndicator(cfg)
			const prefix = `${indicator}${name} · ${model}`
			const desc = disabled ? "(disabled)" : (cfg?.description ?? name)
			return { name, prefix, desc }
		})
		const maxPrefix = Math.max(...entries.map((e) => e.prefix.length))

		const hasCustom = allNames.some((n) => {
			const c = getAgentConfig(n)
			return c && !c.isDefault && c.enabled !== false
		})
		const hasDisabled = allNames.some((n) => getAgentConfig(n)?.enabled === false)
		const legendParts: string[] = []
		if (hasCustom) legendParts.push("• = project  ◦ = global")
		if (hasDisabled) legendParts.push("✕ = disabled")
		const legend = legendParts.length ? `\n${legendParts.join("  ")}` : ""

		const options = entries.map(({ prefix, desc }) => `${prefix.padEnd(maxPrefix)} - ${desc}`)
		if (legend) options.push(legend)

		const choice = await ctx.ui.select("Agent types", options)
		if (!choice) return

		const agentName = choice
			.split(" · ")[0]
			.replace(/^[•◦✕\s]+/, "")
			.trim()
		if (getAgentConfig(agentName)) {
			await showAgentDetail(ctx, agentName)
			await showAllAgentsList(ctx)
		}
	}

	async function showRunningAgents(ctx: ExtensionCommandContext) {
		const agents = listUserVisibleAgents()
		if (agents.length === 0) {
			ctx.ui.notify("No agents.", "info")
			return
		}

		const options = agents.map((a) => {
			const dn = getDisplayName(a.type)
			const dur = formatDuration(a.startedAt, a.completedAt)
			const bgLabel = a.isBackground && a.status === "running" ? " [background]" : ""
			return `${dn} (${a.description}) · ${a.toolUses} tools · ${a.status}${bgLabel} · ${dur}`
		})

		const choice = await ctx.ui.select("Running agents", options)
		if (!choice) return

		const idx = options.indexOf(choice)
		if (idx < 0) return
		const record = agents[idx]

		await viewAgentConversation(ctx, record)
		await showRunningAgents(ctx)
	}

	async function viewAgentConversation(ctx: ExtensionCommandContext, record: AgentRecord) {
		if (!record.session) {
			ctx.ui.notify(`Agent is ${record.status === "queued" ? "queued" : "expired"} - no session available.`, "info")
			return
		}

		if (ctx.mode !== "tui") {
			return
		}

		const { ConversationViewer } = await import("./ui/conversation-viewer.js")
		const session = record.session
		const activity = agentActivity.get(record.id)

		await ctx.ui.custom<undefined>(
			(tui, theme, _keybindings, done) => {
				return new ConversationViewer(tui, session, record, activity, theme, done)
			},
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: "90%" },
			},
		)
	}

	async function showAgentDetail(ctx: ExtensionCommandContext, name: string) {
		const cfg = getAgentConfig(name)
		if (!cfg) {
			ctx.ui.notify(`Agent config not found for "${name}".`, "warning")
			return
		}

		const file = findAgentFile(name, ctx.cwd)
		const isDefault = cfg.isDefault === true
		const disabled = cfg.enabled === false

		let menuOptions: string[]
		if (disabled && file) {
			menuOptions = isDefault
				? ["Enable", "Edit", "Reset to default", "Delete", "Back"]
				: ["Enable", "Edit", "Delete", "Back"]
		} else if (isDefault && !file) {
			menuOptions = ["Eject (export as .md)", "Disable", "Back"]
		} else if (isDefault && file) {
			menuOptions = ["Edit", "Disable", "Reset to default", "Delete", "Back"]
		} else {
			menuOptions = ["Edit", "Disable", "Delete", "Back"]
		}

		const choice = await ctx.ui.select(name, menuOptions)
		if (!choice || choice === "Back") return

		if (choice === "Edit" && file) {
			const content = readFileSync(file.path, "utf-8")
			const edited = await ctx.ui.editor(`Edit ${name}`, content)
			if (edited !== undefined && edited !== content) {
				const { writeFileSync } = await import("node:fs")
				writeFileSync(file.path, edited, "utf-8")
				reloadCustomAgents(ctx.cwd)
				ctx.ui.notify(`Updated ${file.path}`, "info")
			}
		} else if (choice === "Delete") {
			if (file) {
				const confirmed = await ctx.ui.confirm("Delete agent", `Delete ${name} from ${file.location} (${file.path})?`)
				if (confirmed) {
					unlinkSync(file.path)
					reloadCustomAgents(ctx.cwd)
					ctx.ui.notify(`Deleted ${file.path}`, "info")
				}
			}
		} else if (choice === "Reset to default" && file) {
			const confirmed = await ctx.ui.confirm(
				"Reset to default",
				`Delete override ${file.path} and restore embedded default?`,
			)
			if (confirmed) {
				unlinkSync(file.path)
				reloadCustomAgents(ctx.cwd)
				ctx.ui.notify(`Restored default ${name}`, "info")
			}
		} else if (choice.startsWith("Eject")) {
			await ejectAgent(ctx, name, cfg)
		} else if (choice === "Disable") {
			await disableAgent(ctx, name)
		} else if (choice === "Enable") {
			await enableAgent(ctx, name)
		}
	}

	async function ejectAgent(ctx: ExtensionCommandContext, name: string, cfg: AgentConfig) {
		const location = await ctx.ui.select("Choose location", [
			"Project (.kimchi/agents/)",
			`Personal (${personalAgentsDir()})`,
		])
		if (!location) return

		const targetDir = location.startsWith("Project") ? projectAgentsDir(ctx.cwd) : personalAgentsDir()
		mkdirSync(targetDir, { recursive: true })

		const targetPath = join(targetDir, `${name}.md`)
		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`)
			if (!overwrite) return
		}

		const fmFields: string[] = []
		fmFields.push(`description: ${cfg.description}`)
		if (cfg.displayName) fmFields.push(`display_name: ${cfg.displayName}`)
		fmFields.push(`tools: ${cfg.builtinToolNames?.join(", ") || "all"}`)
		if (cfg.models?.length) fmFields.push(`models: [${cfg.models.map((m) => `"${m}"`).join(", ")}]`)
		if (cfg.thinking) fmFields.push(`thinking: ${cfg.thinking}`)
		if (cfg.maxTurns) fmFields.push(`max_turns: ${cfg.maxTurns}`)
		fmFields.push(`prompt_mode: ${cfg.promptMode}`)
		if (cfg.extensions === false) fmFields.push("extensions: false")
		else if (Array.isArray(cfg.extensions)) fmFields.push(`extensions: ${cfg.extensions.join(", ")}`)
		if (cfg.skills === false) fmFields.push("skills: false")
		else if (Array.isArray(cfg.skills)) fmFields.push(`skills: ${cfg.skills.join(", ")}`)
		if (cfg.disallowedTools?.length) fmFields.push(`disallowed_tools: ${cfg.disallowedTools.join(", ")}`)
		if (cfg.inheritContext) fmFields.push("inherit_context: true")
		if (cfg.runInBackground) fmFields.push("run_in_background: true")
		if (cfg.isolated) fmFields.push("isolated: true")
		if (cfg.isolation) fmFields.push(`isolation: ${cfg.isolation}`)

		const content = `---\n${fmFields.join("\n")}\n---\n\n${cfg.systemPrompt}\n`

		const { writeFileSync } = await import("node:fs")
		writeFileSync(targetPath, content, "utf-8")
		reloadCustomAgents(ctx.cwd)
		ctx.ui.notify(`Ejected ${name} to ${targetPath}`, "info")
	}

	async function disableAgent(ctx: ExtensionCommandContext, name: string) {
		const file = findAgentFile(name, ctx.cwd)
		if (file) {
			const content = readFileSync(file.path, "utf-8")
			if (content.includes("\nenabled: false\n")) {
				ctx.ui.notify(`${name} is already disabled.`, "info")
				return
			}
			const updated = content.replace(/^---\n/, "---\nenabled: false\n")
			const { writeFileSync } = await import("node:fs")
			writeFileSync(file.path, updated, "utf-8")
			reloadCustomAgents(ctx.cwd)
			ctx.ui.notify(`Disabled ${name} (${file.path})`, "info")
			return
		}

		const location = await ctx.ui.select("Choose location", [
			"Project (.kimchi/agents/)",
			`Personal (${personalAgentsDir()})`,
		])
		if (!location) return

		const targetDir = location.startsWith("Project") ? projectAgentsDir(ctx.cwd) : personalAgentsDir()
		mkdirSync(targetDir, { recursive: true })

		const targetPath = join(targetDir, `${name}.md`)
		const { writeFileSync } = await import("node:fs")
		writeFileSync(targetPath, "---\nenabled: false\n---\n", "utf-8")
		reloadCustomAgents(ctx.cwd)
		ctx.ui.notify(`Disabled ${name} (${targetPath})`, "info")
	}

	async function enableAgent(ctx: ExtensionCommandContext, name: string) {
		const file = findAgentFile(name, ctx.cwd)
		if (!file) return

		const content = readFileSync(file.path, "utf-8")
		const updated = content.replace(/^(---\n)enabled: false\n/, "$1")
		const { writeFileSync } = await import("node:fs")

		if (updated.trim() === "---\n---" || updated.trim() === "---\n---\n") {
			unlinkSync(file.path)
			reloadCustomAgents(ctx.cwd)
			ctx.ui.notify(`Enabled ${name} (removed ${file.path})`, "info")
		} else {
			writeFileSync(file.path, updated, "utf-8")
			reloadCustomAgents(ctx.cwd)
			ctx.ui.notify(`Enabled ${name} (${file.path})`, "info")
		}
	}

	async function showCreateWizard(ctx: ExtensionCommandContext) {
		const location = await ctx.ui.select("Choose location", [
			"Project (.kimchi/agents/)",
			`Personal (${personalAgentsDir()})`,
		])
		if (!location) return

		const targetDir = location.startsWith("Project") ? projectAgentsDir(ctx.cwd) : personalAgentsDir()

		const method = await ctx.ui.select("Creation method", ["Generate with AI (recommended)", "Manual configuration"])
		if (!method) return

		if (method.startsWith("Generate")) {
			await showGenerateWizard(ctx, targetDir)
		} else {
			await showManualWizard(ctx, targetDir)
		}
	}

	async function showGenerateWizard(ctx: ExtensionCommandContext, targetDir: string) {
		const description = await ctx.ui.input("Describe what this agent should do")
		if (!description) return

		const name = await ctx.ui.input("Agent name (filename, no spaces)")
		if (!name) return

		mkdirSync(targetDir, { recursive: true })

		const targetPath = join(targetDir, `${name}.md`)
		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`)
			if (!overwrite) return
		}

		ctx.ui.notify("Generating agent definition...", "info")

		const generatePrompt = `Create a custom kimchi sub-agent definition file based on this description: "${description}"

Write a markdown file to: ${targetPath}

The file format is a markdown file with YAML frontmatter and a system prompt body:

\`\`\`markdown
---
description: <one-line description shown in UI>
tools: <comma-separated built-in tools: read, bash, edit, write, grep, find, ls. Use "none" for no tools. Omit for all tools>
models: <optional ordered list of models, e.g. ["kimchi-dev/minimax-m2.7"]. Omit to inherit parent model>
thinking: <optional thinking level: off, minimal, low, medium, high, xhigh, max. Omit to inherit>
max_turns: <optional max agentic turns. 0 or omit for unlimited (default)>
token_budget: <optional maximum total tokens for this agent. Omit for no profile budget>
prompt_mode: <"replace" (body IS the full system prompt) or "append" (body is appended to default prompt). Default: replace>
extensions: <true (inherit all MCP/extension tools), false (none), or comma-separated names. Default: true>
skills: <true (inherit all), false (none), or comma-separated skill names to preload into prompt. Default: true>
disallowed_tools: <comma-separated tool names to block, even if otherwise available. Omit for none>
inherit_context: <true to fork parent conversation into agent so it sees chat history. Default: false>
run_in_background: <true to run in background. Default: true in interactive sessions; the pin is ignored in headless runs>
isolated: <true for no extension/MCP tools, only built-in tools. Default: false>
memory: <"user" (global), "project" (per-project), or "local" (gitignored per-project) for persistent memory. Omit for none>
---

<system prompt body - instructions for the agent>
\`\`\`

Write the file using the write tool. Only write the file, nothing else.`

		const record = await manager.spawnAndWait(pi, ctx as ExtensionContext, AGENT_GENERAL_PURPOSE, generatePrompt, {
			description: `Generate ${name} agent`,
			maxTurns: 5,
		})

		if (record.status === "error") {
			ctx.ui.notify(`Generation failed: ${record.error}`, "warning")
			return
		}

		reloadCustomAgents(ctx.cwd)

		if (existsSync(targetPath)) {
			ctx.ui.notify(`Created ${targetPath}`, "info")
		} else {
			ctx.ui.notify("Agent generation completed but file was not created. Check the agent output.", "warning")
		}
	}

	async function showManualWizard(ctx: ExtensionCommandContext, targetDir: string) {
		const name = await ctx.ui.input("Agent name (filename, no spaces)")
		if (!name) return

		const description = await ctx.ui.input("Description (one line)")
		if (!description) return

		const toolChoice = await ctx.ui.select("Tools", [
			"all",
			"none",
			"read-only (read, bash, grep, find, ls)",
			"custom...",
		])
		if (!toolChoice) return

		let tools: string
		if (toolChoice === "all") {
			tools = BUILTIN_TOOL_NAMES.join(", ")
		} else if (toolChoice === "none") {
			tools = "none"
		} else if (toolChoice.startsWith("read-only")) {
			tools = "read, bash, grep, find, ls"
		} else {
			const customTools = await ctx.ui.input("Tools (comma-separated)", BUILTIN_TOOL_NAMES.join(", "))
			if (!customTools) return
			tools = customTools
		}

		const wizardModelChoices = Array.from(MODEL_CAPABILITIES.entries())
			.filter(([, entry]) => entry !== "ignored")
			.map(([id]) => id)
			.sort()

		const modelChoice = await ctx.ui.select("Model", ["inherit (parent model)", ...wizardModelChoices, "custom..."])
		if (!modelChoice) return

		let modelLine = ""
		if (wizardModelChoices.includes(modelChoice)) {
			modelLine = `\nmodels: ["${KIMCHI_DEV_PROVIDER}/${modelChoice}"]`
		} else if (modelChoice === "custom...") {
			const customModel = await ctx.ui.input("Model (provider/modelId)")
			if (customModel) modelLine = `\nmodels: ["${customModel}"]`
		}

		const thinkingChoice = await ctx.ui.select("Thinking level", [
			"inherit",
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		])
		if (!thinkingChoice) return

		let thinkingLine = ""
		if (thinkingChoice !== "inherit") thinkingLine = `\nthinking: ${thinkingChoice}`

		const maxTurnsInput = await ctx.ui.input("Max turns (optional, blank for unlimited)", "")
		let maxTurnsLine = ""
		if (maxTurnsInput?.trim()) {
			const trimmed = maxTurnsInput.trim()
			if (!/^\d+$/.test(trimmed)) {
				ctx.ui.notify("Max turns must be a non-negative integer.", "warning")
				return
			}
			const maxTurns = Number.parseInt(trimmed, 10)
			maxTurnsLine = `\nmax_turns: ${maxTurns}`
		}

		const tokenBudgetInput = await ctx.ui.input("Token budget (optional, blank for none)", "")
		let tokenBudgetLine = ""
		if (tokenBudgetInput?.trim()) {
			const trimmed = tokenBudgetInput.trim()
			if (!/^\d+$/.test(trimmed)) {
				ctx.ui.notify("Token budget must be a positive integer.", "warning")
				return
			}
			const tokenBudget = Number.parseInt(trimmed, 10)
			if (tokenBudget <= 0) {
				ctx.ui.notify("Token budget must be a positive integer.", "warning")
				return
			}
			tokenBudgetLine = `\ntoken_budget: ${tokenBudget}`
		}

		const systemPrompt = await ctx.ui.editor("System prompt", "")
		if (systemPrompt === undefined) return

		const content = `---
description: ${description}
tools: ${tools}${modelLine}${thinkingLine}${maxTurnsLine}${tokenBudgetLine}
prompt_mode: replace
---

${systemPrompt}
`

		mkdirSync(targetDir, { recursive: true })
		const targetPath = join(targetDir, `${name}.md`)

		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`)
			if (!overwrite) return
		}

		const { writeFileSync } = await import("node:fs")
		writeFileSync(targetPath, content, "utf-8")
		reloadCustomAgents(ctx.cwd)
		ctx.ui.notify(`Created ${targetPath}`, "info")
	}

	function snapshotSettings(): SubagentsSettings {
		return {
			maxConcurrent: manager.getMaxConcurrent(),
			defaultMaxTurns: getDefaultMaxTurns() ?? 0,
			graceTurns: getGraceTurns(),
			defaultJoinMode: getDefaultJoinMode(),
		}
	}

	async function showSettings(ctx: ExtensionCommandContext) {
		const choice = await ctx.ui.select("Settings", [
			`Max concurrency (current: ${manager.getMaxConcurrent()})`,
			`Default max turns (current: ${getDefaultMaxTurns() ?? "unlimited"})`,
			`Grace turns (current: ${getGraceTurns()})`,
			`Join mode (current: ${getDefaultJoinMode()})`,
		])
		if (!choice) return

		if (choice.startsWith("Max concurrency")) {
			const val = await ctx.ui.input("Max concurrent background agents", String(manager.getMaxConcurrent()))
			if (val) {
				const n = Number.parseInt(val, 10)
				if (n >= 1) {
					manager.setMaxConcurrent(n)
					notifyApplied(ctx, `Max concurrency set to ${n}`)
				} else {
					ctx.ui.notify("Must be a positive integer.", "warning")
				}
			}
		} else if (choice.startsWith("Default max turns")) {
			const val = await ctx.ui.input(
				"Default max turns before wrap-up (0 = unlimited)",
				String(getDefaultMaxTurns() ?? 0),
			)
			if (val) {
				const n = Number.parseInt(val, 10)
				if (n === 0) {
					setDefaultMaxTurns(undefined)
					notifyApplied(ctx, "Default max turns set to unlimited")
				} else if (n >= 1) {
					setDefaultMaxTurns(n)
					notifyApplied(ctx, `Default max turns set to ${n}`)
				} else {
					ctx.ui.notify("Must be 0 (unlimited) or a positive integer.", "warning")
				}
			}
		} else if (choice.startsWith("Grace turns")) {
			const val = await ctx.ui.input("Grace turns after wrap-up steer", String(getGraceTurns()))
			if (val) {
				const n = Number.parseInt(val, 10)
				if (n >= 1) {
					setGraceTurns(n)
					notifyApplied(ctx, `Grace turns set to ${n}`)
				} else {
					ctx.ui.notify("Must be a positive integer.", "warning")
				}
			}
		} else if (choice.startsWith("Join mode")) {
			const val = await ctx.ui.select("Default join mode for background agents", [
				"smart - auto-group 2+ agents in same turn (default)",
				"async - always notify individually",
				"group - always group background agents",
			])
			if (val) {
				const mode = val.split(" ")[0] as JoinMode
				setDefaultJoinMode(mode)
				notifyApplied(ctx, `Default join mode set to ${mode}`)
			}
		}
	}

	function notifyApplied(ctx: ExtensionCommandContext, successMsg: string) {
		const { message, level } = saveAndEmitChanged(
			snapshotSettings(),
			successMsg,
			(event, payload) => pi.events.emit(event, payload),
			ctx.cwd,
		)
		ctx.ui.notify(message, level)
	}

	pi.registerCommand("agents", {
		description: "Manage agents",
		handler: async (_args, ctx) => {
			await showAgentsMenu(ctx)
		},
	})
}

async function waitForSubagentShutdown(manager: AgentManager): Promise<void> {
	let timeout: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			// Remote runs were spared by shutdown — never wait on their
			// (never-settling) promises; they die with the process.
			manager.waitForAll({ skipRemote: true }),
			new Promise<void>((resolve) => {
				timeout = setTimeout(resolve, SUBAGENT_SHUTDOWN_WAIT_MS)
				timeout.unref?.()
			}),
		])
	} finally {
		if (timeout) clearTimeout(timeout)
	}
}
