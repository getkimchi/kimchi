/**
 * Check-in gate: pending todo reconciliation per session and scope.
 *
 * Two triggers, one reconciliation mechanism:
 * - `user_input` (routine): genuine user input may change the course of
 *   action, so relevant unfinished lists require reconciliation (a real
 *   write or an explicit confirmation) before further work tools are
 *   admitted. This is a request-boundary check, not a rare escalation, and
 *   is not budget-limited.
 * - `staleness` (escalation): a list that has aged past
 *   CHECKIN_HARD_THRESHOLD work calls while ignoring delivered reminders
 *   escalates to the same gate, bounded by two openings per user request
 *   and one opening per scope write-epoch.
 *
 * Enforcement lives in index.ts (the `tool_call` hook); this module owns
 * the bookkeeping: pending checks, staleness epoch flags, the request-wide
 * opening budget, and change subscriptions for surfaces (widget, ACP plans).
 * All state is volatile and disposed with its session — it never touches
 * the persisted todo state block.
 */
import { getInputRevision, isScopeReconciledForRevision } from "./reconciliation.js"
import { getTodoScopeKey } from "./scope.js"
import { GLOBAL_TODO_SCOPE, getTodosForScope } from "./store.js"
import { TODO_STATUS, type TodoScope } from "./types.js"

/** Work-call count at which a neglected list escalates to the gate. */
export const CHECKIN_HARD_THRESHOLD = 50

/** A delivered reminder at this boundary or later (the stronger wording)
 *  is required before staleness escalation. */
export const CHECKIN_DELIVERED_BOUNDARY_REQUIRED = 30

/** Maximum staleness-gate openings per user request. The routine
 *  user_input check is never budget-limited. */
export const CHECKIN_STALENESS_OPENINGS_PER_REQUEST = 2

/** First-line prefix of the gate's block reason, shared by its author
 *  (index.ts) and its classifiers (telemetry) so the text contract has a
 *  single source of truth. */
export const TODO_CHECKIN_BLOCK_PREFIX = "⏸ Todo check-in pending (input revision "

/** True for the harness-owned reminder prepended to a deferred call's result.
 *  Telemetry strips this block before classifying the tool's own output. */
export function isCheckinDeferralReminder(text: string): boolean {
	return text.startsWith(TODO_CHECKIN_BLOCK_PREFIX) && text.includes("This expensive tool call was admitted")
}

export type CheckinReason = "user_input" | "staleness" | "plan_submission"

export interface CheckinPending {
	scope: TodoScope
	reasons: ReadonlySet<CheckinReason>
	/** Input revision the check is pending against. */
	inputRevision: number
}

/** Change notification for surfaces (widget repaint, ACP plan metadata). */
export type CheckinGateChange =
	| { kind: "pending" }
	| { kind: "reconciled"; scope: TodoScope; method: "write" | "confirm"; closed: boolean }
	| { kind: "confirm_mismatch"; scope: TodoScope; method: "stale_revision" }
	| { kind: "enforcement"; active: boolean }

interface PendingEntry {
	scope: TodoScope
	reasons: Set<CheckinReason>
	inputRevision: number
}

interface SessionGateState {
	pendingByScope: Map<string, PendingEntry>
	/** Scope keys whose staleness gate already opened in this write-epoch. */
	stalenessOpenedEpochs: Set<string>
	/** Staleness openings consumed in the current user request. */
	stalenessOpenings: number
	/** Input revision the opening budget belongs to. */
	stalenessOpeningsRevision: number
	/** Whether enforcement is currently active (resource enabled, kill
	 *  switch off, reconciliation tools available). Pending checks are
	 *  preserved while inactive — only their publication is suppressed, so
	 *  re-enablement re-surfaces the unreconciled input. */
	enforcementActive: boolean
	/** Tool calls this session's gate blocked. Recorded at block time so
	 *  transcript renderers can anchor the collapsed gate display on
	 *  harness-owned provenance that tool output cannot forge. Entries are
	 *  kept for the session (their transcript rows stay collapsed) and
	 *  disposed with it. */
	blockedToolCalls: Set<string>
	/** Expensive calls admitted while a check remains pending. Each marker is
	 * consumed by that call's tool_result so its reminder is delivered once. */
	deferredToolCalls: Set<string>
	/** Whether this pending-check opening already used its one deferral.
	 *  Transition table:
	 *  - set: deferCheckinForToolCall (admission gate, pending non-empty)
	 *  - cleared: reconcileCheckinScope (last scope closes),
	 *    dropIrrelevantPending (last relevant scope drops),
	 *    markCheckinPending (0->N opening), and clearCheckinDeferrals
	 *    (turn_end reclaims an undelivered marker).
	 *  One deferral per opening is deliberate; unlike the staleness budget it
	 *  does not reset when a newer input revision updates the same check. */
	deferralUsed: boolean
	/** One-line descriptions of work calls blocked while checks were
	 *  pending, drained into the re-issue reminder when the gate closes
	 *  (all checks resolved). Kept separate from blockedToolCalls: that set
	 *  serves transcript rendering for the session's lifetime, while this
	 *  ledger exists only until a closing surface has reminded the model —
	 *  a blocked call the model never re-issues is lost work otherwise. */
	blockedWork: string[]
}

const gateStates = new Map<string, SessionGateState>()
const gateListeners = new Set<(sessionId: string, change: CheckinGateChange) => void>()

/** Admitted codemode parents and any closing reminders they have emitted.
 * Undefined values track the wrapper without claiming a reminder. */
const pendingCodemodeReminders = new Map<string, Map<string, string | undefined>>()

/** Reset the one-deferral budget whenever the pending set is empty. */
function resetDeferralIfIdle(state: SessionGateState): void {
	if (state.pendingByScope.size === 0) state.deferralUsed = false
}

function sessionState(sessionId: string): SessionGateState {
	let state = gateStates.get(sessionId)
	if (!state) {
		state = {
			pendingByScope: new Map(),
			stalenessOpenedEpochs: new Set(),
			stalenessOpenings: 0,
			stalenessOpeningsRevision: 0,
			enforcementActive: true,
			blockedToolCalls: new Set(),
			deferredToolCalls: new Set(),
			deferralUsed: false,
			blockedWork: [],
		}
		gateStates.set(sessionId, state)
	}
	return state
}

function notify(sessionId: string, change: CheckinGateChange): void {
	for (const listener of [...gateListeners]) {
		try {
			listener(sessionId, change)
		} catch (error) {
			console.error("Check-in gate listener failed:", error)
		}
	}
}

/** The global list when it has unfinished items (pending, in_progress, or
 *  blocked). Empty and fully completed lists create no check-in gate. */
export function getRelevantCheckinScopes(sessionId: string): TodoScope[] {
	return getTodosForScope(GLOBAL_TODO_SCOPE, sessionId).some((todo) => todo.status !== TODO_STATUS.COMPLETED)
		? [GLOBAL_TODO_SCOPE]
		: []
}

/** Mark scopes as requiring reconciliation against `inputRevision`.
 *  Pending checks coalesce per scope; a newer revision supersedes an older
 *  one (confirmation against the older revision cannot unlock work). The
 *  reason distinguishes the trigger for surfaces and telemetry — `user_input`
 *  (a request boundary: new user direction) or `plan_submission` (the
 *  submit_plan handoff: work completed while finalizing the plan is not yet
 *  reflected) — without changing the reconciliation contract. */
export function markCheckinPending(
	scopes: readonly TodoScope[],
	sessionId: string,
	inputRevision: number,
	reason: CheckinReason = "user_input",
): void {
	if (scopes.length === 0) return
	const state = sessionState(sessionId)
	// A new opening starts with its one deferral available again.
	resetDeferralIfIdle(state)
	let changed = false
	for (const scope of scopes) {
		const scopeKey = getTodoScopeKey(scope)
		const existing = state.pendingByScope.get(scopeKey)
		if (existing) {
			if (inputRevision >= existing.inputRevision) {
				if (inputRevision > existing.inputRevision || !existing.reasons.has(reason)) changed = true
				existing.inputRevision = inputRevision
				existing.reasons.add(reason)
			}
			continue
		}
		state.pendingByScope.set(scopeKey, {
			scope,
			reasons: new Set([reason]),
			inputRevision,
		})
		changed = true
	}
	if (changed) notify(sessionId, { kind: "pending" })
}

/** Add the staleness reason to a scope's pending check. A scope already
 *  pending for user input gets the additional reason without a duplicate
 *  message. */
export function addStalenessPending(scope: TodoScope, sessionId: string, inputRevision: number): void {
	const state = sessionState(sessionId)
	const scopeKey = getTodoScopeKey(scope)
	const existing = state.pendingByScope.get(scopeKey)
	if (existing) {
		existing.reasons.add("staleness")
		existing.inputRevision = Math.max(existing.inputRevision, inputRevision)
	} else {
		state.pendingByScope.set(scopeKey, {
			scope,
			reasons: new Set(["staleness"]),
			inputRevision,
		})
	}
	notify(sessionId, { kind: "pending" })
}

/** Reconcile a scope: closes its pending check when the reconciliation
 *  acknowledges at least the pending input revision (a write admitted
 *  before newer user input cannot satisfy the newer check). Returns
 *  whether a pending check closed.
 *
 *  The method asymmetry is deliberate: a write only publishes when a
 *  check actually closed (its staleness resets ride the store-change
 *  subscribers), while a confirmation always publishes — there is no
 *  store write, so the `reconciled` notification doubles as the trigger
 *  that resets the scope's staleness schedule even when no check was
 *  pending. Confirming an accurate list at call 23 restarts the reminder
 *  cadence just like a write would; only a confirmation against an older
 *  revision than a pending check's is refused (stale acknowledgement). */
export function reconcileCheckinScope(
	scope: TodoScope,
	sessionId: string,
	inputRevision: number,
	method: "write" | "confirm" = "write",
): boolean {
	const state = sessionState(sessionId)
	const scopeKey = getTodoScopeKey(scope)
	const existing = state.pendingByScope.get(scopeKey)
	if (existing && existing.inputRevision > inputRevision) return false
	const closed = existing !== undefined
	if (closed) {
		state.pendingByScope.delete(scopeKey)
		// The write-epoch flag resets with the epoch: a reconciled list may
		// escalate again in a later epoch if it is neglected again.
		state.stalenessOpenedEpochs.delete(scopeKey)
		resetDeferralIfIdle(state)
	}
	if (closed || method === "confirm") {
		notify(sessionId, { kind: "reconciled", scope, method, closed })
	}
	return closed
}

/** Report a failed confirmation attempt (a stale input revision — the
 *  confirm payload is revision-only, so a content mismatch cannot exist).
 *  Checks stay pending. */
export function reportConfirmMismatch(scope: TodoScope, sessionId: string, method: "stale_revision"): void {
	notify(sessionId, { kind: "confirm_mismatch", scope, method })
}

/** Drop pending entries for scopes that are no longer relevant (the list
 *  was emptied or fully completed). */
export function dropIrrelevantPending(sessionId: string, relevant: readonly TodoScope[]): void {
	const state = sessionState(sessionId)
	if (state.pendingByScope.size === 0) return
	const relevantKeys = new Set(relevant.map((scope) => getTodoScopeKey(scope)))
	let changed = false
	for (const scopeKey of [...state.pendingByScope.keys()]) {
		if (!relevantKeys.has(scopeKey)) {
			state.pendingByScope.delete(scopeKey)
			state.stalenessOpenedEpochs.delete(scopeKey)
			changed = true
		}
	}
	resetDeferralIfIdle(state)
	if (changed) notify(sessionId, { kind: "pending" })
}

/** All pending checks for the session. */
export function getPendingCheckins(sessionId: string): CheckinPending[] {
	const state = gateStates.get(sessionId)
	if (!state) return []
	return [...state.pendingByScope.values()].map((entry) => ({
		scope: entry.scope,
		reasons: entry.reasons,
		inputRevision: entry.inputRevision,
	}))
}

/** The pending checks surfaces should publish: the raw checks, but only
 *  while enforcement is active. When enforcement is released (resource
 *  disabled, kill switch, no reconciliation tools) work flows — showing a
 *  pause would be false; the raw checks are preserved for re-enablement. */
export function getEffectivePendingCheckins(sessionId: string): CheckinPending[] {
	const state = gateStates.get(sessionId)
	if (!state?.enforcementActive) return []
	return getPendingCheckins(sessionId)
}

export function hasEffectivePendingCheckin(sessionId: string): boolean {
	return getEffectivePendingCheckins(sessionId).length > 0
}

/** Publish the effective enforcement state for the session. Flips notify
 *  subscribers so the widget and ACP metadata repaint; the raw pending
 *  checks (and their revisions) are preserved either way. */
export function setCheckinEnforcementActive(sessionId: string, active: boolean): void {
	const state = sessionState(sessionId)
	if (state.enforcementActive === active) return
	state.enforcementActive = active
	notify(sessionId, { kind: "enforcement", active })
}

/** True when the scope's list was reconciled against the session's latest
 *  accepted input and has not changed since (work tool completion does not
 *  invalidate it — reconciling then working is the normal flow). */
export function isScopeCheckedIn(scope: TodoScope, sessionId: string): boolean {
	return isScopeReconciledForRevision(scope, sessionId, getInputRevision(sessionId))
}

/** True when the scope currently has a pending check. */
export function isCheckinPending(scope: TodoScope, sessionId: string): boolean {
	return gateStates.get(sessionId)?.pendingByScope.has(getTodoScopeKey(scope)) ?? false
}

// ── Staleness escalation bookkeeping ────────────────────────────────────────

/** True when a staleness gate has already opened for this scope in the
 *  current write-epoch. */
export function hasStalenessGateOpened(scope: TodoScope, sessionId: string): boolean {
	return gateStates.get(sessionId)?.stalenessOpenedEpochs.has(getTodoScopeKey(scope)) ?? false
}

/** Mark that the staleness gate opened for this scope in this epoch. */
export function markStalenessGateOpened(scope: TodoScope, sessionId: string): void {
	sessionState(sessionId).stalenessOpenedEpochs.add(getTodoScopeKey(scope))
}

/** Start a new staleness epoch for a scope (any write or confirmation to
 *  the list re-arms escalation). */
export function resetScopeEpoch(scope: TodoScope, sessionId: string): void {
	const state = gateStates.get(sessionId)
	if (state) state.stalenessOpenedEpochs.delete(getTodoScopeKey(scope))
}

/** True when fewer than CHECKIN_STALENESS_OPENINGS_PER_REQUEST gates have
 *  opened in the user request that `inputRevision` belongs to. A new
 *  request (later revision) resets the budget. */
export function canOpenStalenessGate(sessionId: string, inputRevision: number): boolean {
	const state = sessionState(sessionId)
	if (state.stalenessOpeningsRevision !== inputRevision) return true
	return state.stalenessOpenings < CHECKIN_STALENESS_OPENINGS_PER_REQUEST
}

/** Consume one opening from the request's staleness budget. */
export function recordStalenessOpening(sessionId: string, inputRevision: number): void {
	const state = sessionState(sessionId)
	if (state.stalenessOpeningsRevision !== inputRevision) {
		state.stalenessOpenings = 0
		state.stalenessOpeningsRevision = inputRevision
	}
	state.stalenessOpenings += 1
}

// ── Gate-blocked and deferred tool call registries ──────────────────────────

/** Admit a generated expensive call without losing the still-pending check.
 *  Returns false when this pending-check opening already used its one deferral. */
export function deferCheckinForToolCall(sessionId: string, toolCallId: string): boolean {
	const state = sessionState(sessionId)
	if (state.deferralUsed) return false
	state.deferralUsed = true
	state.deferredToolCalls.add(toolCallId)
	return true
}

/** Consume the result-time reminder for an expensive admitted call. */
export function consumeCheckinDeferral(sessionId: string, toolCallId: string): boolean {
	return gateStates.get(sessionId)?.deferredToolCalls.delete(toolCallId) ?? false
}

/** Reclaim markers whose calls did not produce a result before the turn ended.
 *  An undelivered marker means the reminder never reached the model, so the
 *  opening's one-deferral budget is restored with it. */
export function clearCheckinDeferrals(sessionId: string): void {
	const state = gateStates.get(sessionId)
	if (!state || state.deferredToolCalls.size === 0) return
	state.deferredToolCalls.clear()
	state.deferralUsed = false
}

/** Record a tool call the gate blocked. Written only from the gate's
 *  tool_call hook — harness knowledge the transcript renderer can trust.
 *  `description` is the one-line summary of the swallowed work call for
 *  the closing surface's re-issue reminder (see claimGateBlockedWork). */
export function recordGateBlockedToolCall(sessionId: string, toolCallId: string, description?: string): void {
	const state = sessionState(sessionId)
	state.blockedToolCalls.add(toolCallId)
	if (description !== undefined) state.blockedWork.push(description)
}

/** Drop all unclaimed blocked-work descriptions. Called when a check closes
 *  with no model-facing todo result to claim the ledger on (a command write
 *  or an unattributed background write): the model saw the block reason and
 *  may already have re-issued on its own, so a later claim would prompt a
 *  second execution of work that already ran. The block reason remains the
 *  carrier of the re-issue duty on that path. */
export function clearGateBlockedWork(sessionId: string): void {
	const state = gateStates.get(sessionId)
	if (state) state.blockedWork = []
}

/** Take the work calls blocked while checks were pending, for the closing
 *  surface's re-issue reminder. Returns nothing while any check is still
 *  pending (work remains gated; the reminder belongs to the close that
 *  admits work again) and drains only once, so each swallowed call is
 *  named exactly one time. */
export function claimGateBlockedWork(sessionId: string): string[] {
	const state = gateStates.get(sessionId)
	if (!state || state.pendingByScope.size > 0) return []
	const blocked = state.blockedWork
	state.blockedWork = []
	return blocked
}

export function trackCodemodeParentCall(sessionId: string, toolCallId: string): void {
	let reminders = pendingCodemodeReminders.get(sessionId)
	if (!reminders) {
		reminders = new Map<string, string | undefined>()
		pendingCodemodeReminders.set(sessionId, reminders)
	}
	reminders.set(toolCallId, undefined)
}

/** Reclaim all parent markers after every turn, including wrappers that
 *  aborted before a result could carry their reminders. */
export function clearCodemodeParentCalls(sessionId: string): void {
	pendingCodemodeReminders.delete(sessionId)
}

/** Preserve a nested closing reminder only when its parent is a real admitted
 *  codemode call. Nested tools used by other parents cannot retain reminders. */
export function recordCodemodeBlockedWorkReminder(sessionId: string, parentToolCallId: string, reminder: string): void {
	if (reminder.length === 0) return
	const reminders = pendingCodemodeReminders.get(sessionId)
	if (!reminders?.has(parentToolCallId)) return
	reminders.set(parentToolCallId, reminder)
}

/** Deliver a nested closing reminder with its outer result exactly once.
 *  Consuming also prevents a replayed outer result from adding it twice. */
export function consumeCodemodeBlockedWorkReminder(sessionId: string, toolCallId: string): string | undefined {
	const reminders = pendingCodemodeReminders.get(sessionId)
	if (!reminders?.has(toolCallId)) return undefined
	const reminder = reminders.get(toolCallId)
	reminders.delete(toolCallId)
	if (reminders.size === 0) pendingCodemodeReminders.delete(sessionId)
	return reminder
}

/** True when the gate blocked this tool call in any live session. Tool call
 *  ids are one-shot and unique, so cross-session lookup cannot collide (the
 *  render context carries no session id); entries are disposed with their
 *  owning session. */
export function isGateBlockedToolCall(toolCallId: string): boolean {
	for (const state of gateStates.values()) {
		if (state.blockedToolCalls.has(toolCallId)) return true
	}
	return false
}

// ── Subscriptions and lifecycle ───────────────────────────────────────────────

export function subscribeCheckinGate(listener: (sessionId: string, change: CheckinGateChange) => void): () => void {
	gateListeners.add(listener)
	return () => {
		gateListeners.delete(listener)
	}
}

/** Replay / branch changes: pending checks and staleness bookkeeping are
 *  rebuilt from the restored state — relevant unfinished lists require
 *  reconciliation before resumed work. Historical messages are not fresh
 *  input (the input revision is not advanced). */
export function handleCheckinReplay(sessionId: string): void {
	gateStates.delete(sessionId)
	notify(sessionId, { kind: "pending" })
}

/** Shutdown disposal: removes all gate state for the session without
 *  affecting other sessions on the same host. */
export function disposeCheckinGateSession(sessionId: string): void {
	gateStates.delete(sessionId)
	pendingCodemodeReminders.delete(sessionId)
}

/** Test-only: reset all gate state. */
export function __resetCheckinGate(): void {
	gateStates.clear()
	pendingCodemodeReminders.clear()
}
