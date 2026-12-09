import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPRWatcher } from "../pr-watch/index.js"
import { createSystemPromptBlocks } from "../prompt-construction/system-prompt-blocks.js"
import {
	anchorDirectory,
	isCreatePullRequestCommand,
	isPublishCommand,
	observedCommandDirectory,
} from "../pull-request-status/command-anchor.js"
import { activateFermentObjective, type QueuedFermentRun, startFermentRun } from "./command.js"
import { lookupDeadline } from "./git.js"
import { renderFermentPromptBlock } from "./prompt-block.js"
import { findRunPullRequest, watchFermentPR } from "./pull-request.js"
import { clearFermentRun, currentFermentRun, endFermentRun, type FermentRun, restoreFermentRun } from "./state.js"
import { fermentRunEnded, fermentRunPrOpened, fermentRunPrWatchStarted } from "./telemetry.js"

interface PublishObservation {
	cwd: string
	observed?: string
	prCreated: boolean
}

interface SessionRuntime {
	runId?: string
	observed?: string
	publish?: PublishObservation
	lookup?: AbortController
	sessionManager: object
}

function newRuntime(run: FermentRun | undefined, sessionManager: object): SessionRuntime {
	return { runId: run?.id, sessionManager }
}

export default function fermentV3Extension(pi: ExtensionAPI): void {
	if (isAgentWorker()) return

	const sessions = new Map<string, SessionRuntime>()
	const queued = new Map<string, QueuedFermentRun>()
	let promptSessionId: string | undefined

	function cancelLookup(sessionId: string, runId?: string): void {
		const data = sessions.get(sessionId)
		if (!data || (runId !== undefined && data.runId !== runId)) return
		data.publish = undefined
		data.lookup?.abort()
	}

	function runtime(ctx: ExtensionContext, run?: FermentRun): SessionRuntime {
		const sessionId = ctx.sessionManager.getSessionId()
		let data = sessions.get(sessionId)
		if (!data) {
			data = newRuntime(run, ctx.sessionManager)
			sessions.set(sessionId, data)
		} else if (run && data.runId !== run.id) {
			const observed = data.observed
			cancelLookup(sessionId)
			data = { ...newRuntime(run, ctx.sessionManager), observed }
			sessions.set(sessionId, data)
		}
		return data
	}

	function restore(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = sessionId
		queued.delete(sessionId)
		cancelLookup(sessionId)
		const run = restoreFermentRun(sessionId, ctx.sessionManager.getBranch())
		sessions.set(sessionId, newRuntime(run, ctx.sessionManager))
	}

	pi.registerCommand("ferment", {
		description: "Build or fix with /ferment <objective>",
		handler: async (args, ctx) => {
			await withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				await startFermentRun(pi, ctx, args, "command", {
					promptForObjective: true,
					onQueued: (run) => queued.set(ctx.sessionManager.getSessionId(), run),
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

	pi.on("session_start", (_event, ctx) => restore(ctx))
	pi.on("session_tree", (_event, ctx) => restore(ctx))

	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "user") return
		const sessionId = ctx.sessionManager.getSessionId()
		const pending = queued.get(sessionId)
		if (!pending) return
		const content = event.message.content
		const text =
			typeof content === "string"
				? content
				: content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("")
		if (text !== pending.objective) return
		queued.delete(sessionId)
		const run = await activateFermentObjective(pi, ctx, pending)
		runtime(ctx, run)
	})

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash" || typeof event.args?.command !== "string") return
		const sessionId = ctx.sessionManager.getSessionId()
		const run = currentFermentRun(sessionId)
		const command = event.args.command
		const data = runtime(ctx, run)
		const observed = observedCommandDirectory(command, ctx.cwd)
		if (observed !== undefined) data.observed = observed
		if (!run || !isPublishCommand(command)) return
		data.publish = {
			cwd: ctx.cwd,
			observed: data.observed,
			prCreated: (data.publish?.prCreated ?? false) || isCreatePullRequestCommand(command),
		}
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
		const publish = data.publish
		if (!publish) return
		const controller = new AbortController()
		data.lookup = controller
		try {
			let anchor: string
			try {
				anchor = await anchorDirectory(publish.cwd, publish.observed, controller.signal, lookupDeadline())
			} catch (error) {
				console.debug("ferment-v3: checkout anchor failed", error)
				return
			}
			const pr = await findRunPullRequest(run, anchor, controller.signal)
			if (!pr || currentFermentRun(sessionId)?.id !== run.id) return

			data.publish = undefined
			const ended = endFermentRun(pi, sessionId, { ...run, pullRequestUrl: pr.url }, "pr_opened")
			fermentRunPrOpened(pi, ended, pr.provider, !publish.prCreated)
			const watcher = getPRWatcher(ctx.sessionManager)
			const result = await watchFermentPR(pr, { watcher, ctx, signal: controller.signal })
			fermentRunPrWatchStarted(pi, ended, result)
			if (!result.ok && watcher) {
				notifyUser(ctx, `PR Watch couldn't start for ${pr.url}: ${result.reason}. Run /pr-watch to retry.`, "warning")
			}
			fermentRunEnded(pi, ended, "pr_opened")
		} finally {
			if (data.lookup === controller) data.lookup = undefined
		}
	})

	pi.on("session_shutdown", (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		cancelLookup(sessionId)
		queued.delete(sessionId)
		if (promptSessionId === sessionId) promptSessionId = undefined
		sessions.delete(sessionId)
		const run = currentFermentRun(sessionId)
		if (run && event.reason !== "reload") {
			try {
				// Normal shutdown is telemetry-only. The persisted active entry stays resumable.
				fermentRunEnded(pi, { ...run, outcome: "session_ended" }, "session_ended")
			} catch {
				// Best effort while the session is closing.
			}
		}
		clearFermentRun(sessionId)
	})
}
