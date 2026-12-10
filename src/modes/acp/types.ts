import type { PromptResponse } from "@agentclientprotocol/sdk/unstable"
import type { AgentSession } from "@earendil-works/pi-coding-agent"
import type { ArtifactFileSnapshot, ArtifactSnapshotClaim } from "../../extensions/artifacts/detect.js"
import type { TurnArtifactBuffer } from "./artifact-links.js"
import type { AcpSkillInfo } from "./skill-commands.js"

/**
 * The session targeted by a turn-scoped ext method, plus whether a run is
 * truly active. `turnActive` is `SessionRecord.turn` defined AND not
 * cancelled (a cancelled turn stays defined until the prompt settles, but
 * cancel() has already resolved its outcome — it is not "a turn in
 * progress"), OR an unsolicited run in flight (no prompt owns it — e.g. a
 * completion-notification wake). Handlers gate on this instead of reaching
 * into the agent's private turn bookkeeping.
 */
export type SessionTurnTarget = {
	session: AgentSession
	turnActive: boolean
	/**
	 * Skill commands advertised for this session (may be empty). The steering
	 * handler rewrites a leading `/skill:<name>` the same way prompt() does
	 * rather than letting pi's steer() queue its own expansion
	 * format, which would never match the client's submitted text on the
	 * queue echo.
	 */
	skillCommands: ReadonlyMap<string, AcpSkillInfo>
	/**
	 * Rejects through the credential-stale auth-required error when a
	 * credential mutation completed after this session was stamped (e.g. a
	 * logout whose refresh sweep failed). Handlers that submit model work must
	 * invoke it synchronously immediately before submission: it performs no
	 * awaits, so no re-validation gap can open between the check and the work.
	 */
	assertCredentialsFresh: () => void
	/**
	 * Called after a steer whose text was rewritten by a command expansion
	 * (e.g. `/skill:<name>`) was successfully queued. Registers the
	 * original→rewritten pair so the queue echo and cancel-drain paths can
	 * hand the client back the text it actually submitted.
	 */
	onSteerRewritten: (original: string, rewritten: string) => void
}

export type TurnContext = {
	cancelled: boolean
	hiddenToolCallIds: Set<string>
	announcedToolCallIds: Set<string>
	lastStreamedContent: Map<string, string>
	/**
	 * Terminal stopReason of the last assistant message_end; cleared by a
	 * later non-error one (pi retry recovered). Read at finalize (prompt()
	 * resolve) — an "error" surviving here must failTurn, never end_turn.
	 */
	lastAssistantError?: { stopReason: "error"; errorMessage?: string }
	/**
	 * The last assistant message was refused (see refused-turns). Read at
	 * finalize: the turn ends with stopReason "refusal", not a failure.
	 */
	refused?: boolean
	/**
	 * Pre-write file contents read at tool_execution_start for `write` tool
	 * calls: the original file content if the file existed (later surfaced as
	 * the diff's oldText), null for a new file. Keyed by toolCallId; the entry
	 * is consumed and cleared at tool_execution_end. Args travel only on
	 * tool_execution_start (ToolExecutionEndEvent carries none), so everything
	 * the end event needs must be captured here.
	 */
	preWriteContents: Map<string, string | null>
	/**
	 * File changes derived from tool args at tool_execution_start for the
	 * mutation tools (edit, write). Emitted as ACP `diff` content blocks at
	 * tool_execution_end; key removed once consumed. Read-only tools never
	 * appear here. Write entries keep their operation undecided until the end
	 * event resolves add-vs-modify from preWriteContents.
	 */
	pendingFileChanges: Map<string, PendingFileChange[]>
	/**
	 * toolName+args stashed at tool_execution_start per toolCallId so
	 * tool_execution_end (which carries no args) can run generated-artifact
	 * detection against args+result together. Same lifecycle as
	 * pendingFileChanges: set at start, deleted at end / retireToolCall.
	 */
	toolCallArgs: Map<
		string,
		{
			toolName: string
			args: unknown
			startedAt: number
			fileSnapshot?: ArtifactFileSnapshot
			snapshotClaim: ArtifactSnapshotClaim
		}
	>
	/**
	 * Per-turn artifact accumulator (artifact-links.ts): detected files plus
	 * the attachment point (last text block id). finalizeTurn flushes it as
	 * `resource_link` chunks; a text-less turn drops its artifacts.
	 */
	artifactBuffer: TurnArtifactBuffer
	usage: TurnUsage
	resolve: (res: PromptResponse) => void
	reject: (err: unknown) => void
	/**
	 * Plan-review lifecycle (submit_plan): the turn ended in a plan review and
	 * the prompt is HELD open (no end_turn) so the approved execution turn
	 * lands inside this PromptRequest. Set at submit_plan's tool_execution_end.
	 * Held turns finalize on `agent_settled` (pi-mono emits it once, after the
	 * full run chain — chained continues, retries, compaction — drains), on a
	 * plan-review "closed without a turn" notification (rework / dismissal),
	 * or on cancel during the review pause.
	 */
	planReviewHeld?: boolean
	/** True once the plan-review follow-up turn has started executing. */
	planReviewExecuting?: boolean
	/** A non-opted foreground child still needs its result delivered in this
	 * prompt. Retain this context after the initial model chain drains. */
	foregroundJoinHeld?: boolean
	/** True once the foreground-result continuation has started executing. */
	foregroundJoinExecuting?: boolean
}

/**
 * Per-turn usage accumulator. pi-mono chains multiple agent.prompt /
 * agent.continue calls per turn, each producing an AssistantMessage with its
 * own pi-ai `usage`; ACP's (v1/experimental) PromptResponse.usage expects a
 * single summary, so message_end events fold their usage into this record and
 * finalizeTurn emits the summed totals. `messages` counts the assistant
 * usage records folded in — it gates the optional PromptResponse.usage field
 * (omitted when no usage data was collected, e.g. a cancel before the first
 * message).
 */
export type TurnUsage = {
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
	reasoning: number
	/** Sum of the provider-computed usage.totalTokens across the chain. */
	total: number
	/** true once any provider actually reported a reasoning/thought count. */
	sawReasoning: boolean
	messages: number
}

/**
 * Internal file-mutation abstraction shared by the v1 and (future) v2 ACP
 * diff adapters. Populated from tool args at tool_execution_start so the v1
 * emission ({@link fileChangeToDiffContent}) is a pure adapter over data
 * already known before the tool ran — v2 migration is a pure adapter swap.
 */
export interface FileChange {
	path: string
	operation: "add" | "modify" | "delete"
	/** undefined for "add" */
	oldText?: string
	/** undefined for "delete" */
	newText?: string
}

/**
 * Captured-at-start representation of a pending diff. Edit calls resolve to
 * FileChange immediately (args carry both texts). Write calls carry the
 * "write" sentinel: whether the change is an add or a modify depends on
 * TurnContext.preWriteContents, which is only consulted at tool_execution_end
 * ({@link resolveFileChange}) — that is what keeps preWriteContents the
 * single source of truth for the write oldText.
 */
export type PendingFileChange = FileChange | { operation: "write"; path: string; newText: string }
