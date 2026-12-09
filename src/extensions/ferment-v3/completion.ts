import { execFile } from "node:child_process"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { isAwaitingUserAnswer } from "../orchestration/continuation-nudge.js"
import type { FermentRun } from "./state.js"

export interface GitDelta {
	headMoved: boolean
	dirty: boolean
}

export type CompletionDecision =
	| { kind: "complete" }
	| { kind: "no_changes" }
	| { kind: "skip"; reason: "not_completed" | "awaiting_user" | "pending_input" | "plan_mode" }

export function decideCompletion(input: {
	outcome: "completed" | "aborted" | "error"
	lastAssistant: AssistantMessage | undefined
	planMode: boolean
	pendingInput: boolean
	delta: GitDelta
	/** One subsequent settle may pass a prose/question-mark false positive. */
	retryAwaitingUser?: boolean
}): CompletionDecision {
	if (input.outcome !== "completed") return { kind: "skip", reason: "not_completed" }
	if (
		input.lastAssistant?.stopReason !== "stop" ||
		(isAwaitingUserAnswer(input.lastAssistant) && input.retryAwaitingUser !== true)
	)
		return { kind: "skip", reason: "awaiting_user" }
	if (input.pendingInput) return { kind: "skip", reason: "pending_input" }
	if (input.planMode) return { kind: "skip", reason: "plan_mode" }
	if (!input.delta.headMoved && !input.delta.dirty) return { kind: "no_changes" }
	return { kind: "complete" }
}

function git(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", args, { cwd, signal, timeout: 2000, encoding: "utf8" }, (error, stdout) => {
			if (error) reject(error)
			else resolve(stdout)
		})
	})
}

export async function readGitDelta(
	cwd: string,
	baseline: FermentRun["baseline"],
	signal: AbortSignal,
): Promise<GitDelta> {
	const [head, status] = await Promise.all([
		git(cwd, ["rev-parse", "HEAD"], signal),
		git(cwd, ["status", "--porcelain", "--untracked-files=normal"], signal),
	])
	return { headMoved: head.trim() !== baseline.head, dirty: status.trim().length > 0 }
}
