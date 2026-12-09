import { resolve as resolvePath } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { git, NEVER_ABORTED } from "./git.js"
import type { FermentRun } from "./state.js"

export type CompletionDecision =
	| { kind: "complete" }
	| { kind: "no_changes" }
	| { kind: "skip"; reason: "not_completed" | "awaiting_user" | "pending_input" | "plan_mode" }

/** V3's stricter check: summary URLs/code and common conversational offers do not mean a user must answer. */
export function isV3AwaitingUserAnswer(message: AssistantMessage): boolean {
	const text = message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("")
	const withoutCode = text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "")
	const withoutUrls = withoutCode.replace(/https?:\/\/[^\s<>()]+/gi, "")
	const withoutTrailingOffers = withoutUrls.replace(
		/\b(?:let me know|feel free to ask|if you have (?:any )?questions|say the word)[^.!?]*[.!?]?\s*$/i,
		"",
	)
	const normalized = withoutTrailingOffers.trim()
	return (
		normalized.includes("?") ||
		/\b(?:waiting (?:on|for) (?:you|your)|await(?:ing)? (?:you|your|the user)|tell me (?:if|whether|which|how|when))\b/i.test(
			normalized,
		) ||
		// Approval requests often end without a question mark: "Please approve this scenario so I can record it."
		/\b(?:(?:please|kindly) (?:approve|confirm|choose|pick|select|decide|reply|answer)|once you (?:approve|confirm|reply|answer|decide)|(?:need|needs|require|requires) your (?:approval|confirmation|go-ahead|answer|input|decision))\b/i.test(
			normalized,
		)
	)
}

/**
 * The one rule for pausing a Ferment run while the agent seems to wait on the user. `escapeUsed` is the
 * one-time escape: after one pause, the next settle passes a false positive instead of parking the run until the
 * user types.
 */
export function isParkedOnUser(message: AssistantMessage, escapeUsed: boolean): boolean {
	return isV3AwaitingUserAnswer(message) && !escapeUsed
}

export function decideCompletion(input: {
	outcome: "completed" | "aborted" | "error"
	lastAssistant: AssistantMessage | undefined
	planMode: boolean
	pendingInput: boolean
	/** Whether the checkout holds work to publish (see `readPublishState`). */
	hasWork: boolean
	/** One subsequent settle may pass a prose/question-mark false positive. */
	retryAwaitingUser?: boolean
}): CompletionDecision {
	if (input.outcome !== "completed") return { kind: "skip", reason: "not_completed" }
	if (
		input.lastAssistant?.stopReason !== "stop" ||
		isParkedOnUser(input.lastAssistant, input.retryAwaitingUser === true)
	)
		return { kind: "skip", reason: "awaiting_user" }
	if (input.pendingInput) return { kind: "skip", reason: "pending_input" }
	if (input.planMode) return { kind: "skip", reason: "plan_mode" }
	if (!input.hasWork) return { kind: "no_changes" }
	return { kind: "complete" }
}

/** Bounds the one `git status` at completion; large checkouts need longer than a ref lookup. */
const STATUS_TIMEOUT_MS = 10_000
const STATUS_MAX_BYTES = 64 * 1024 * 1024

async function checkoutRoot(cwd: string, signal: AbortSignal): Promise<string> {
	return resolvePath((await git(cwd, ["rev-parse", "--show-toplevel"], signal)).trim())
}

/** True when a git call was killed by its timeout or an abort, as opposed to git itself failing. */
function isTimeout(error: unknown): boolean {
	const failure = error as { killed?: boolean; name?: string; code?: unknown } | undefined
	return failure?.killed === true || failure?.name === "AbortError" || failure?.code === "ABORT_ERR"
}

/** The cheap facts recorded at the start of a run. Throws when any of them can't be read. */
export async function readBaseline(cwd: string, signal = NEVER_ABORTED): Promise<NonNullable<FermentRun["baseline"]>> {
	const root = await checkoutRoot(cwd, signal)
	const [head, branch] = await Promise.all([
		git(root, ["rev-parse", "HEAD"], signal),
		git(root, ["symbolic-ref", "--short", "-q", "HEAD"], signal).catch(() => null),
	])
	return { head: head.trim(), branch: branch?.trim() || null, root }
}

async function refExists(root: string, ref: string, signal: AbortSignal): Promise<boolean> {
	return git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], signal).then(
		() => true,
		() => false,
	)
}

/** The default branch's ref: origin's HEAD when known, else the first of main and master that exists. */
async function defaultBranchRef(root: string, signal: AbortSignal): Promise<string | undefined> {
	const origin = await git(root, ["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"], signal).catch(() => "")
	if (origin.trim() && (await refExists(root, origin.trim(), signal))) return origin.trim()
	for (const ref of ["origin/main", "origin/master", "main", "master"]) {
		if (await refExists(root, ref, signal)) return ref
	}
	return undefined
}

export type PublishState =
	| { kind: "publish" }
	| { kind: "nothing" }
	/** Truly no repository, or one with no commits. Never used for a timeout. */
	| { kind: "no_repository" }
	/** `git status` hit its limit and no cheaper signal found work. */
	| { kind: "status_timeout" }
	/** A cheap git call timed out or failed unexpectedly. */
	| { kind: "unreadable" }

/**
 * Does the checkout hold work for a PR? Checked cheapest first, stopping at the first hit: HEAD moved since
 * the run started; the current branch is not the default branch and has commits ahead of it; uncommitted
 * changes (`git status`, run only when the first two are false). Changes that were uncommitted before the
 * run count as work: an accepted limitation, since the run keeps no snapshot of the working tree.
 */
export async function readPublishState(
	cwd: string,
	baseline: FermentRun["baseline"],
	signal = NEVER_ABORTED,
): Promise<PublishState> {
	let root: string
	try {
		root = await checkoutRoot(cwd, signal)
	} catch (error) {
		return isTimeout(error) ? { kind: "unreadable" } : { kind: "no_repository" }
	}
	let head: string
	try {
		head = (await git(root, ["rev-parse", "--verify", "-q", "HEAD"], signal)).trim()
	} catch (error) {
		return isTimeout(error) ? { kind: "unreadable" } : { kind: "no_repository" }
	}
	if (baseline && head !== baseline.head) return { kind: "publish" }
	try {
		const [branch, defaultRef] = await Promise.all([
			git(root, ["symbolic-ref", "--short", "-q", "HEAD"], signal).catch(() => ""),
			defaultBranchRef(root, signal),
		])
		const current = branch.trim()
		if (current && defaultRef && current !== defaultRef.replace(/^origin\//, "")) {
			const ahead = await git(root, ["rev-list", "--count", `${defaultRef}..HEAD`], signal)
			if (Number.parseInt(ahead.trim(), 10) > 0) return { kind: "publish" }
		}
	} catch {
		return { kind: "unreadable" }
	}
	try {
		const status = await git(root, ["status", "--porcelain", "--untracked-files=normal"], signal, {
			timeout: STATUS_TIMEOUT_MS,
			maxBuffer: STATUS_MAX_BYTES,
		})
		return status.trim() ? { kind: "publish" } : { kind: "nothing" }
	} catch (error) {
		return isTimeout(error) || (error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
			? { kind: "status_timeout" }
			: { kind: "unreadable" }
	}
}
