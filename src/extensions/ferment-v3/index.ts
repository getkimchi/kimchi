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
import { startFermentRun } from "./command.js"
import { decideCompletion, type GitDelta, isParkedOnUser, readGitDelta, readRepositoryState } from "./completion.js"
import { lookupDeadline, NEVER_ABORTED } from "./git.js"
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
	endFermentRun,
	FERMENT_RUN_ENTRY,
	type FermentRun,
	moveFermentRun,
	restoreFermentRun,
	stageFermentRun,
} from "./state.js"
import { fermentRunEnded, fermentRunPrOpened, fermentRunPrWatchStarted } from "./telemetry.js"

const NO_REPOSITORY_NOTICE = "No git repository, so /ferment didn't open a PR."
const UNREADABLE_REPOSITORY_NOTICE = "/ferment couldn't read the git repository, so it didn't open a PR."

export const FERMENT_PR_TURN_MESSAGE = "kimchi_ferment_pr_turn"

interface SessionRuntime {
	/** The run the per-run fields below belong to; they reset when another run becomes current. */
	runId?: string
	observed?: string
	prCwd?: string
	prBranch?: string
	objectiveTurn?: boolean
	prCreateSeen: boolean
	awaitingUserSkipped: boolean
	/** A run that ended with no changes; its notice and telemetry wait for agent_settled. */
	pendingNoChanges?: FermentRun
	/** The notice for `pendingNoChanges` when it isn't the plain "no changes" one. */
	pendingNoChangesNotice?: string
}

function newRuntime(run?: FermentRun): SessionRuntime {
	return {
		runId: run?.id,
		prCreateSeen: false,
		awaitingUserSkipped: false,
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
		} else if (run && data.runId !== run.id) {
			const observed = data.observed
			data = { ...newRuntime(run), observed }
			sessions.set(sessionId, data)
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
			const cwd = await anchorDirectory(ctx.cwd, data.observed, NEVER_ABORTED, lookupDeadline())
			data.prCwd = cwd
			data.prBranch = await currentBranch(cwd, NEVER_ABORTED, lookupDeadline())
		}
		return { cwd: data.prCwd, branch: data.prBranch }
	}

	/** Accept `pr` only when it was published from the PR turn's checkout and branch and holds this run's commits. */
	async function recordPullRequest(
		ctx: ExtensionContext,
		data: SessionRuntime,
		run: FermentRun,
		pr: FermentPullRequest,
	): Promise<FermentRun | undefined> {
		const source = await prSource(ctx, data)
		if (pr.cwd !== source.cwd || pr.branch !== source.branch || !(await verifyFermentRunPullRequest(run, pr)))
			return undefined
		const updated = { ...run, pullRequestUrl: pr.url }
		appendFermentRun(pi, ctx.sessionManager.getSessionId(), updated)
		fermentRunPrOpened(
			pi,
			updated,
			pr.pullRequest.provider ?? (pr.url.includes("/merge_requests/") ? "gitlab" : "github"),
			!data.prCreateSeen,
		)
		return updated
	}

	pi.registerCommand("ferment", {
		description: "Build or fix with /ferment <objective>",
		handler: (args, ctx) =>
			withCommandReplyScope(ctx.sessionManager.getSessionId(), async () => {
				try {
					await startFermentRun(pi, ctx, args, "command", { promptForObjective: true })
				} catch (error) {
					notifyUser(ctx, error instanceof Error ? error.message : String(error), "error")
				}
			}),
	})

	createSystemPromptBlocks(pi, "ferment-v3").register({
		id: "ferment-run",
		render: () => (promptSessionId ? renderFermentPromptBlock(promptSessionId) : undefined),
	})

	pi.on("session_start", (_event, ctx) => {
		restore(ctx)
	})
	pi.on("session_tree", (_event, ctx) => {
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
		let delta: GitDelta
		// Set when a run without a baseline finds no usable repository (or can't read it) at completion.
		let repositoryNotice: string | undefined
		try {
			const cwd = await anchorDirectory(ctx.cwd, data.observed, NEVER_ABORTED, lookupDeadline())
			if (run.baseline) {
				delta = await readGitDelta(cwd, run.baseline, NEVER_ABORTED)
			} else {
				delta = { headMoved: false, dirty: false }
				try {
					const state = await readRepositoryState(cwd, NEVER_ABORTED)
					if (state.kind === "repository") delta = { headMoved: false, dirty: state.publishable }
					else repositoryNotice = NO_REPOSITORY_NOTICE
				} catch {
					repositoryNotice = UNREADABLE_REPOSITORY_NOTICE
				}
			}
		} catch {
			// Without a baseline the repository read above handles its own failures; this is the anchor lookup.
			if (run.baseline) return
			delta = { headMoved: false, dirty: false }
			repositoryNotice = UNREADABLE_REPOSITORY_NOTICE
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
			const ended = stageFermentRun(sessionId, run, "ended", repositoryNotice ? "no_repository" : "no_changes")
			data.pendingNoChanges = ended
			data.pendingNoChangesNotice = repositoryNotice
			return { entries: [...event.entries, runEntry(ended)] }
		}
		const opening = stageFermentRun(sessionId, run, "opening_pr")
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
		if (data.pendingNoChanges) {
			const noChanges = data.pendingNoChanges
			const notice = data.pendingNoChangesNotice ?? "Finished without changes; no PR opened"
			data.pendingNoChanges = undefined
			data.pendingNoChangesNotice = undefined
			notifyUser(ctx, notice, "info")
			fermentRunEnded(pi, noChanges, noChanges.outcome ?? "no_changes")
			return
		}
		const run = currentFermentRun(sessionId)
		if (run?.phase !== "opening_pr") return
		let pr: FermentPullRequest | undefined
		let lookupError: unknown
		try {
			pr = await findFermentPullRequest(ctx.cwd, data.observed, NEVER_ABORTED)
		} catch (error) {
			lookupError = error
		}
		const observedRun = pr ? await recordPullRequest(ctx, data, run, pr) : undefined
		if (pr && observedRun) {
			const result = await watchFermentPR(pr, {
				watcher: getPRWatcher(ctx.sessionManager),
				ctx,
				signal: NEVER_ABORTED,
			})
			fermentRunPrWatchStarted(pi, observedRun, result)
			if (!result.ok && getPRWatcher(ctx.sessionManager)) {
				notifyUser(ctx, `${result.reason} Use /pr-watch to retry.`, "warning")
			}
			endFermentRun(pi, sessionId, observedRun, "pr_opened")
			return
		}
		if (event.aborted) {
			data.prCreateSeen = false
			moveFermentRun(pi, sessionId, run, "working")
			return
		}
		const assistant = lastAssistant(ctx)
		// A PR turn that ends waiting on the user (approving demo evidence, picking a label) keeps the run
		// in opening_pr; the PR is looked up again after the next turn. A false positive is let through once,
		// like in the working phase.
		if (assistant?.role === "assistant" && isParkedOnUser(assistant, data.awaitingUserSkipped)) {
			data.awaitingUserSkipped = true
			return
		}
		data.awaitingUserSkipped = false
		const source = await prSource(ctx, data)
		const reason = await describePullRequestFailure({
			cwd: source.cwd,
			branch: source.branch,
			lookupError,
			lastAssistantText:
				assistant?.role === "assistant"
					? assistant.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n")
					: undefined,
		})
		endFermentRun(pi, sessionId, run, "pr_failed")
		notifyUser(ctx, `Ferment couldn't open a PR: ${reason}. Open the PR yourself, then /pr-watch.`, "error")
	})

	pi.on("session_shutdown", (_event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId()
		promptSessionId = undefined
		sessions.delete(sessionId)
		const run = currentFermentRun(sessionId)
		if (run) {
			try {
				endFermentRun(pi, sessionId, run, "session_ended")
			} catch {
				// Best effort while the session is closing.
			}
		}
		clearFermentRun(sessionId)
	})
}
