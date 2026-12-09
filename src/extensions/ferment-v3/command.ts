import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { announceQueuedTurn } from "../../shared/command-turn-tracker.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { isFermentRunnable, isModeAllowed } from "../permissions/policy.js"
import { NotAGitRepositoryError, readBaseline } from "./completion.js"
import { appendFermentRun, currentFermentRun, endFermentRun, type FermentRun } from "./state.js"
import { fermentRunStarted } from "./telemetry.js"

export interface FermentStartPreparation {
	sessionId: string
	objective: string
	trigger: FermentRun["trigger"]
	baseline: FermentRun["baseline"]
	previous?: FermentRun
}

export type FermentStartResult = { started: true } | { started: false; reason: string }
type PreparationResult = { started: true; preparation: FermentStartPreparation } | { started: false; reason: string }

function refuse(ctx: ExtensionContext, reason: string, severity: "info" | "warning" | "error"): PreparationResult {
	notifyUser(ctx, reason, severity)
	return { started: false, reason }
}

const OBJECTIVE_PROMPT_TITLE = "🍺  What would you like to ferment?"
const OBJECTIVE_PROMPT_PLACEHOLDER = "e.g. 'Rewrite login flow' or 'Add OAuth support'"

function canPromptForObjective(ctx: ExtensionContext): boolean {
	return ctx.hasUI && Boolean(ctx.mode === "tui" ? ctx.ui.editor : ctx.ui.input)
}

/** Asks what to ferment. Undefined or blank means the user cancelled or typed nothing. */
async function promptForObjective(ctx: ExtensionContext): Promise<string | undefined> {
	const typed =
		ctx.mode === "tui"
			? await ctx.ui.editor?.(`${OBJECTIVE_PROMPT_TITLE}\n${OBJECTIVE_PROMPT_PLACEHOLDER}`, "")
			: await ctx.ui.input?.(OBJECTIVE_PROMPT_TITLE, OBJECTIVE_PROMPT_PLACEHOLDER)
	return typed?.trim() ? typed : undefined
}

export async function prepareFermentRun(
	_pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
	options?: { allowPlanMode?: boolean; promptForObjective?: boolean },
): Promise<PreparationResult> {
	if (isAgentWorker()) return { started: false, reason: "Ferment is unavailable in agent workers." }
	if (ctx.mode === "print" || ctx.mode === "json")
		return refuse(ctx, "Ferment runs in the interactive terminal UI or an IDE client.", "error")
	const askForObjective = !objective.trim() && options?.promptForObjective === true && canPromptForObjective(ctx)
	if (!objective.trim() && !askForObjective) return refuse(ctx, "Usage: /ferment <what to build or fix>", "info")
	const sessionId = ctx.sessionManager.getSessionId()
	if (!options?.allowPlanMode && getPermissionMode(sessionId)?.mode === "plan")
		return refuse(ctx, "Leave Plan mode to start a /ferment run.", "error")
	if (!isFermentRunnable())
		return refuse(ctx, "Your organization's policy only allows plan mode — ferment cannot run.", "error")
	if (askForObjective) {
		const typed = await promptForObjective(ctx)
		// Cancelling is not an error: start nothing and say nothing.
		if (typed === undefined) return { started: false, reason: "No objective given." }
		objective = typed
	}
	let baseline: FermentRun["baseline"]
	try {
		baseline = await readBaseline(ctx.cwd)
	} catch (error) {
		if (error instanceof NotAGitRepositoryError) return refuse(ctx, "/ferment needs a git repository.", "error")
		const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]
		return refuse(ctx, `/ferment couldn't read the git checkout: ${reason}`, "error")
	}
	const previous = currentFermentRun(sessionId)
	if (previous && !(await ctx.ui.confirm("Replace the active /ferment run?", "The new objective starts a new run.")))
		return refuse(ctx, "Active /ferment run kept.", "info")
	return { started: true, preparation: { sessionId, objective, trigger, baseline, previous } }
}

export async function startPreparedFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	preparation: FermentStartPreparation,
): Promise<FermentStartResult> {
	const { sessionId, objective, trigger, baseline, previous } = preparation
	// A dialog can overlap another completion or replacement. Never end the run
	// captured before that dialog unless it is still the current one.
	if (currentFermentRun(sessionId)?.id !== previous?.id)
		return refuse(ctx, "The active /ferment run changed while replacement was confirmed.", "info")

	let switchedToAuto = false
	const permission = getPermissionMode(sessionId)
	if (permission?.mode === "default" && isModeAllowed("auto")) {
		setPermissionMode(sessionId, { mode: "auto", initiatedBy: "system", source: "runtime" })
		switchedToAuto = true
	} else if (permission?.mode === "default") {
		notifyUser(ctx, "Your organization's policy doesn't allow auto mode; /ferment will ask before pushing.", "warning")
	}

	if (previous) {
		endFermentRun(pi, sessionId, previous, "replaced")
	}
	const run: FermentRun = {
		id: randomUUID(),
		objective,
		trigger,
		startedAt: new Date().toISOString(),
		baseline,
		phase: "working",
		switchedToAuto,
	}
	appendFermentRun(pi, sessionId, run)
	fermentRunStarted(pi, run, previous !== undefined)
	if (ctx.isIdle()) pi.sendUserMessage(objective)
	else pi.sendUserMessage(objective, { deliverAs: "followUp" })
	announceQueuedTurn(sessionId)
	return { started: true }
}

export async function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
	options?: { promptForObjective?: boolean },
): Promise<FermentStartResult> {
	const prepared = await prepareFermentRun(pi, ctx, objective, trigger, options)
	if (!prepared.started) return prepared
	return startPreparedFermentRun(pi, ctx, prepared.preparation)
}
