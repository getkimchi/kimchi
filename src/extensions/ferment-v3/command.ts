import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { isFermentRunnable, isModeAllowed } from "../permissions/policy.js"
import { appendFermentRun, currentFermentRun, type FermentRun } from "./state.js"
import { fermentRunEnded, fermentRunStarted } from "./telemetry.js"

export interface FermentStartPreparation {
	sessionId: string
	objective: string
	trigger: FermentRun["trigger"]
	baseline: FermentRun["baseline"]
	previous?: FermentRun
}

export type FermentStartResult = { started: true } | { started: false; reason: string }
type PreparationResult = { started: true; preparation: FermentStartPreparation } | { started: false; reason: string }

function git(cwd: string, args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, timeout: 2000, encoding: "utf8" }, (error, stdout) => {
			if (error) reject(error)
			else resolve(stdout.trim())
		})
	})
}

async function readBaseline(cwd: string): Promise<FermentRun["baseline"]> {
	await git(cwd, ["rev-parse", "--show-toplevel"])
	const head = await git(cwd, ["rev-parse", "HEAD"])
	const branch = await git(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => null)
	return { head, branch: branch || null }
}

function refuse(ctx: ExtensionContext, reason: string, severity: "info" | "warning" | "error"): PreparationResult {
	notifyUser(ctx, reason, severity)
	return { started: false, reason }
}

export async function prepareFermentRun(
	_pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
	options?: { allowPlanMode?: boolean },
): Promise<PreparationResult> {
	if (isAgentWorker()) return { started: false, reason: "Ferment is unavailable in agent workers." }
	if (ctx.mode === "print" || ctx.mode === "json")
		return refuse(ctx, "Ferment runs in the interactive terminal UI or an IDE client.", "error")
	if (!objective.trim()) return refuse(ctx, "Usage: /ferment <what to build or fix>", "info")
	const sessionId = ctx.sessionManager.getSessionId()
	if (!options?.allowPlanMode && getPermissionMode(sessionId)?.mode === "plan")
		return refuse(ctx, "Leave Plan mode to start a /ferment run.", "error")
	if (!isFermentRunnable())
		return refuse(ctx, "Your organization's policy only allows plan mode — ferment cannot run.", "error")
	let baseline: FermentRun["baseline"]
	try {
		baseline = await readBaseline(ctx.cwd)
	} catch {
		return refuse(ctx, "/ferment needs a git repository.", "error")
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
		const replaced = { ...previous, phase: "ended", outcome: "replaced" } as const
		appendFermentRun(pi, sessionId, replaced)
		fermentRunEnded(pi, previous, "replaced")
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
	return { started: true }
}

export async function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
): Promise<FermentStartResult> {
	const prepared = await prepareFermentRun(pi, ctx, objective, trigger)
	if (!prepared.started) return prepared
	return startPreparedFermentRun(pi, ctx, prepared.preparation)
}
