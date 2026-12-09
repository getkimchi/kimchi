import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { announceQueuedTurn, type CommandTurnTracker } from "../../shared/command-turn-tracker.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { isFermentRunnable, isModeAllowed } from "../permissions/policy.js"
import { git } from "./git.js"
import { appendFermentRun, currentFermentRun, endFermentRun, type FermentRun } from "./state.js"
import { fermentRunEnded, fermentRunStarted } from "./telemetry.js"

export type FermentStartResult = { started: true } | { started: false; reason: string }

export interface PendingFermentRun {
	id: string
	objective: string
	trigger: FermentRun["trigger"]
	replacedPrevious: boolean
	commandTurn?: CommandTurnTracker
}

interface FermentStartOptions {
	promptForObjective?: boolean
	onRunEnd?: (run: FermentRun) => void
}

const pendingRuns = new Map<string, PendingFermentRun>()

export function pendingFermentRun(sessionId: string): PendingFermentRun | undefined {
	return pendingRuns.get(sessionId)
}

export function takePendingFermentRun(sessionId: string): PendingFermentRun | undefined {
	const pending = pendingRuns.get(sessionId)
	pendingRuns.delete(sessionId)
	return pending
}

export function cancelPendingFermentRun(sessionId: string): void {
	pendingRuns.get(sessionId)?.commandTurn?.cancel()
	pendingRuns.delete(sessionId)
}

const OBJECTIVE_PROMPT_TITLE = "🍺  What would you like to ferment?"
const OBJECTIVE_PROMPT_PLACEHOLDER = "e.g. 'Rewrite login flow' or 'Add OAuth support'"

function refuse(ctx: ExtensionContext, reason: string, severity: "info" | "error"): FermentStartResult {
	notifyUser(ctx, reason, severity)
	return { started: false, reason }
}

function canPromptForObjective(ctx: ExtensionContext): boolean {
	return ctx.hasUI && ctx.mode === "tui" && Boolean(ctx.ui.editor)
}

async function promptForObjective(ctx: ExtensionContext): Promise<string | undefined> {
	const typed = await ctx.ui.editor?.(`${OBJECTIVE_PROMPT_TITLE}\n${OBJECTIVE_PROMPT_PLACEHOLDER}`, "")
	return typed?.trim() ? typed : undefined
}

function status(run: FermentRun): string {
	const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(run.startedAt)) / 60_000))
	return `/ferment run active for ${minutes} min: ${run.objective.slice(0, 80)}. /ferment stop to end it.`
}

/** Start run bookkeeping when a pending objective becomes the next ordinary user message. */
export async function activateFermentObjective(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	pending: PendingFermentRun,
): Promise<FermentRun> {
	const sessionId = ctx.sessionManager.getSessionId()
	const startHead = await git(ctx.cwd, ["rev-parse", "HEAD"], undefined)
		.then((head) => head.trim() || null)
		.catch(() => null)
	let switchedToAuto = false
	const permission = getPermissionMode(sessionId)
	if (permission?.mode === "default" && isModeAllowed("auto")) {
		setPermissionMode(sessionId, { mode: "auto", initiatedBy: "system", source: "runtime" })
		switchedToAuto = true
	} else if (permission?.mode === "default") {
		notifyUser(ctx, "Your organization's policy doesn't allow auto mode; /ferment will ask before pushing.", "warning")
	}
	const run: FermentRun = {
		id: pending.id,
		objective: pending.objective,
		trigger: pending.trigger,
		startedAt: new Date().toISOString(),
		startHead,
		switchedToAuto,
	}
	appendFermentRun(pi, sessionId, run)
	fermentRunStarted(pi, run, pending.replacedPrevious)
	return run
}

export async function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
	options?: FermentStartOptions,
): Promise<FermentStartResult> {
	if (isAgentWorker()) return { started: false, reason: "Ferment is unavailable in agent workers." }
	if (ctx.mode === "print" || ctx.mode === "json")
		return refuse(ctx, "Ferment runs in the interactive terminal UI or an IDE client.", "error")

	const sessionId = ctx.sessionManager.getSessionId()
	const active = currentFermentRun(sessionId)
	if (trigger === "command" && objective.trim().toLowerCase() === "stop") {
		const pending = pendingFermentRun(sessionId)
		if (!active && !pending) return refuse(ctx, "No /ferment run is active.", "info")
		if (pending) cancelPendingFermentRun(sessionId)
		if (active) {
			const ended = endFermentRun(pi, sessionId, active, "stopped")
			options?.onRunEnd?.(ended)
			fermentRunEnded(pi, ended, "stopped")
		}
		notifyUser(ctx, "Stopped the /ferment run. The session continues as normal; nothing was undone.", "info")
		return { started: false, reason: "stopped" }
	}
	if (!objective.trim() && active) return refuse(ctx, status(active), "info")
	if (getPermissionMode(sessionId)?.mode === "plan")
		return refuse(ctx, "Leave Plan mode to start a /ferment run.", "error")
	if (!isFermentRunnable())
		return refuse(ctx, "Your organization's policy only allows plan mode — ferment cannot run.", "error")

	if (!objective.trim() && options?.promptForObjective && canPromptForObjective(ctx)) {
		const typed = await promptForObjective(ctx)
		if (typed === undefined) return { started: false, reason: "No objective given." }
		objective = typed
	}
	if (!objective.trim()) return refuse(ctx, "Usage: /ferment <what to build or fix>", "info")

	const previous = currentFermentRun(sessionId)
	const previousPending = pendingFermentRun(sessionId)
	if (previous || previousPending) {
		const kind = previous ? "active" : "pending"
		const replace = await ctx.ui.confirm(`Replace the ${kind} /ferment run?`, "The new objective starts a new run.")
		if (!replace) return { started: false, reason: `${kind === "active" ? "Active" : "Pending"} /ferment run kept.` }
		if (previousPending) cancelPendingFermentRun(sessionId)
		if (previous) {
			const replaced = endFermentRun(pi, sessionId, previous, "replaced")
			options?.onRunEnd?.(replaced)
			fermentRunEnded(pi, replaced, "replaced")
		}
	}

	const draft = {
		id: randomUUID(),
		objective,
		trigger,
		replacedPrevious: previous !== undefined,
	}
	if (!ctx.isIdle()) {
		const commandTurn = announceQueuedTurn(sessionId)
		pendingRuns.set(sessionId, { ...draft, commandTurn })
		return { started: true }
	}
	await activateFermentObjective(pi, ctx, draft)
	pi.sendUserMessage(objective)
	announceQueuedTurn(sessionId)
	return { started: true }
}
