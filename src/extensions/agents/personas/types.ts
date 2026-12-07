/**
 * types.ts — Type definitions for the agents extension.
 */

import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent"
import type { ModelRole, ModelTier } from "../../orchestration/model-registry/types.js"
import type { RemoteSessionMeta } from "../manager/remote-agent-runner.js"
import type { LifetimeUsage } from "../manager/usage.js"
import type { PersistedGitWorkflow } from "../remote-run-persistence.js"
import type { FermentWorkerBudgetTier } from "../worker-budget-policy.js"

/** Thinking/reasoning level for models that support it. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export type AgentAbortReason = "max_turns" | "token_budget" | "inactivity" | "max_duration"
export type AgentOutcomeKind = "completed" | "budget_exhausted" | "failed" | "stopped"

export interface AgentTaskRef {
	kind: "ferment_step"
	ferment_id: string
	phase_id: string
	step_id: string
	budget_tier?: FermentWorkerBudgetTier
}

export interface AgentResumeAttempt {
	attempt_id: number
	purpose: "continuation" | "finalize_report"
	startedAt: number
	completedAt?: number
	maxTurns?: number
	tokenBudget?: number
	outcome?: AgentOutcomeKind
	reason?: AgentAbortReason | "error"
}

export interface AgentReport {
	/** Host-assigned execution attempt. Workers cannot choose this value. */
	attempt_id: number
	status: "completed" | "partial" | "blocked"
	summary: string
	steps_completed: string[]
	remaining_steps: string[]
	files_touched?: string[]
	verification?: string[]
	blockers?: string[]
	notes?: string
	submitted_at: number
}

export interface AgentOutcome {
	agent_id: string
	/** Raw runtime status kept for UI/backward debugging; use outcome for orchestration decisions. */
	status: AgentRecord["status"]
	/** Stable classified result for model/orchestrator recovery decisions. */
	outcome: AgentOutcomeKind
	reason?: AgentAbortReason | "error"
	resumable: boolean
	turns_used?: number
	max_turns?: number
	token_usage: LifetimeUsage
	/** Total agent lifetime in milliseconds (completedAt - startedAt), NOT per-resume duration. Per-attempt timing is tracked in AgentResumeAttempt. */
	duration_ms: number
	report?: AgentReport
	summary?: string
	recovery_guidance?: string
	task_ref?: AgentTaskRef
	resume_attempts: number
}

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string

/**
 * Named constants for the embedded default agents.
 * Use these instead of hardcoded string literals so renames stay safe.
 */
export const AGENT_GENERAL_PURPOSE = "General-Purpose"
export const AGENT_EXPLORE = "Explore"
export const AGENT_PLAN = "Plan"
export const AGENT_RESEARCHER = "Researcher"
export const AGENT_BUILDER = "Builder"
export const AGENT_REVIEWER = "Reviewer"
export const AGENT_FIXER = "Fixer"
export const AGENT_GRADER = "Grader"
export const AGENT_DEBUGGER = "Debugger"
export const AGENT_FERMENT_VERIFIER = "Verifier"

/** Names of the embedded default agents (in canonical display order). */
export const DEFAULT_AGENT_NAMES = [
	AGENT_GENERAL_PURPOSE,
	AGENT_EXPLORE,
	AGENT_PLAN,
	AGENT_RESEARCHER,
	AGENT_BUILDER,
	AGENT_REVIEWER,
	AGENT_FIXER,
	AGENT_GRADER,
	AGENT_DEBUGGER,
	AGENT_FERMENT_VERIFIER,
] as const

/** Isolation mode for agent execution. */
export type IsolationMode = "worktree"

/** Re-export orchestration types used in agent configs. */
export type { ModelRole, ModelTier }

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
	name: string
	displayName?: string
	description: string
	builtinToolNames?: string[]
	/** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
	disallowedTools?: string[]
	/** true = inherit all, string[] = only listed, false = none */
	extensions: true | string[] | false
	/** true = inherit all, string[] = only listed, false = none */
	skills: true | string[] | false
	/**
	 * Optional model list for custom personas. Default personas do not set
	 * this — model selection is the orchestrator's responsibility. Custom
	 * personas loaded from .md files may still declare `models:` or `model:`
	 * in frontmatter for backward compatibility.
	 */
	models?: string[]
	thinking?: ThinkingLevel
	maxTurns?: number
	tokenBudget?: number
	/** Maximum wall-clock duration in seconds before the agent is aborted. */
	maxDuration?: number
	systemPrompt: string
	promptMode: "replace" | "append"
	/** Default for spawn: fork parent conversation. undefined = caller decides. */
	inheritContext?: boolean
	/** Default for spawn: run in background. undefined = caller decides. */
	runInBackground?: boolean
	/** Default for spawn: no extension tools. undefined = caller decides. */
	isolated?: boolean
	/** Whether to inject project context files (CLAUDE.md, AGENTS.md) into the system prompt. Default: false. */
	includeContextFiles?: boolean
	/** Whether to inject shared core guidelines (CORE_GUIDELINES, FACTUAL_ACCURACY, DOCUMENTS_SECTION) into the system prompt in replace mode. Default: false. */
	includeCoreGuidelines?: boolean
	/** Isolation mode — "worktree" runs the agent in a temporary git worktree */
	isolation?: IsolationMode
	/** true = this is an embedded default agent (informational) */
	isDefault?: boolean
	/** false = agent is hidden from the registry */
	enabled?: boolean
	/** true = host-spawned persona hidden from user spawning and agent UIs; runtime config remains available. */
	hostOnly?: boolean
	/** Where this agent was loaded from */
	source?: "default" | "project" | "global" | "package"
	/**
	 * Task roles this persona is optimized for. Selects role-specific prompt guidance;
	 * does not select or constrain the model.
	 */
	roles?: ModelRole[]
}

export type JoinMode = "async" | "group" | "smart"
export type AgentVisibility = "user" | "system"

export interface AgentRecord {
	id: string
	type: SubagentType
	description: string
	/** user = visible in UI/notifications; system = hidden technical/background work. */
	visibility: AgentVisibility
	status: "queued" | "running" | "reconnecting" | "completed" | "steered" | "aborted" | "stopped" | "error"
	modelId?: string
	abortReason?: AgentAbortReason
	taskRef?: AgentTaskRef
	currentAttemptId: number
	agentReport?: AgentReport
	latestOutcome?: AgentOutcome
	resumeAttempts?: AgentResumeAttempt[]
	lastTurnCount?: number
	maxTurns?: number
	result?: string
	error?: string
	toolUses: number
	startedAt: number
	completedAt?: number
	session?: AgentSession
	abortController?: AbortController
	promise?: Promise<string>
	groupId?: string
	joinMode?: JoinMode
	/** Set when result was already consumed via get_subagent_result — suppresses completion notification. */
	resultConsumed?: boolean
	/**
	 * The `currentAttemptId` that a user stop ended. A completion notice for that
	 * attempt must not start a turn. A later attempt (resume) wakes the model again.
	 */
	userStoppedAttemptId?: number
	/** Steering messages queued before the session was ready. */
	pendingSteers?: string[]
	/** Foreground Agent returned for queued input; completion still needs
	 * finalization without becoming a background lifecycle. */
	foregroundCompletionPending?: boolean
	/** Whether this yielded foreground completion may wake a TUI or opted-in
	 * ACP parent. Captured before the tool wait, safe through session handoff.
	 * False means its result must be delivered within the held parent prompt. */
	foregroundCompletionCanWake?: boolean
	/** The tool_use_id from the original Agent tool call. */
	toolCallId?: string
	/** Original delegated prompt, before manager-added worker protocol text. */
	prompt?: string
	/** Native child session id, captured as soon as the session is created. */
	sessionId?: string
	/** Owning parent session identity, captured synchronously at spawn. */
	parentSessionId?: string
	parentSessionFile?: string
	/** Absolute child working directory, refined from the native session when available. */
	cwd?: string
	/** Path to the streaming output transcript file. */
	outputFile?: string
	/** The system prompt used for this agent run. */
	systemPrompt?: string
	/** Persisted session file for this agent run, when the parent session is persisted. */
	sessionFile?: string
	/** Cleanup function for the output file stream subscription. */
	outputCleanup?: () => void
	/** Whether this agent is (or has been converted to) a background agent. */
	isBackground?: boolean
	/** When true, this agent runs on a remote sandbox via ACP instead of locally. */
	remote?: boolean
	/** Remote session metadata (workspace, host, cwd) — set by _runRemote, used by post-completion sync. */
	remoteSession?: RemoteSessionMeta
	/** ACP session id for the remote run — captured at onReady; needed to
	 *  persist the run for resume-after-restart (session/load attaches by id). */
	acpSessionId?: string
	/** Recovery note when the result was recovered after a network disconnect. */
	recoveryNote?: string
	/** ExtensionContext captured at spawn time — used by the completion handler when
	 *  currentCtx is undefined (background agent completing between turns). */
	spawnCtx?: ExtensionContext
	/** Origin label for the remote completion steer message (e.g. "plan", "ferment plan"). */
	remoteOrigin?: string
	/** Set when this remote background agent should trigger handleRemoteCompletion on completion. */
	triggersRemoteCompletion?: boolean
	/** Ferment ID when the cloud agent is executing a ferment plan. Used to
	 *  pause the ferment during cloud execution and complete/resume it on completion. */
	fermentId?: string
	/** Git intent for PR-first remote runs (branch + captured baseline). Set at
	 *  spawn from SpawnRemoteAgentOptions; baseSha/dirtyFiles are filled in by
	 *  _runRemote's onReady baseline capture (sandbox-git.ts). */
	gitWorkflow?: PersistedGitWorkflow
	/** Resolver to call when this foreground agent is detached to background via Ctrl+B. */
	detachResolver?: () => void
	/** Removes the parent abort signal listener so the agent survives after detach. */
	detachFromParent?: () => void
	/**
	 * Lifetime usage breakdown, accumulated via `message_end` events. Survives
	 * compaction. Total = input + output + cacheWrite (cacheRead deliberately
	 * excluded). Initialized to zeros at spawn.
	 */
	lifetimeUsage: LifetimeUsage
	/** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
	compactionCount: number
}

/** Whether a record status counts as active (live work): running, queued, or reconnecting.
 *  Reconnecting counts as active — a remote transport reattach is live work, not a finished agent. */
export function isActiveStatus(status: AgentRecord["status"]): boolean {
	return status === "running" || status === "queued" || status === "reconnecting"
}

/** Details attached to custom notification messages for visual rendering. */
export interface NotificationDetails {
	id: string
	description: string
	status: string
	abortReason?: AgentAbortReason
	toolUses: number
	turnCount: number
	maxTurns?: number
	totalTokens: number
	durationMs: number
	outputFile?: string
	error?: string
	resultPreview: string
	/** Additional agents in a group notification. */
	others?: NotificationDetails[]
}

export interface EnvInfo {
	isGitRepo: boolean
	branch: string
	platform: string
}
