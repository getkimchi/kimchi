import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPRWatcher } from "../pr-watch/index.js"
import { createSystemPromptBlocks } from "../prompt-construction/system-prompt-blocks.js"
import { anchorDirectory, observedCommandDirectory } from "../pull-request-status/command-anchor.js"
import { startFermentRun } from "./command.js"
import { lookupDeadline, NEVER_ABORTED } from "./git.js"
import { renderFermentPromptBlock } from "./prompt-block.js"
import { findRunPullRequest, watchFermentPR } from "./pull-request.js"
import { clearFermentRun, currentFermentRun, endFermentRun, type FermentRun, restoreFermentRun } from "./state.js"
import { fermentRunEnded, fermentRunPrOpened, fermentRunPrWatchStarted } from "./telemetry.js"

const PUBLISH_COMMAND = /\b(?:git\s+push|gh\s+pr\s+create|glab\s+mr\s+create)\b/
const PR_CREATE_COMMAND = /\b(?:gh\s+pr\s+create|glab\s+mr\s+create)\b/

interface SessionRuntime {
	runId?: string
	observed?: string
	publishSeen: boolean
	prCreateSeen: boolean
	sessionManager: object
}

function newRuntime(run: FermentRun | undefined, sessionManager: object): SessionRuntime {
	return { runId: run?.id, publishSeen: false, prCreateSeen: false, sessionManager }
}

export default function fermentV3Extension(pi: ExtensionAPI): void {
	if (isAgentWorker()) return

	const sessions = new Map<string, SessionRuntime>()
	let promptSessionId: string | undefined

	function runtime(ctx: ExtensionContext, run?: FermentRun): SessionRuntime {
		const sessionId = ctx.sessionManager.getSessionId()
		let data = sessions.get(sessionId)
		if (!data) {
			data = newRuntime(run, ctx.sessionManager)
			sessions.set(sessionId, data)
		} else if (run && data.runId !== run.id) {
			data = { ...newRuntime(run, ctx.sessionManager), observed: data.observed }
			sessions.set(sessionId, data)
		}
		return data
	}

	function restore(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = sessionId
		const run = restoreFermentRun(sessionId, ctx.sessionManager.getBranch())
		sessions.set(sessionId, newRuntime(run, ctx.sessionManager))
	}

	pi.registerCommand("ferment", {
		description: "Build or fix with /ferment <objective>",
		handler: async (args, ctx) => {
			await withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				await startFermentRun(pi, ctx, args, "command", { promptForObjective: true })
			})
		},
	})

	createSystemPromptBlocks(pi, "ferment-v3").register({
		id: "ferment-run",
		render: () => {
			if (!promptSessionId) return undefined
			const data = sessions.get(promptSessionId)
			const prWatchAvailable = data ? getPRWatcher(data.sessionManager) !== undefined : false
			return renderFermentPromptBlock(promptSessionId, prWatchAvailable)
		},
	})

	pi.on("session_start", (_event, ctx) => restore(ctx))
	pi.on("session_tree", (_event, ctx) => restore(ctx))

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash" || typeof event.args?.command !== "string") return
		const sessionId = ctx.sessionManager.getSessionId()
		const command = event.args.command
		const data = runtime(ctx, currentFermentRun(sessionId))
		const observed = observedCommandDirectory(command, ctx.cwd)
		if (observed !== undefined) data.observed = observed
		if (PUBLISH_COMMAND.test(command)) data.publishSeen = true
		if (PR_CREATE_COMMAND.test(command)) data.prCreateSeen = true
	})

	pi.on("user_bash", (event, ctx) => {
		const observed = observedCommandDirectory(event.command, event.cwd)
		if (observed !== undefined) runtime(ctx).observed = observed
	})

	pi.on("agent_settled", async (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		const run = currentFermentRun(sessionId)
		if (!run) return
		const data = runtime(ctx, run)
		if (!data.publishSeen) return
		data.publishSeen = false
		const reusedExisting = !data.prCreateSeen

		let anchor: string
		try {
			anchor = await anchorDirectory(ctx.cwd, data.observed, NEVER_ABORTED, lookupDeadline())
		} catch (error) {
			console.debug("ferment-v3: checkout anchor failed", error)
			return
		}
		const pr = await findRunPullRequest(run, anchor, NEVER_ABORTED)
		if (!pr || currentFermentRun(sessionId)?.id !== run.id) return

		const ended = endFermentRun(pi, sessionId, { ...run, pullRequestUrl: pr.url }, "pr_opened")
		fermentRunPrOpened(pi, ended, pr.provider, reusedExisting)
		const watcher = getPRWatcher(ctx.sessionManager)
		const result = await watchFermentPR(pr, { watcher, ctx, signal: NEVER_ABORTED })
		fermentRunPrWatchStarted(pi, ended, result)
		if (!result.ok && watcher) {
			notifyUser(ctx, `PR Watch couldn't start for ${pr.url}: ${result.reason}. Run /pr-watch to retry.`, "warning")
		}
		fermentRunEnded(pi, ended, "pr_opened")
	})

	pi.on("session_shutdown", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		if (promptSessionId === sessionId) promptSessionId = undefined
		sessions.delete(sessionId)
		const run = currentFermentRun(sessionId)
		if (run) {
			try {
				const ended = endFermentRun(pi, sessionId, run, "session_ended")
				fermentRunEnded(pi, ended, "session_ended")
			} catch {
				// Best effort while the session is closing.
			}
		}
		clearFermentRun(sessionId)
	})
}
