import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { prUrlTelemetryAllowed } from "../pr-cost-reporting/consent.js"
import { getPRWatcher } from "../pr-watch/index.js"
import { createSystemPromptBlocks } from "../prompt-construction/system-prompt-blocks.js"
import { observedCommandDirectory } from "../pull-request-status/command-anchor.js"
import { activateFermentObjective, cancelPendingFermentRun, startFermentRun, takePendingFermentRun } from "./command.js"
import { renderFermentPromptBlock } from "./prompt-block.js"
import { findRunPullRequest, watchFermentPR } from "./pull-request.js"
import { clearFermentRun, currentFermentRun, type FermentRun, restoreFermentRun } from "./state.js"
import { fermentRunPrOpened, fermentRunPrWatchStarted, finishFermentRun } from "./telemetry.js"

const PUBLISH_COMMAND = /\b(?:git\s+(?:-C\s+\S+\s+)?push|gh\s+pr\s+create|glab\s+mr\s+create)\b/
const PR_CREATE_COMMAND = /\b(?:gh\s+pr\s+create|glab\s+mr\s+create)\b/

interface SessionRuntime {
	runId?: string
	/** Where the last publish command ran: its own `cd` / `git -C` target, else the session directory. */
	publishDirectory?: string
	publishSeen: boolean
	prCreateSeen: boolean
	lookup?: AbortController
	sessionManager: object
}

function newRuntime(run: FermentRun | undefined, sessionManager: object): SessionRuntime {
	return { runId: run?.id, publishSeen: false, prCreateSeen: false, sessionManager }
}

export default function fermentV3Extension(pi: ExtensionAPI): void {
	if (isAgentWorker()) return

	const sessions = new Map<string, SessionRuntime>()
	let promptSessionId: string | undefined

	function cancelLookup(sessionId: string, runId?: string): void {
		const data = sessions.get(sessionId)
		if (!data || (runId !== undefined && data.runId !== runId)) return
		data.publishSeen = false
		data.lookup?.abort()
	}

	function runtime(ctx: ExtensionContext, run?: FermentRun): SessionRuntime {
		const sessionId = ctx.sessionManager.getSessionId()
		let data = sessions.get(sessionId)
		if (!data) {
			data = newRuntime(run, ctx.sessionManager)
			sessions.set(sessionId, data)
		} else if (run && data.runId !== run.id) {
			cancelLookup(sessionId)
			data = newRuntime(run, ctx.sessionManager)
			sessions.set(sessionId, data)
		}
		return data
	}

	function restore(ctx: ExtensionContext, fromEntries: boolean): void {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = sessionId
		cancelPendingFermentRun(sessionId)
		cancelLookup(sessionId)
		const run = fromEntries ? restoreFermentRun(sessionId, ctx.sessionManager.getBranch()) : undefined
		if (!fromEntries) clearFermentRun(sessionId)
		sessions.set(sessionId, newRuntime(run, ctx.sessionManager))
	}

	pi.registerCommand("ferment", {
		description: "Build or fix with /ferment <objective>",
		handler: async (args, ctx) => {
			await withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				await startFermentRun(pi, ctx, args, "command", {
					promptForObjective: true,
					onRunEnd: (run) => cancelLookup(ctx.sessionManager.getSessionId(), run.id),
				})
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

	pi.on("session_start", (event, ctx) => restore(ctx, event.reason === "reload"))
	pi.on("session_tree", (_event, ctx) => restore(ctx, true))

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash" || typeof event.args?.command !== "string") return
		const sessionId = ctx.sessionManager.getSessionId()
		const run = currentFermentRun(sessionId)
		if (!run) return
		const command = event.args.command
		const data = runtime(ctx, run)
		if (PUBLISH_COMMAND.test(command)) {
			data.publishSeen = true
			// Each bash call starts in the session directory, so only the command's own target counts. A publish
			// without one (`gh pr create --head <branch>`) keeps the directory of the publish before it.
			data.publishDirectory = observedCommandDirectory(command, ctx.cwd) ?? data.publishDirectory ?? ctx.cwd
		}
		if (PR_CREATE_COMMAND.test(command)) data.prCreateSeen = true
	})

	pi.on("agent_settled", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		if (event.aborted) {
			cancelPendingFermentRun(sessionId)
		} else {
			const pending = takePendingFermentRun(sessionId)
			if (pending) {
				const activated = await activateFermentObjective(pi, ctx, pending)
				runtime(ctx, activated)
				pi.sendUserMessage(pending.objective)
				return
			}
		}

		const run = currentFermentRun(sessionId)
		if (!run) return
		const data = runtime(ctx, run)
		if (!data.publishSeen) return
		const reusedExisting = !data.prCreateSeen
		const controller = new AbortController()
		data.lookup = controller
		try {
			let pr: Awaited<ReturnType<typeof findRunPullRequest>>
			for (const directory of new Set([data.publishDirectory ?? ctx.cwd, ctx.cwd])) {
				pr = await findRunPullRequest(run, directory, controller.signal)
				if (pr || controller.signal.aborted) break
			}
			if (!pr || controller.signal.aborted) return
			// The consent read can wait on the reporting queue lock, so it happens before the run is
			// re-checked: a run that stops, is replaced or ends while it is pending sends no event, and
			// nothing is awaited between the check and the emission itself. A shutdown aborts this lookup,
			// so a reload that restores the same run ID still ends this settlement: its context is stale.
			const includePrUrl = await prUrlTelemetryAllowed()
			if (controller.signal.aborted || currentFermentRun(sessionId)?.id !== run.id) return

			data.publishSeen = false
			const found = { ...run, pullRequestUrl: pr.url }
			fermentRunPrOpened(pi, found, pr.provider, reusedExisting, includePrUrl)
			const watcher = getPRWatcher(ctx.sessionManager)
			const result = await watchFermentPR(pr, { watcher, ctx, signal: controller.signal })
			fermentRunPrWatchStarted(pi, found, result)
			if (!result.ok && watcher) {
				notifyUser(ctx, `PR Watch couldn't start for ${pr.url}: ${result.reason}. Run /pr-watch to retry.`, "warning")
			}
			if (currentFermentRun(sessionId)?.id === run.id) finishFermentRun(pi, sessionId, found, "pr_opened")
		} finally {
			if (data.lookup === controller) data.lookup = undefined
		}
	})

	pi.on("session_shutdown", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		cancelPendingFermentRun(sessionId)
		cancelLookup(sessionId)
		if (promptSessionId === sessionId) promptSessionId = undefined
		sessions.delete(sessionId)
		const run = currentFermentRun(sessionId)
		if (run && event.reason !== "reload") {
			try {
				finishFermentRun(pi, sessionId, run, "session_ended")
			} catch {
				// Best effort while the session is closing.
			}
		}
		clearFermentRun(sessionId)
	})
}
