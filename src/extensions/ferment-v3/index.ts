import type {
	AgentBeforeSettleEvent,
	AgentSettledEvent,
	CustomEntryDraft,
	CustomMessageEntryDraft,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { withCommandReplyScope } from "../../shared/command-reply-scope.js"
import { notifyUser } from "../../utils/notify-user.js"
import { isAgentWorker } from "../agent-worker-context.js"
import { getPermissionMode } from "../permissions/mode-controller.js"
import { getPRWatcher } from "../pr-watch/index.js"
import { createSystemPromptBlocks } from "../prompt-construction/system-prompt-blocks.js"
import { currentBranch } from "../pull-request-status/branch-status.js"
import { anchorDirectory, observedCommandDirectory } from "../pull-request-status/command-anchor.js"
import { BRANCH_PR_OBSERVED_EVENT, type BranchPRObservation } from "../pull-request-status/events.js"
import { startFermentRun } from "./command.js"
import { decideCompletion, type GitDelta, isV3AwaitingUserAnswer, readGitDelta } from "./completion.js"
import { renderFermentPromptBlock } from "./prompt-block.js"
import {
	buildPrTurnInstruction,
	describePullRequestFailure,
	type FermentPullRequest,
	findFermentPullRequest,
	verifyFermentRunPullRequest,
	watchFermentPR,
} from "./pull-request.js"
import {
	appendFermentRun,
	clearFermentRun,
	currentFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	restoreFermentRun,
	setCurrentFermentRun,
} from "./state.js"
import { fermentRunEnded, fermentRunPrOpened, fermentRunPrWatchStarted } from "./telemetry.js"

export const FERMENT_PR_TURN_MESSAGE = "kimchi_ferment_pr_turn"

interface SessionRuntime {
	run?: FermentRun
	observed?: string
	pullRequest?: FermentPullRequest
	pendingPullRequest?: Promise<FermentRun | undefined>
	prCwd?: string
	prBranch?: string
	objectiveTurn?: boolean
	prCreateSeen: boolean
	awaitingUserSkipped: boolean
	pendingNoChanges: boolean
}

function newRuntime(run?: FermentRun): SessionRuntime {
	return {
		run,
		prCreateSeen: false,
		awaitingUserSkipped: false,
		pendingNoChanges: false,
	}
}

function runEntry(run: FermentRun): CustomEntryDraft {
	return { type: "custom", customType: FERMENT_RUN_ENTRY, data: run }
}

function prTurnEntry(run: FermentRun, prWatchAvailable: boolean): CustomMessageEntryDraft {
	return {
		type: "custom_message",
		customType: FERMENT_PR_TURN_MESSAGE,
		content: buildPrTurnInstruction(run, { prWatchAvailable }),
		display: false,
		details: { runId: run.id },
	}
}

function lastAssistant(ctx: ExtensionContext) {
	const entries = ctx.sessionManager.getBranch()
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message
	}
	return undefined
}

export default function fermentV3Extension(pi: ExtensionAPI): void {
	if (isAgentWorker()) return

	const sessions = new Map<string, SessionRuntime>()
	let promptSessionId: string | undefined

	function runtime(ctx: ExtensionContext, run?: FermentRun): SessionRuntime {
		const sessionId = ctx.sessionManager.getSessionId()
		let data = sessions.get(sessionId)
		if (!data) {
			data = newRuntime(run)
			sessions.set(sessionId, data)
		} else if (run && data.run?.id !== run.id) {
			const observed = data.observed
			data = { ...newRuntime(run), observed }
			sessions.set(sessionId, data)
		} else if (run) {
			data.run = run
		}
		return data
	}

	function restore(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = sessionId
		const run = restoreFermentRun(sessionId, ctx.sessionManager.getBranch())
		sessions.set(sessionId, newRuntime(run))
	}

	async function prSource(ctx: ExtensionContext, data: SessionRuntime): Promise<{ cwd: string; branch?: string }> {
		if (!data.prCwd) {
			const signal = new AbortController().signal
			const cwd = await anchorDirectory(ctx.cwd, data.observed, signal, Date.now() + 2000)
			data.prCwd = cwd
			data.prBranch = await currentBranch(cwd, signal, Date.now() + 2000)
		}
		return { cwd: data.prCwd, branch: data.prBranch }
	}

	async function recordPullRequest(ctx: ExtensionContext, pr: FermentPullRequest): Promise<FermentRun | undefined> {
		const sessionId = ctx.sessionManager.getSessionId()
		const run = currentFermentRun(sessionId)
		if (run?.phase !== "opening_pr") return undefined
		const data = runtime(ctx, run)
		if (data.pullRequest) return data.run
		const source = await prSource(ctx, data)
		if (pr.cwd !== source.cwd || pr.branch !== source.branch || !(await verifyFermentRunPullRequest(run, pr)))
			return undefined
		data.pullRequest = pr
		const updated = { ...run, pullRequestUrl: pr.url }
		data.run = updated
		appendFermentRun(pi, sessionId, updated)
		fermentRunPrOpened(
			pi,
			updated,
			pr.pullRequest.provider ?? (pr.url.includes("/merge_requests/") ? "gitlab" : "github"),
			!data.prCreateSeen,
		)
		return updated
	}

	function observePullRequest(ctx: ExtensionContext, pr: FermentPullRequest): void {
		const sessionId = ctx.sessionManager.getSessionId()
		const data = runtime(ctx, currentFermentRun(sessionId))
		const previous = data.pendingPullRequest ?? Promise.resolve(undefined)
		const pending = previous
			.then(() => recordPullRequest(ctx, pr))
			.then((run) => {
				if (data.pendingPullRequest === pending) data.pendingPullRequest = undefined
				return run
			})
		data.pendingPullRequest = pending
		void pending
	}

	pi.registerCommand("ferment", {
		description: "Build or fix with /ferment <objective>",
		handler: (args, ctx) =>
			withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				try {
					await startFermentRun(pi, ctx, args, "command")
				} catch (error) {
					notifyUser(ctx, error instanceof Error ? error.message : String(error), "error")
				}
			}),
	})

	createSystemPromptBlocks(pi, "ferment-v3").register({
		id: "ferment-run",
		render: () => (promptSessionId ? renderFermentPromptBlock(promptSessionId) : undefined),
	})

	pi.events.on(BRANCH_PR_OBSERVED_EVENT, (payload) => {
		const observation = payload as BranchPRObservation
		if (observation?.pullRequest?.state !== "open") return
		if (!sessions.has(observation.sessionId)) return
		const context = currentContexts.get(observation.sessionId)
		if (!context) return
		observePullRequest(context, {
			url: observation.pullRequest.url,
			cwd: observation.cwd,
			branch: observation.branch,
			pullRequest: observation.pullRequest,
		})
	})

	const currentContexts = new Map<string, ExtensionContext>()

	pi.on("session_start", (_event, ctx) => {
		currentContexts.set(ctx.sessionManager.getSessionId(), ctx)
		restore(ctx)
	})
	pi.on("session_tree", (_event, ctx) => {
		currentContexts.set(ctx.sessionManager.getSessionId(), ctx)
		restore(ctx)
	})

	pi.on("tool_execution_start", (event, ctx) => {
		if (event.toolName !== "bash" || typeof event.args?.command !== "string") return
		const data = runtime(ctx)
		const command = event.args.command
		const observed = observedCommandDirectory(command, ctx.cwd)
		if (observed !== undefined) data.observed = observed
		if (/\b(?:gh\s+pr\s+create|glab\s+mr\s+create)\b/.test(command)) data.prCreateSeen = true
	})

	pi.on("user_bash", (event, ctx) => {
		const observed = observedCommandDirectory(event.command, event.cwd)
		if (observed !== undefined) runtime(ctx).observed = observed
	})

	pi.on("message_start", (event, ctx) => {
		const userDriven = event.message.role === "user"
		runtime(ctx).objectiveTurn = userDriven
		if (userDriven) runtime(ctx).awaitingUserSkipped = false
	})

	pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		const run = currentFermentRun(sessionId)
		if (run?.phase !== "working") return
		const data = runtime(ctx, run)
		if (data.objectiveTurn === false) return
		const signal = new AbortController().signal
		let delta: GitDelta
		try {
			const cwd = await anchorDirectory(ctx.cwd, data.observed, signal, Date.now() + 2000)
			delta = await readGitDelta(cwd, run.baseline, signal)
		} catch {
			return
		}
		const assistant = event.context.contextMessages.findLast((message) => message.role === "assistant")
		const decision = decideCompletion({
			outcome: event.outcome,
			lastAssistant: assistant,
			planMode: getPermissionMode(sessionId)?.mode === "plan",
			pendingInput: ctx.hasPendingMessages(),
			delta,
			retryAwaitingUser: data.awaitingUserSkipped,
		})
		if (decision.kind === "skip") {
			if (decision.reason === "awaiting_user") data.awaitingUserSkipped = true
			return
		}
		data.awaitingUserSkipped = false
		if (decision.kind === "no_changes") {
			const ended = { ...run, phase: "ended", outcome: "no_changes" } as const
			data.run = ended
			data.pendingNoChanges = true
			setCurrentFermentRun(sessionId, ended)
			return { entries: [...event.entries, runEntry(ended)] }
		}
		const opening = { ...run, phase: "opening_pr" } as const
		data.run = opening
		setCurrentFermentRun(sessionId, opening)
		await prSource(ctx, data)
		const prWatchAvailable = getPRWatcher(ctx.sessionManager) !== undefined
		return {
			entries: [...event.entries, runEntry(opening), prTurnEntry(opening, prWatchAvailable)],
			continue: true,
		}
	})

	pi.on("agent_settled", async (event: AgentSettledEvent, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		const data = runtime(ctx)
		const run = currentFermentRun(sessionId) ?? data.run
		if (!run) return
		if (data.pendingNoChanges && run.outcome === "no_changes") {
			data.pendingNoChanges = false
			notifyUser(ctx, "Finished without changes; no PR opened", "info")
			fermentRunEnded(pi, run, "no_changes")
			return
		}
		if (run.phase !== "opening_pr") return
		await data.pendingPullRequest
		let pr = data.pullRequest
		let lookupError: unknown
		if (!pr) {
			try {
				pr = await findFermentPullRequest(ctx.cwd, data.observed, new AbortController().signal)
			} catch (error) {
				lookupError = error
			}
		}
		const observedRun = pr ? await recordPullRequest(ctx, pr) : undefined
		if (pr && !observedRun) pr = undefined
		if (pr && observedRun) {
			const result = await watchFermentPR(observedRun, pr, {
				watcher: getPRWatcher(ctx.sessionManager),
				ctx,
				signal: new AbortController().signal,
			})
			fermentRunPrWatchStarted(pi, observedRun, result)
			if (!result.ok && getPRWatcher(ctx.sessionManager)) {
				notifyUser(ctx, `${result.reason} Use /pr-watch to retry.`, "warning")
			}
			const ended = { ...observedRun, phase: "ended", outcome: "pr_opened" } as const
			data.run = ended
			appendFermentRun(pi, sessionId, ended)
			fermentRunEnded(pi, ended, "pr_opened")
			return
		}
		if (event.aborted) {
			const working = { ...run, phase: "working" } as const
			data.run = working
			data.prCreateSeen = false
			appendFermentRun(pi, sessionId, working)
			return
		}
		const assistant = lastAssistant(ctx)
		// A PR turn that ends waiting on the user (approving demo evidence, picking a label) keeps the run
		// in opening_pr; the PR is looked up again after the next turn.
		if (assistant?.role === "assistant" && isV3AwaitingUserAnswer(assistant)) return
		const signal = new AbortController().signal
		const cwd = await anchorDirectory(ctx.cwd, data.observed, signal, Date.now() + 2000)
		const reason = await describePullRequestFailure({
			cwd,
			branch: await currentBranch(cwd, signal, Date.now() + 2000),
			lookupError,
			lastAssistantText:
				assistant?.role === "assistant"
					? assistant.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n")
					: undefined,
		})
		const ended = { ...run, phase: "ended", outcome: "pr_failed" } as const
		data.run = ended
		appendFermentRun(pi, sessionId, ended)
		fermentRunEnded(pi, ended, "pr_failed")
		notifyUser(ctx, `Ferment couldn't open a PR: ${reason}. Open the PR yourself, then /pr-watch.`, "error")
	})

	pi.on("session_shutdown", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = undefined
		currentContexts.delete(sessionId)
		sessions.delete(sessionId)
		const run = currentFermentRun(sessionId)
		if (run) {
			try {
				appendFermentRun(pi, sessionId, { ...run, phase: "ended", outcome: "session_ended" })
			} catch {
				// Best effort while the session is closing.
			}
			fermentRunEnded(pi, run, "session_ended")
		}
		clearFermentRun(sessionId)
	})
}
