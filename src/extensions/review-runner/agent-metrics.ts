import type { RunResult, ToolActivity } from "../agents/manager/agent-runner.js"
import type { ModelUsage } from "../agents/manager/usage.js"
import { reviewUsageWriterBucket } from "../review-panel/custom-lenses.js"
import { isBuiltInReviewLensId } from "../review-panel/lenses.js"
import type { ReviewWorktree } from "./types.js"

export type ReviewModelUsage = ModelUsage
export type ReviewAgentRole = "lens" | "orchestrator" | "follow-up"

export interface ReviewAgentRunMetric {
	runId: string
	sequence: number
	writer: string
	role: ReviewAgentRole
	worktreePath: string
	sessionId?: string
	sessionFile?: string
	startedAt: string
	endedAt: string
	durationMs: number
	durationSeconds: number
	turnsUsed?: number
	maxTurns?: number
	aborted: boolean
	abortReason?: RunResult["abortReason"]
	wrappedUp?: true
	steered: boolean
	stopReason?: string
	firstSubmittedAt?: string
	models: ReviewModelUsage[]
	error?: string
}

const SUBMISSION_TOOLS = new Set(["submit_finding", "submit_summary", "submit_reconciliation"])

export function isReviewAgentSubmission(activity: ToolActivity): boolean {
	if (activity.status !== "completed" || !SUBMISSION_TOOLS.has(activity.toolName)) return false
	const details =
		typeof activity.rawOutput === "object" && activity.rawOutput !== null && "details" in activity.rawOutput
			? activity.rawOutput.details
			: undefined
	return typeof details === "object" && details !== null && "accepted" in details && details.accepted === true
}

export function terminalReviewStopReason(
	result: Pick<RunResult, "session" | "acceptedTermination">,
): string | undefined {
	if (result.acceptedTermination) return "stop"
	for (let index = result.session.messages.length - 1; index >= 0; index--) {
		const message = result.session.messages[index]
		if (message?.role === "assistant") return message.stopReason
	}
	return undefined
}

function terminalReviewError(result: Pick<RunResult, "session" | "acceptedTermination">): string | undefined {
	if (result.acceptedTermination) return undefined
	for (let index = result.session.messages.length - 1; index >= 0; index--) {
		const message = result.session.messages[index]
		if (message?.role !== "assistant") continue
		if (message.stopReason !== "error") return undefined
		return message.errorMessage || "The agent ended with a terminal provider error."
	}
	return undefined
}

/** Consume the agent runner's complete per-model deltas. The projected session
 * transcript is deliberately not a usage source because compaction removes it. */
export function reviewUsageByModel(result: Pick<RunResult, "modelUsage">): ReviewModelUsage[] {
	return (result.modelUsage ?? [])
		.map((entry) => ({
			provider: entry.provider,
			model: entry.model,
			usage: { ...entry.usage },
		}))
		.sort((left, right) =>
			JSON.stringify([left.provider, left.model]).localeCompare(JSON.stringify([right.provider, right.model])),
		)
}

export function createReviewAgentMetric(options: {
	runId: string
	sequence: number
	writer: string
	role: ReviewAgentRole
	worktree: ReviewWorktree
	sessionId?: string
	sessionFile?: string
	startedAt: number
	endedAt: number
	firstSubmittedAt?: number
	result?: RunResult
	error?: unknown
}): ReviewAgentRunMetric {
	const { result } = options
	const error = options.error ?? (result ? terminalReviewError(result) : undefined)
	return {
		runId: options.runId,
		sequence: options.sequence,
		writer: reviewUsageWriterBucket(options.writer, options.role === "lens" && !isBuiltInReviewLensId(options.writer)),
		role: options.role,
		worktreePath: options.worktree.path,
		...(options.sessionId ? { sessionId: options.sessionId } : {}),
		...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
		startedAt: new Date(options.startedAt).toISOString(),
		endedAt: new Date(options.endedAt).toISOString(),
		durationMs: options.endedAt - options.startedAt,
		durationSeconds: (options.endedAt - options.startedAt) / 1000,
		...(result?.turnsUsed === undefined ? {} : { turnsUsed: result.turnsUsed }),
		...(result?.maxTurns === undefined ? {} : { maxTurns: result.maxTurns }),
		aborted: result?.aborted ?? false,
		...(result?.abortReason === undefined ? {} : { abortReason: result.abortReason }),
		...(result?.wrappedUp === undefined ? {} : { wrappedUp: result.wrappedUp }),
		steered: result?.steered ?? false,
		...(result ? { stopReason: terminalReviewStopReason(result) } : {}),
		...(options.firstSubmittedAt === undefined
			? {}
			: { firstSubmittedAt: new Date(options.firstSubmittedAt).toISOString() }),
		models: result ? reviewUsageByModel(result) : [],
		...(error === undefined ? {} : { error: (error instanceof Error ? error.message : String(error)).slice(0, 2000) }),
	}
}
