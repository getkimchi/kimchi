import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPermissionMode, setPermissionMode } from "../permissions/mode-controller.js"
import { isFermentRunnable, isModeAllowed } from "../permissions/policy.js"
import { appendFermentRun, currentFermentRun, type FermentRun } from "./state.js"
import { fermentRunEnded, fermentRunStarted } from "./telemetry.js"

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

export async function startFermentRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	objective: string,
	trigger: FermentRun["trigger"],
): Promise<{ started: true } | { started: false; reason: string }> {
	if (isAgentWorker()) return { started: false, reason: "Ferment is unavailable in agent workers." }
	if (ctx.mode === "print" || ctx.mode === "json") {
		const reason = "Ferment runs in the interactive terminal UI or an IDE client."
		notifyUser(ctx, reason, "error")
		return { started: false, reason }
	}
	if (!objective.trim()) {
		const reason = "Usage: /ferment <what to build or fix>"
		notifyUser(ctx, reason, "info")
		return { started: false, reason }
	}
	const sessionId = ctx.sessionManager.getSessionId()
	if (getPermissionMode(sessionId)?.mode === "plan") {
		const reason = "Leave Plan mode to start a /ferment run."
		notifyUser(ctx, reason, "error")
		return { started: false, reason }
	}
	if (!isFermentRunnable()) {
		const reason = "Your organization's policy only allows plan mode — ferment cannot run."
		notifyUser(ctx, reason, "error")
		return { started: false, reason }
	}

	let baseline: FermentRun["baseline"]
	try {
		baseline = await readBaseline(ctx.cwd)
	} catch {
		const reason = "/ferment needs a git repository."
		notifyUser(ctx, reason, "error")
		return { started: false, reason }
	}

	const previous = currentFermentRun(sessionId)
	if (previous) {
		const replace = await ctx.ui.confirm("Replace the active /ferment run?", "The new objective starts a new run.")
		if (!replace) {
			const reason = "Active /ferment run kept."
			notifyUser(ctx, reason, "info")
			return { started: false, reason }
		}
	}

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
