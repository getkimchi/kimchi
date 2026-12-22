import type { ExtensionAPI, ExtensionContext, SessionManager, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import { isAcpSessionHost } from "../../modes/acp/state.js"
import { isResourceEnabled } from "../../resources/store.js"
import { REVIEW_HANDOFF_TOOL_NAMES, SUBMIT_PLAN_TOOL_NAME } from "../../shared/planning/tool-catalog.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { FERMENT_V2_CUSTOM_ENTRY_TYPE } from "../ferment-v2/constants.js"
import { restoreFermentV2 } from "../ferment-v2/reducer.js"
import { FERMENT_V2_STATUS } from "../ferment-v2/types.js"
import { isAwaitingUserAnswer } from "../orchestration/continuation-nudge.js"
import { isReadOnlyTool } from "../permissions/taxonomy.js"
import { emitSteerFired, emitSteerOutcome, isSteerDisabled } from "../steer-events.js"
import { markHarnessSteer } from "../steer-marker.js"
import {
	addStalenessPending,
	CHECKIN_DELIVERED_BOUNDARY_REQUIRED,
	CHECKIN_HARD_THRESHOLD,
	type CheckinPending,
	canOpenStalenessGate,
	clearCheckinDeferrals,
	clearCodemodeParentCalls,
	clearGateBlockedWork,
	consumeCheckinDeferral,
	consumeCodemodeBlockedWorkReminder,
	deferCheckinForToolCall,
	disposeCheckinGateSession,
	dropIrrelevantPending,
	getPendingCheckins,
	getRelevantCheckinScopes,
	handleCheckinReplay,
	hasStalenessGateOpened,
	isCheckinPending,
	isScopeCheckedIn,
	markCheckinPending,
	markStalenessGateOpened,
	reconcileCheckinScope,
	recordCodemodeBlockedWorkReminder,
	recordGateBlockedToolCall,
	recordStalenessOpening,
	resetScopeEpoch,
	setCheckinEnforcementActive,
	subscribeCheckinGate,
	TODO_CHECKIN_BLOCK_PREFIX,
	trackCodemodeParentCall,
} from "./checkin-gate.js"
import { registerTodosCommand } from "./command.js"
import { TODO_CLOSURE_CUSTOM_TYPE, TODO_CUSTOM_ENTRY_TYPE } from "./constants.js"
import { registerTodoStatePersistence } from "./context-state.js"
import { registerTodoPromptBlock } from "./prompt-block.js"
import {
	advanceInputRevision,
	clearScopeReconciliations,
	disposeSessionReconciliation,
	getInputRevision,
	isScopeReconciledForLatestInput,
	recordAdmittedInputRevision,
	recordScopeReconciliation,
} from "./reconciliation.js"
import { getTodoScopeKey, parseTodoScopeKey, validateExplicitTodoScope } from "./scope.js"
import { getWriteTodosDetails, isTodoWriteToolName } from "./session.js"
import {
	createIntervalSteerTracker,
	sendHiddenSteer,
	stalenessIndicator,
	stalenessScopeLabel,
	TODO_STALENESS_CUSTOM_TYPE,
	TODO_STALENESS_INTERVAL,
} from "./staleness-steers.js"
import { renderTodoEntries } from "./state-markdown.js"
import {
	applyWriteTodos,
	bumpToolCallsSinceTodoWrite,
	bumpWorkToolCalls,
	clearToolCallsSinceTodoWriteForSession,
	GLOBAL_TODO_SCOPE,
	getTodoState,
	getTodosForScope,
	getWorkToolCalls,
	hasEverHadTodos,
	hasTodoNudgeFired,
	markTodoNudgeFired,
	resetToolCallsSinceTodoWrite,
	restoreTodoStoreFromDetails,
	subscribeTodoStore,
} from "./store.js"
import {
	codemodeBlockedWorkReminder,
	extractBlockedWorkReminder,
	isTodoConfirmInput,
	isTodoConfirmResult,
	registerTodosTool,
} from "./tool.js"
import { TODO_STATUS, type TodoScope } from "./types.js"
import {
	clearTodoCrowding,
	disposeTodoWidget,
	ensureTodoWidget,
	registerTodoShortcut,
	resetTodoWidgetState,
	setTodoAgentActive,
	syncTodoWidget,
} from "./widget.js"

export * from "./checkin-gate.js"
export * from "./command.js"
export * from "./constants.js"
export * from "./prompt-block.js"
export * from "./reconciliation.js"
export * from "./reducer.js"
export * from "./staleness-steers.js"
export * from "./state-markdown.js"
export * from "./store.js"
export * from "./tool.js"
export * from "./types.js"
export * from "./widget.js"

/** An aborted or errored turn has no follow-up model turn to correct todo
 *  bookkeeping, so any item left in_progress would keep rendering "N running"
 *  (and the spinner) even though nothing is executing anymore. Demote model-
 *  model-writable global todos back to pending and persist the correction as
 *  a hidden entry, so session restore replays the demoted state too. */
function demoteStaleInProgress(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	const sessionId = ctx.sessionManager.getSessionId()
	let changed = false
	for (const [scopeKey, scopeState] of Object.entries(getTodoState(sessionId).byScope)) {
		const todos = scopeState.todos
		if (!todos.some((todo) => todo.status === TODO_STATUS.IN_PROGRESS)) continue
		let scope: TodoScope
		try {
			scope = parseTodoScopeKey(scopeKey)
		} catch {
			continue
		}
		const demoted = todos.map((todo) =>
			todo.status === TODO_STATUS.IN_PROGRESS ? { ...todo, status: TODO_STATUS.PENDING } : todo,
		)
		const details = applyWriteTodos({ scope, todos: demoted }, sessionId)
		try {
			pi.appendEntry(TODO_CUSTOM_ENTRY_TYPE, details)
		} catch (error) {
			console.error("[todos] Failed to persist abort demotion:", error)
		}
		changed = true
	}
	return changed
}

function restoreTodoStoreFromSessionEntries(sessionManager: Pick<SessionManager, "getBranch" | "getSessionId">): void {
	const sessionId = sessionManager.getSessionId()
	restoreTodoStoreFromDetails(
		sessionManager
			.getBranch()
			.map(getWriteTodosDetails)
			.filter((details) => details !== undefined),
		sessionId,
	)
}

/** Serialized argument size at which discarding and regenerating a gated
 *  tool call costs more than deferring reconciliation until its result. */
const CHECKIN_EXPENSIVE_ARGUMENT_CHARS = 1000

export const TODO_EARLY_NUDGE_THRESHOLD = 5

/** Compliance window (non-todo tool calls) after the early todo nudge
 *  during which adoption is measured. A todo write within the
 *  window = "complied"; window expiry without one = "repeated". */
export const EARLY_NUDGE_OUTCOME_WINDOW = 3

// Early-nudge outcome state: per-session work-call count captured when the
// nudge fired. Cleared on todo write (complied) or window expiry (repeated).
const earlyNudgeFiredAt = new Map<string, number>()

/** Latest check-in instruction fire per session, so outcome events can be
 *  attributed back to the opening that caused them (the instruction fires
 *  carry no outcome watcher of their own — the outcome is emitted when the
 *  check actually closes). */
const checkinSteerIds = new Map<string, string>()

function markEarlyNudgeFired(sessionId: string, workCallCount: number): void {
	earlyNudgeFiredAt.set(sessionId, workCallCount)
}

function getEarlyNudgeFiredAt(sessionId: string): number | undefined {
	return earlyNudgeFiredAt.get(sessionId)
}

function clearEarlyNudgeFired(sessionId: string): void {
	earlyNudgeFiredAt.delete(sessionId)
}

const TODO_EARLY_NUDGE_MESSAGE = markHarnessSteer(
	"You are working on a multi-step task without a todo list. Consider creating one to plan your approach — pair the todos call with your next work tool call in the same turn.",
)

const TODOS_RESOURCE_ID = "extensions.todos"

export const TODO_CHECKIN_CUSTOM_TYPE = "todo-checkin"

/** Prerequisites for check-in enforcement, rechecked at every enforcement
 *  point: the resource enabled, the kill switch off, and an active
 *  reconciliation tool. The todos tool is scope-agnostic (every call
 *  accepts a scope argument), so registration is checked globally rather
 *  than per pending scope. When these are unavailable the gate releases
 *  (work is not blocked). */
function isCheckinEnforcementAvailable(pi: ExtensionAPI): boolean {
	if (!isResourceEnabled(TODOS_RESOURCE_ID)) return false
	if (isSteerDisabled("todo_checkin")) return false
	const tools = pi.getActiveTools()
	return tools.some(isTodoWriteToolName)
}

function renderCheckinList(scope: TodoScope, sessionId: string): string {
	return renderTodoEntries(getTodosForScope(scope, sessionId), { empty: "(empty)", separator: "\n", prefix: "- " })
}

/** Per-scope list blocks shared by every check-in surface text: a blank
 *  line, the scope-labelled header, and the rendered list. */
function checkinListBlocks(scopes: readonly TodoScope[], sessionId: string, revision: number): string[] {
	const lines: string[] = []
	for (const scope of scopes) {
		lines.push(
			"",
			`${stalenessScopeLabel(scope)} list (input revision ${revision}):`,
			renderCheckinList(scope, sessionId),
		)
	}
	return lines
}

/** One-line summary of a gate-blocked work call, for the re-issue reminder
 *  the closing surface delivers: enough for the model to identify and
 *  re-issue the swallowed call. Path-bearing tools name their target,
 *  command-bearing tools their first line, others just the tool name. Both
 *  are normalized to a single line and capped (path at 200 chars, the
 *  convention the permissions prompts use; command at 80) so a model-authored
 *  newline or oversized value cannot break the reminder format. A missing
 *  input degrades to the bare tool name — like the `!toolName` guard above,
 *  the handler never throws on a malformed event, so the block decision
 *  itself cannot be lost. */
function describeWorkToolCall(event: ToolCallEvent): string {
	const input = (event.input ?? {}) as Record<string, unknown>
	if (typeof input.path === "string" && input.path !== "") {
		const path = input.path.split("\n")[0]?.trim() ?? ""
		if (path !== "") return `${event.toolName}(${path.slice(0, 200)})`
	}
	if (typeof input.command === "string") {
		const firstLine = input.command.split("\n")[0]?.trim() ?? ""
		if (firstLine !== "") return `${event.toolName}(${firstLine.slice(0, 80)})`
	}
	return event.toolName
}

function todosReconciliationInstruction(revision: number, scopeHint: string): string {
	return `Reconcile the todo list with the user's latest direction and the work already done before further work tools: add newly requested work, remove obsolete items, revise statuses — or, if a list is still accurate, confirm it with todos, passing {confirm: ${revision}}${scopeHint}.`
}

// ACP clients keep the legacy gate sentence: deferral is a non-ACP exemption,
// so the rest of their failed-call text stays byte-identical (docs/acp-compat.md
// rule 1). The instruction still names the registered todos tool — the retired
// confirm verb no longer exists.
const LEGACY_CHECKIN_BLOCK_GATE =
	"Every non-todo tool is gated — submitting a plan included: reconcile or confirm the list first, then proceed."

/** Block reason for work tools admitted while a check is pending. Carries
 *  the current instructions on every blocked call — without queuing
 *  repeated steer messages. */
function checkinBlockReason(
	pending: readonly CheckinPending[],
	sessionId: string,
	revision: number,
	legacyAcpCopy: boolean,
): string {
	const scopeHint =
		pending.length > 1 ? " Each pending list needs its own confirmation — pass the matching scope to todos." : ""
	const instruction = todosReconciliationInstruction(revision, scopeHint)
	const gateSentence = legacyAcpCopy
		? LEGACY_CHECKIN_BLOCK_GATE
		: "Further work calls may be gated — submitting a plan included: reconcile or confirm the list first, then proceed."
	return [
		`${TODO_CHECKIN_BLOCK_PREFIX}${revision}). ${instruction} Finish the reconciliation tool round first; do not batch reconciliation in parallel with work tools. ${gateSentence} Blocked work calls are NOT executed and are never replayed — after reconciling or confirming, re-issue them (or their updated equivalents) yourself.`,
		...checkinListBlocks(
			pending.map((check) => check.scope),
			sessionId,
			revision,
		),
	].join("\n")
}

function deferredCheckinReminder(pending: readonly CheckinPending[], sessionId: string, revision: number): string {
	return [
		`${TODO_CHECKIN_BLOCK_PREFIX}${revision}). This expensive tool call was admitted so its generated arguments would not be discarded. ${todosReconciliationInstruction(revision, "")} The check remains pending; review handoffs and smaller work calls are still gated.`,
		...checkinListBlocks(
			pending.map((check) => check.scope),
			sessionId,
			revision,
		),
	].join("\n")
}

function isExpensiveDeferrableCall(event: ToolCallEvent): boolean {
	if (REVIEW_HANDOFF_TOOL_NAMES.has(event.toolName)) return false
	try {
		return JSON.stringify(event.input ?? {}).length >= CHECKIN_EXPENSIVE_ARGUMENT_CHARS
	} catch (error) {
		console.error("[todos] Failed to measure tool-call arguments:", error)
		return false
	}
}

/** Hidden-steer instruction sent when a plan submission leaves the global
 *  list structurally stale — work completed while finalizing the plan that
 *  the list does not reflect. Delivered with the review-outcome turn
 *  (approval, denial feedback, or any user message), so reconciliation
 *  shares that turn before further work tools. */
function planSubmissionCheckinText(sessionId: string, revision: number): string {
	return [
		`Todo check-in (input revision ${revision}): harness reminder, not the user's message. The plan was submitted for review, and work completed while finalizing it may not be reflected in the list below. Before starting further work tools, reconcile the list — mark finished work completed, remove items the submitted plan supersedes — or, when the list is still accurate, confirm it with todos, passing {confirm: ${revision}}. A text-only reply needs no tool call; the check stays pending until work resumes.`,
		...checkinListBlocks([GLOBAL_TODO_SCOPE], sessionId, revision),
	].join("\n")
}

/** Plan-submission boundary: submit_plan ends the turn for user review, and
 *  no further mechanism runs before the review outcome — the closure steer
 *  needs a final-answer turn, staleness reminders are advisory, and the
 *  check-in gate fires on genuine user input only. An unfinished global
 *  list that was not reconciled after the work done while finalizing the
 *  plan (work tools completed since the last reconciliation) therefore
 *  arms the gate here, so the review-outcome turn starts with reconciliation
 *  before further work. Suppressed when the model already did its
 *  bookkeeping: a list reconciled after its last completed work (e.g. the
 *  final todo write paired with submit_plan) and fully completed lists are
 *  left alone. */
function armPlanSubmissionCheckin(pi: ExtensionAPI, sessionId: string, interactive: boolean): void {
	if (!isCheckinEnforcementAvailable(pi)) return
	const todos = getTodosForScope(GLOBAL_TODO_SCOPE, sessionId).filter(
		(todo) => todo.status === TODO_STATUS.PENDING || todo.status === TODO_STATUS.IN_PROGRESS,
	)
	if (todos.length === 0) return
	if (isScopeReconciledForLatestInput(GLOBAL_TODO_SCOPE, sessionId)) return
	// Already pending (e.g. user input arrived during the review, or the
	// staleness escalation opened earlier) — its own steer/block reason
	// carries the instructions; don't queue a duplicate message.
	if (isCheckinPending(GLOBAL_TODO_SCOPE, sessionId)) return
	const revision = getInputRevision(sessionId)
	markCheckinPending([GLOBAL_TODO_SCOPE], sessionId, revision, "plan_submission")
	sendHiddenSteer(
		pi,
		TODO_CHECKIN_CUSTOM_TYPE,
		planSubmissionCheckinText(sessionId, revision),
		{ reason: "plan_submission", inputRevision: revision },
		{ deliverAs: "nextTurn" },
	)
	const steerId = emitSteerFired(pi, "todo_checkin", "plan_submission", { interactive, sessionId })
	if (steerId) checkinSteerIds.set(sessionId, steerId)
}

function hiddenTodoMessage(text: string) {
	return {
		customType: TODO_CUSTOM_ENTRY_TYPE,
		content: [{ type: "text" as const, text }],
		display: false,
		details: { reason: "early_nudge" },
	}
}

export default function todosExtension(pi: ExtensionAPI): void {
	registerTodosTool(pi)
	registerTodoPromptBlock(pi)

	registerTodoStatePersistence(pi)

	// No `before_agent_start` fallback appending the guidance block is
	// registered here, on purpose: prompt-enrichment (registered earlier in
	// cli.ts) rebuilds the prompt on every turn via buildSystemPrompt, which
	// always includes this session's todo-guidance block. A silent patch
	// handler would mask a block-pipeline regression that the cache-stability
	// contract tests are designed to catch.

	if (isAgentWorker()) return

	registerTodosCommand(pi)
	registerTodoShortcut(pi)

	// Drive the strip's activity indicator: the in-progress spinner and the
	// "N running" header segment are only honest while the agent loop is
	// executing. Once the run ends (agent_end), open items render with the
	// static ▶ marker and an "in progress" segment instead. This covers the
	// legitimate hand-off case — the model marks an item in_progress and
	// ends its turn waiting on the user (edit + approval), where the prior
	// bail-out paths (abort demotion, terminal-turn closure steer) are
	// deliberately inactive.
	pi.on("agent_start", (_event, ctx) => setTodoAgentActive(ctx, true))
	pi.on("agent_end", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		setTodoAgentActive(ctx, false)
		// An aborted/reset run may discard Pi's queue without message_start.
		// Re-arm only delivery bookkeeping; the work counter and schedule stay.
		pendingStaleness.delete(sessionId)
	})

	const _activeSessionContexts = new Map<string, ExtensionContext>()
	let unsubscribeTodoStore: (() => void) | undefined
	let unsubscribeCheckinGate: (() => void) | undefined

	// Recurring staleness reminders: fire every TODO_STALENESS_INTERVAL
	// successful work calls per scope, with no final ceiling. The tracker
	// resets (via the subscribeTodoStore listener below) only on a write to
	// the same scope — writes to one list never silence pressure on another.
	const stalenessTracker = createIntervalSteerTracker()

	// Pi's steering queue has no selective invalidation API. Allow one queued
	// reminder per session+scope, so a work burst cannot build an unbounded
	// backlog of harness turns. This marker is independent of todo-write epoch
	// resets: a write cannot remove the already queued upstream message.
	const pendingStaleness = new Map<string, Set<string>>()

	// Expected user-message deliveries, recorded from the input event and
	// consumed by the message_start handler: a queued follow-up
	// (streamingBehavior "followUp") is delivered only after the current run
	// ends, and its text lands here, to be delivered (message_start) in queue
	// order. Entries carry no revision — revisions are assigned at delivery.
	const deferredCheckinInputs = new Map<string, string[]>()

	// Recent steered/idle input texts, consumed by the user message they
	// produce: lets the message_start consumer attribute a user message to
	// the immediate input that caused it, instead of to a queued follow-up.
	// Deliberately not cleared at agent_end: a steered input can outlive its
	// run when a later input handler parks on real I/O (documents/intake
	// @file reads, the clipboard vision gate) — the parked steer is enqueued
	// into the idle agent and delivers at the next run's steering poll, and
	// its expectation must still be there to arm. Stale entries from
	// swallowed inputs self-drain: each positional consumption removes
	// exactly one, and deliveries advance exactly once regardless.
	const recentImmediateInputs = new Map<string, string[]>()

	/** Reset one list's staleness bookkeeping — epoch, counter, and reminder
	 *  schedule. A write or successful confirmation to a list re-arms its
	 *  pressure; other lists keep accumulating. */
	const resetScopeStaleness = (scope: TodoScope, sessionId: string): void => {
		resetScopeEpoch(scope, sessionId)
		resetToolCallsSinceTodoWrite(scope, sessionId)
		stalenessTracker.reset(sessionId, getTodoScopeKey(scope))
	}

	function setSessionContext(sessionId: string, ctx: ExtensionContext): void {
		_activeSessionContexts.set(sessionId, ctx)
	}

	function getSessionContext(sessionId: string): ExtensionContext | undefined {
		return _activeSessionContexts.get(sessionId)
	}

	function deleteSessionContext(sessionId: string): void {
		_activeSessionContexts.delete(sessionId)
		// The sibling maps in this extension follow the same cleanup site
		// (they leak the same way today) — clear the one this PR added so the
		// early-nudge bookkeeping can't leak across long-lived hosts.
		clearEarlyNudgeFired(sessionId)
	}

	const replayAndSync = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId()

		restoreTodoStoreFromSessionEntries(ctx.sessionManager)
		// Replay / branch changes clear every scope's counters and fired bands
		// for this session and invalidate unproven acknowledgments.
		clearToolCallsSinceTodoWriteForSession(sessionId)
		stalenessTracker.clearSession(sessionId)
		pendingStaleness.delete(sessionId)
		clearScopeReconciliations(sessionId)
		deferredCheckinInputs.delete(sessionId)
		recentImmediateInputs.delete(sessionId)
		checkinSteerIds.delete(sessionId)
		// Replay rebuilds gate state from the restored lists: relevant
		// unfinished lists require reconciliation before resumed work.
		// Historical messages are not fresh input (the input revision is
		// not advanced).
		handleCheckinReplay(sessionId)
		syncTodoWidget(ctx)
	}

	const deliverGenuineInput = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId()
		// The user message has entered history (message_start): the model sees
		// its direction, so advancing the revision and arming the check here
		// makes every pending revision one the model has seen.
		const revision = advanceInputRevision(sessionId)
		// Publish the effective enforcement state first: a release while
		// checks are pending must stop surfaces from showing a pause, while
		// preserving the unreconciled revisions for re-enablement.
		const available = isCheckinEnforcementAvailable(pi)
		setCheckinEnforcementActive(sessionId, available)
		// Routine request-boundary check: new input may change the course of
		// action, so relevant unfinished lists require reconciliation before
		// further work. Existing checks and staleness are preserved — a new
		// message never counts as reconciliation by itself.
		if (!available) return
		markCheckinPending(getRelevantCheckinScopes(sessionId), sessionId, revision)
		const pending = getPendingCheckins(sessionId)
		if (pending.length > 0) {
			// No instruction steer is queued here, on purpose. Any instruction
			// sent around the user's message races the steering queue: upstream
			// awaits ALL input handlers before enqueueing the user's message
			// (agent-session `_queueUserInput`), and later-registered handlers
			// park on real I/O (`documents/intake` @file reads, clipboard image
			// vision gate) — so even a macrotask-deferred send can enter the
			// queue AHEAD of the message it refers to. With one-at-a-time
			// steering (the default) it is then delivered alone, and a pending
			// wait release ("a message from the user is waiting") makes the
			// model read the reminder as that message instead of the input.
			// The gate itself is the delivery mechanism: the first work-tool
			// admission after the message is seen is blocked with the full
			// instructions (checkinBlockReason), with the model already looking
			// at the new direction — the same contract the follow-up path uses.
			// The fire is emitted with no outcome watcher: the outcome is
			// attributed when the check actually closes, carrying this steer_id.
			const steerId = emitSteerFired(pi, "todo_checkin", "checkin", { interactive: ctx.hasUI, sessionId })
			if (steerId) checkinSteerIds.set(sessionId, steerId)
		}
		syncTodoWidget(ctx)
	}

	// Genuine user input (interactive or rpc — never extension injections or
	// replayed history) is recorded for delivery attribution only. Nothing is
	// armed at receipt: the revision advances and the check arms when the user
	// message enters history (message_start). A write admitted between receipt
	// and delivery executes unrestricted — the gate can only hold work against
	// a direction the model has seen — and an input swallowed after receipt
	// (a later handler returning { action: "handled" }, e.g. a cancelled
	// vision gate) leaves nothing behind.
	pi.on("input", (event, ctx) => {
		if (event.source === "extension") return
		const sessionId = ctx.sessionManager.getSessionId()
		// Follow-ups are queued until the current run ends. The texts below
		// are delivered (message_start) in queue order.
		if (event.streamingBehavior === "followUp") {
			deferredCheckinInputs.set(sessionId, [...(deferredCheckinInputs.get(sessionId) ?? []), event.text])
			return
		}
		// Steered and idle inputs deliver within the run that received them;
		// remember the text so the user message it produces is attributed to
		// this input (instead of to a queued follow-up) at message_start.
		// Uncapped on purpose: entries are live expectations — capping would
		// silently drop the oldest and lose its arming. Entries are consumed by
		// their delivery (exact or positional — exactly one per delivered user
		// message), so the list cannot outgrow its undelivered inputs.
		recentImmediateInputs.set(sessionId, [...(recentImmediateInputs.get(sessionId) ?? []), event.text])
	})

	// The delivery point for genuine user input — the user message entering
	// history: this is where the session's input revision advances and the
	// check-in gate arms. Upstream matches its own steering/follow-up queues
	// by content too, but that queue state is not extension-visible, so the
	// attribution necessarily re-implements consume-by-text-match here; if an
	// upstream queue-drain event or shared matcher ever exists, adopt it.
	// A user message has one of three causes, resolved in order:
	// 1. a steered/idle input recorded at receipt — exact text match;
	// 2. a delivered follow-up whose queued text survived upstream's queueing
	//    untouched — exact match;
	// 3. an input whose text was rewritten after the input event (skill/
	//    template expansion, a later input handler's transform) — consumed
	//    positionally; immediate expectations are preferred because in the
	//    normal case every pending immediate delivers before every queued
	//    follow-up (steers inject into the current run; follow-ups deliver
	//    only after it ends).
	// A message with no recorded input at all (extension-sourced) is not
	// advanced or armed: its direction is not the user's. Harness custom messages
	// (steers, reminders, the todo state block) have role "custom" and are
	// consumed by the custom-message branch below.
	pi.on("message_start", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		if (event.message.role === "custom") {
			if (event.message.customType === TODO_STALENESS_CUSTOM_TYPE) {
				const details = event.message.details
				if (typeof details === "object" && details !== null && "scope" in details) {
					const validated = validateExplicitTodoScope(details.scope)
					if (validated.scope) {
						const scopes = pendingStaleness.get(sessionId)
						scopes?.delete(getTodoScopeKey(validated.scope))
						if (scopes?.size === 0) pendingStaleness.delete(sessionId)
					}
				}
			}
			return
		}
		if (event.message.role !== "user") return
		// Defense in depth: harness custom payloads (hidden steers, reminders)
		// always carry role "custom" today — but if an upstream path ever emits
		// a custom-typed user message, it must never advance the clock.
		if ("customType" in event.message) return
		const content = event.message.content
		const text =
			typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("")
		// Consume the immediate input this message was produced by — on every
		// user message, not only when a follow-up is pending. A session's own
		// prompt is delivered while the queue is still empty, and a leftover
		// recent entry would both swallow a repeated follow-up text and block
		// the positional fallback below.
		const recent = recentImmediateInputs.get(sessionId) ?? []
		// First match, not last: idle and steered prompts are delivered in
		// arrival order, so with repeated texts the delivered message is the
		// oldest matching entry.
		const recentIndex = recent.indexOf(text)
		if (recentIndex !== -1) {
			// Drop the match and every older entry: an entry older than the one
			// just delivered belongs to an input that will never be delivered
			// (swallowed by a later input handler, e.g. a cancelled vision gate)
			// and would otherwise block the positional fallback below.
			recent.splice(0, recentIndex + 1)
			recentImmediateInputs.set(sessionId, recent)
			deliverGenuineInput(ctx)
			return
		}
		const queue = deferredCheckinInputs.get(sessionId)
		if (!queue || queue.length === 0) {
			// No follow-up is pending, so this message can only be an idle or
			// steered prompt's delivery. A rewritten prompt's entry never
			// text-matches — consume the oldest unconsumed entry positionally:
			// every user message corresponds to exactly one input, so consuming
			// here keeps the list in lockstep with deliveries.
			if (recent.length > 0) {
				recent.shift()
				recentImmediateInputs.set(sessionId, recent)
				deliverGenuineInput(ctx)
			}
			return
		}
		const index = queue.indexOf(text)
		if (index !== -1) {
			// Drop the match and every older entry: upstream delivers queued
			// messages in queue order, so an entry older than the one just
			// delivered belongs to a follow-up that was drained (Esc pull-back,
			// ACP cancel) and will never be delivered.
			queue.splice(0, index + 1)
		} else if (recent.length > 0) {
			// No text match anywhere — a rewritten text: consume positionally,
			// preferring the immediate expectations. In the normal case every
			// pending immediate delivers before every queued follow-up (steers
			// inject into the current run; follow-ups deliver only after it
			// ends — a parked steer whose handler outlives the run is the only
			// exception, and it is caught by exact match), so a rewrite's
			// producer is the oldest immediate entry whenever one exists. A
			// drained follow-up (Esc pull-back, ACP cancel) can leave a
			// permanently stale queue entry — it must not suppress arming for
			// later rewritten prompts.
			recent.shift()
			recentImmediateInputs.set(sessionId, recent)
		} else {
			// No immediate expectation pending — the message is a rewritten
			// follow-up.
			queue.shift()
		}
		if (queue.length === 0) deferredCheckinInputs.delete(sessionId)
		deliverGenuineInput(ctx)
	})

	// Work-tool admission gate. Only todos calls pass through; every other
	// tool is blocked while any relevant check is pending — including
	// submit_plan, deliberately: the
	// plan handoff must carry reconciled todos, so a stale list cannot be
	// frozen into the user-review boundary. The block reason carries
	// current instructions on every call.
	pi.on("tool_call", (event, ctx) => {
		const toolName = event.toolName
		if (!toolName) return { block: false }
		const sessionId = ctx.sessionManager.getSessionId()

		// Capture the admitted input revision for todo write tools: a write
		// can only acknowledge the input delivered when its call was admitted,
		// never a user message that entered history while the call was
		// executing. Revisions are assigned at delivery (message_start), so
		// the snapshot always names input the model has seen.
		if (isTodoWriteToolName(toolName)) {
			// Confirm calls (todos({confirm})) carry their own revision
			// validation, leave no bookkeeping behind, and are never blocked.
			if (!isTodoConfirmInput(event.input)) {
				recordAdmittedInputRevision(sessionId, event.toolCallId, getInputRevision(sessionId))
			}
			return { block: false }
		}

		// The codemode wrapper must run so scripts can reach nested reconciliation.
		// Every nested call re-enters this gate, so its work calls remain blocked.
		if (toolName === "codemode") {
			trackCodemodeParentCall(sessionId, event.toolCallId)
			return { block: false }
		}

		// Read-only tools (including questionnaire) pass while gated: they
		// cannot make the list staler, and the model may need to inspect state
		// or ask the user a clarifying question in order to reconcile against
		// the latest direction. The taxonomy is the same one permission modes
		// use — one source of truth for "read-only". Review handoffs
		// (submit_plan, workflow submissions) are excepted: they end the turn
		// for user/orchestrator review and must carry reconciled todos like
		// any work tool.
		if (isReadOnlyTool(toolName) && !REVIEW_HANDOFF_TOOL_NAMES.has(toolName)) return { block: false }

		// Prerequisites are rechecked on enforcement: resource disablement,
		// the kill switch, or missing reconciliation tools release the gate.
		// The release is published so surfaces stop showing a pause, while the
		// unreconciled revisions are preserved for re-enablement.
		if (!isCheckinEnforcementAvailable(pi)) {
			setCheckinEnforcementActive(sessionId, false)
			return { block: false }
		}
		setCheckinEnforcementActive(sessionId, true)
		const revision = getInputRevision(sessionId)
		// Fresh evaluation: a list that became relevant since the last check
		// (a step activating mid-request, a background seed write, replay, or
		// re-enablement) is checked against the current input revision before
		// its first work tool. Stale entries for emptied lists are dropped.
		const relevant = getRelevantCheckinScopes(sessionId)
		markCheckinPending(
			relevant.filter((scope) => !isScopeCheckedIn(scope, sessionId)),
			sessionId,
			revision,
		)
		dropIrrelevantPending(sessionId, relevant)

		const pending = getPendingCheckins(sessionId)
		if (pending.length === 0) return { block: false }
		const acpHost = isAcpSessionHost()
		if (
			!acpHost &&
			!event.parentToolCallId &&
			isExpensiveDeferrableCall(event) &&
			deferCheckinForToolCall(sessionId, event.toolCallId)
		) {
			return { block: false }
		}
		// Record the blocked call so transcript renderers can anchor the
		// collapsed gate display on provenance tool output cannot forge, and
		// its one-line summary so the closing surface can remind the model to
		// re-issue it — the gate never replays blocked calls itself.
		recordGateBlockedToolCall(sessionId, event.toolCallId, describeWorkToolCall(event))
		return { block: true, reason: checkinBlockReason(pending, sessionId, revision, acpHost) }
	})

	pi.on("tool_result", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		// A nested closing result reaches the model only if the script returns
		// it. Preserve the swallowed-work reminder for the outer codemode result
		// too, so catch-and-confirm recovery cannot silently drop blocked work.
		if (event.parentToolCallId && isTodoWriteToolName(event.toolName)) {
			const reminder = extractBlockedWorkReminder(event.content)
			if (reminder) recordCodemodeBlockedWorkReminder(sessionId, event.parentToolCallId, reminder)
		}
		if (event.toolName === "codemode") {
			const reminder = consumeCodemodeBlockedWorkReminder(sessionId, event.toolCallId)
			if (reminder) {
				const alreadyIncluded = event.content.some((block) => block.type === "text" && block.text.includes(reminder))
				if (!alreadyIncluded) {
					return {
						// Trailing, so the script's own output keeps its leading header for
						// rendering and telemetry classification.
						content: [
							...event.content,
							{ type: "text" as const, text: `\n\n${codemodeBlockedWorkReminder(reminder)}` },
						],
						structuredContent: event.structuredContent,
					}
				}
			}
		}
		if (!consumeCheckinDeferral(sessionId, event.toolCallId)) return
		const pending = getPendingCheckins(sessionId)
		if (pending.length === 0 || !isCheckinEnforcementAvailable(pi)) return
		return {
			// Prepend the reminder so a bash result's terminal status line stays
			// last; telemetry classifies the final non-empty line.
			content: [
				{
					type: "text" as const,
					text: `${deferredCheckinReminder(pending, sessionId, getInputRevision(sessionId))}\n\n`,
				},
				...event.content,
			],
			structuredContent: event.structuredContent,
		}
	})

	pi.on("session_start", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		setSessionContext(sessionId, ctx)

		resetTodoWidgetState(ctx)
		ensureTodoWidget(ctx)

		// Publish the effective enforcement state for this session before the
		// first repaint (replaying restored lists may leave pending checks).
		setCheckinEnforcementActive(sessionId, isCheckinEnforcementAvailable(pi))

		unsubscribeTodoStore?.()
		unsubscribeTodoStore = subscribeTodoStore((details, emitterSessionId, context) => {
			// Telemetry and widget updates follow the *emitting* session: on
			// multi-session hosts the registering session's flags would
			// mislabel them.
			const sessionCtx = getSessionContext(emitterSessionId)
			// A real assistant or command write reconciles its scope against the
			// input revision captured when the write was admitted. Unattributed
			// writes (no context) do not reconcile —
			// they only invalidate prior reconciliation by bumping the list
			// version.
			let closedByWrite = false
			if (
				context &&
				(context.origin === "tool" || context.origin === "command") &&
				context.inputRevision !== undefined
			) {
				recordScopeReconciliation(details.scope, emitterSessionId, context.inputRevision)
				closedByWrite = reconcileCheckinScope(details.scope, emitterSessionId, context.inputRevision)
			}
			// Any write to a scope starts a new staleness epoch (re-arming
			// escalation for that scope) and resets only that list's counters —
			// pressure on other lists keeps accumulating (a step update must not
			// silence the neglected global list, and vice versa).
			resetScopeStaleness(details.scope, emitterSessionId)
			// A write that empties or fully completes a pending list clears its
			// check immediately — including unattributed background writes,
			// which do not reconcile — so neither surface keeps reporting an
			// obsolete pause until the next work call re-evaluates relevance.
			dropIrrelevantPending(emitterSessionId, getRelevantCheckinScopes(emitterSessionId))
			// A close without a model-facing todo result cannot claim the ledger:
			// the model may already have re-issued on the block reason alone, and
			// a later claim would prompt a second execution. Forfeit the reminder
			// instead — the block reason carries the re-issue duty on this path.
			if (context?.origin !== "tool" && getPendingCheckins(emitterSessionId).length === 0) {
				clearGateBlockedWork(emitterSessionId)
			}
			// One outcome per opening: emitted when the LAST pending list closes,
			// not once per list. A list emptied by the write closes silently —
			// the opening's steer_id is not left behind for a later opening to
			// inherit.
			if (closedByWrite && getPendingCheckins(emitterSessionId).length === 0) {
				const steerId = checkinSteerIds.get(emitterSessionId)
				emitSteerOutcome(pi, "todo_checkin", "complied", {
					method: "write",
					steerId,
					sessionId: emitterSessionId,
					interactive: sessionCtx?.hasUI ?? false,
				})
			}
			if (getPendingCheckins(emitterSessionId).length === 0) checkinSteerIds.delete(emitterSessionId)
			if (sessionCtx) syncTodoWidget(sessionCtx)
		})

		unsubscribeCheckinGate?.()
		unsubscribeCheckinGate = subscribeCheckinGate((sessionId, change) => {
			// Telemetry and widget updates follow the emitting session, not
			// the session whose session_start registered this listener.
			const sessionCtx = getSessionContext(sessionId)
			if (change.kind === "reconciled" && change.method === "confirm") {
				// A successful confirmation resets only that scope's staleness
				// epoch and schedule — like a write, but without a synthetic store
				// write.
				resetScopeStaleness(change.scope, sessionId)
				// One outcome per opening: the complied is emitted when the LAST
				// pending list closes, not once per list — and only when a check
				// actually closed (a confirmation with nothing pending just resets
				// the schedule).
				if (change.closed && getPendingCheckins(sessionId).length === 0) {
					const steerId = checkinSteerIds.get(sessionId)
					emitSteerOutcome(pi, "todo_checkin", "complied", {
						method: "confirm",
						steerId,
						sessionId,
						interactive: sessionCtx?.hasUI ?? false,
					})
					checkinSteerIds.delete(sessionId)
				}
			}
			if (change.kind === "confirm_mismatch") {
				emitSteerOutcome(pi, "todo_checkin", "repeated", {
					method: change.method,
					steerId: checkinSteerIds.get(sessionId),
					sessionId,
					interactive: sessionCtx?.hasUI ?? false,
				})
			}
			if (sessionCtx) syncTodoWidget(sessionCtx)
		})

		replayAndSync(ctx)
	})

	pi.on("session_tree", (_event, ctx) => {
		replayAndSync(ctx)
	})

	pi.on("tool_execution_end", (event, ctx) => {
		if (event.isError) return
		const sessionId = ctx.sessionManager.getSessionId()

		// Confirm calls (todos({confirm})) are neither a write nor work: they
		// do not satisfy early-nudge adoption and never increment work or
		// staleness counters. Checked FIRST: confirmed or not, the call made
		// no store change and must not count for anything.
		if (isTodoWriteToolName(event.toolName) && isTodoConfirmResult(event.result?.details)) return

		// A todo write within the nudge-outcome window = the model complied
		// with the early nudge.
		if (isTodoWriteToolName(event.toolName)) {
			if (getEarlyNudgeFiredAt(sessionId) !== undefined) {
				clearEarlyNudgeFired(sessionId)
				emitSteerOutcome(pi, "todo_early_nudge", "complied", {
					interactive: ctx.hasUI,
					sessionId,
				})
			}
			return
		}

		// submit_plan ends the turn for user review — the plan handoff is a
		// request boundary for todo hygiene (see armPlanSubmissionCheckin).
		// Like a confirm, the submission is neither write nor work: it
		// never increments the counters, so a model that pairs its final todo
		// write with submit_plan stays suppressed.
		if (event.toolName === SUBMIT_PLAN_TOOL_NAME) {
			armPlanSubmissionCheckin(pi, sessionId, ctx.hasUI)
			return
		}

		// Always count non-todo tool calls for the one-shot early nudge —
		// it tracks work done without a todo list, so it must increment even
		// when no todos exist (opposite of the staleness counter below).
		bumpWorkToolCalls(sessionId)

		// One-shot early nudge: if the session has done several non-todo tool
		// calls and never created a todo list, send a single hidden message
		// suggesting the model create one. Fires once per session, never recurs.
		if (!hasEverHadTodos(sessionId) && !hasTodoNudgeFired(sessionId)) {
			const count = getWorkToolCalls(sessionId)
			if (count >= TODO_EARLY_NUDGE_THRESHOLD) {
				if (!isSteerDisabled("todo_early_nudge")) {
					markTodoNudgeFired(sessionId)
					pi.sendMessage(hiddenTodoMessage(TODO_EARLY_NUDGE_MESSAGE), { deliverAs: "steer" })
					emitSteerFired(pi, "todo_early_nudge", "early_nudge", {
						interactive: ctx.hasUI,
						sessionId: ctx.sessionManager.getSessionId(),
					})
					markEarlyNudgeFired(sessionId, count)
				}
			}
		}

		// Nudge outcome tracking: after the early nudge, watch the
		// next N non-todo tool calls. A todo write within the window is
		// "complied"; the window expiring without a todo list is "repeated".
		const nudgeFiredAt = getEarlyNudgeFiredAt(sessionId)
		if (nudgeFiredAt !== undefined && !hasEverHadTodos(sessionId)) {
			if (getWorkToolCalls(sessionId) - nudgeFiredAt >= EARLY_NUDGE_OUTCOME_WINDOW) {
				clearEarlyNudgeFired(sessionId)
				emitSteerOutcome(pi, "todo_early_nudge", "repeated", {
					interactive: ctx.hasUI,
					sessionId,
				})
			}
		}

		// Global-list staleness pressure, computed from the same check-in
		// relevance set so the two policies cannot drift. A write to the global
		// list clears its own accumulated pressure.
		for (const scope of getRelevantCheckinScopes(sessionId)) {
			const count = bumpToolCallsSinceTodoWrite(scope, sessionId)
			const scopeKey = getTodoScopeKey(scope)

			// Staleness pressure as bounded recurring steers, not as volatile text
			// inside the persisted state block (which must stay byte-identical
			// between real writes for prefix-cache stability).
			stalenessTracker.fireInterval({
				sessionId,
				scopeKey,
				count,
				interval: TODO_STALENESS_INTERVAL,
				send: (boundary) => {
					if (pendingStaleness.get(sessionId)?.has(scopeKey)) return false
					const text = stalenessIndicator(count, scope)
					if (!text) return false
					// Delivery, not intent: a kill-switch-suppressed reminder must
					// not count as delivered — otherwise escalation could open with
					// no warning ever reaching the model.
					const sent = sendHiddenSteer(
						pi,
						TODO_STALENESS_CUSTOM_TYPE,
						text,
						{ reason: "staleness", threshold: boundary, scope },
						{ steerKind: "todo_staleness", interactive: ctx.hasUI, sessionId },
					)
					if (sent) {
						const scopes = pendingStaleness.get(sessionId) ?? new Set<string>()
						scopes.add(scopeKey)
						pendingStaleness.set(sessionId, scopes)
					}
					return sent
				},
			})

			// Staleness escalation: a list that aged past CHECKIN_HARD_THRESHOLD
			// while ignoring a delivered boundary-30+ reminder opens the
			// check-in gate — bounded to one opening per scope write-epoch and
			// two per user request. The routine user-input check is never
			// budget-limited.
			if (count >= CHECKIN_HARD_THRESHOLD && isCheckinEnforcementAvailable(pi)) {
				const deliveredBoundary = stalenessTracker.highestDelivered(sessionId, scopeKey)
				if (
					deliveredBoundary !== undefined &&
					deliveredBoundary >= CHECKIN_DELIVERED_BOUNDARY_REQUIRED &&
					!hasStalenessGateOpened(scope, sessionId) &&
					canOpenStalenessGate(sessionId, getInputRevision(sessionId))
				) {
					const revision = getInputRevision(sessionId)
					markStalenessGateOpened(scope, sessionId)
					recordStalenessOpening(sessionId, revision)
					// A scope already pending for user input gets the additional
					// reason without a duplicate message; the next blocked work tool
					// carries the instructions.
					addStalenessPending(scope, sessionId, revision)
					const steerId = emitSteerFired(pi, "todo_checkin", "staleness", { interactive: ctx.hasUI, sessionId })
					if (steerId) checkinSteerIds.set(sessionId, steerId)
				}
			}
		}
	})

	pi.on("turn_end", (event, ctx) => {
		clearCheckinDeferrals(ctx.sessionManager.getSessionId())
		clearCodemodeParentCalls(ctx.sessionManager.getSessionId())
		const message = event.message
		// Role check first: isRecord narrows to the only Record-assignable
		// union member (toolResult) under upstream pi's message types.
		if (message.role !== "assistant") return
		if (message.stopReason === "aborted" || message.stopReason === "error") {
			demoteStaleInProgress(pi, ctx)
			syncTodoWidget(ctx)
			return
		}
		if ((event.toolResults as readonly unknown[]).length > 0 || ctx.hasPendingMessages?.()) return
		syncTodoWidget(ctx)
		if (message.stopReason !== "stop" || isAwaitingUserAnswer(message)) return
		const todos = getTodosForScope(GLOBAL_TODO_SCOPE, ctx.sessionManager.getSessionId()).filter(
			(todo) => todo.status === TODO_STATUS.PENDING || todo.status === TODO_STATUS.IN_PROGRESS,
		)
		if (todos.length === 0 || !pi.getActiveTools().some(isTodoWriteToolName)) return
		const branch = ctx.sessionManager.getBranch()
		const request = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user")
		// Persisted history bounds cleanup per user request, even after todo writes or replay.
		if (
			request < 0 ||
			branch
				.slice(request + 1)
				.some((entry) => entry.type === "custom_message" && entry.customType === TODO_CLOSURE_CUSTOM_TYPE)
		)
			return
		// Suppression: the global list was already reconciled against the
		// latest accepted user input (real write or confirmation), and nothing
		// has invalidated that since — a duplicate cleanup turn would only
		// repeat that check. Requests without prior work tools already
		// qualified before; removing the work-tool guard extends the same
		// bounded check to conversational requests with old unfinished todos.
		if (isScopeReconciledForLatestInput(GLOBAL_TODO_SCOPE, ctx.sessionManager.getSessionId())) return
		const ferment = restoreFermentV2(
			branch.flatMap((entry) =>
				entry.type === "custom" && entry.customType === FERMENT_V2_CUSTOM_ENTRY_TYPE ? [entry.data] : [],
			),
		)
		if (ferment && ferment.status !== FERMENT_V2_STATUS.COMPLETE) return
		sendHiddenSteer(
			pi,
			TODO_CLOSURE_CUSTOM_TYPE,
			`The turn ended with unfinished todos. Check bookkeeping against the work already done in this conversation. Use only todo tools if corrections are needed: mark fully finished work completed with todos update, drop obsolete items with todos remove. Preserve deferred, blocked, uncertain, and awaiting-approval work; do not claim an abandoned approach succeeded. Do not perform task work, request approval, or repeat the final answer. If nothing needs correcting, stop.\n\n${JSON.stringify(todos)}`,
			{ reason: "terminal-turn-closure" },
		)
	})

	pi.on("session_shutdown", (_event, ctx) => {
		unsubscribeTodoStore?.()
		unsubscribeTodoStore = undefined
		unsubscribeCheckinGate?.()
		unsubscribeCheckinGate = undefined
		disposeTodoWidget(ctx)
		// Crowding claims are process-global; drop any whose owner never released
		// (e.g. a questionnaire still open when the session ended).
		clearTodoCrowding()

		const sessionId = ctx.sessionManager.getSessionId()
		deleteSessionContext(sessionId)
		// Remove this session's staleness bookkeeping; other sessions on the
		// same host are unaffected.
		clearToolCallsSinceTodoWriteForSession(sessionId)
		stalenessTracker.clearSession(sessionId)
		pendingStaleness.delete(sessionId)
		deferredCheckinInputs.delete(sessionId)
		recentImmediateInputs.delete(sessionId)
		checkinSteerIds.delete(sessionId)
		disposeCheckinGateSession(sessionId)
		disposeSessionReconciliation(sessionId)
	})
}
