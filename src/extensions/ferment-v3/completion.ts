import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, readFile, readlink } from "node:fs/promises"
import { join, resolve as resolvePath } from "node:path"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { FermentRun } from "./state.js"

export interface GitDelta {
	headMoved: boolean
	dirty: boolean
}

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
		(isV3AwaitingUserAnswer(input.lastAssistant) && input.retryAwaitingUser !== true)
	)
		return { kind: "skip", reason: "awaiting_user" }
	if (input.pendingInput) return { kind: "skip", reason: "pending_input" }
	if (input.planMode) return { kind: "skip", reason: "plan_mode" }
	if (!input.delta.headMoved && !input.delta.dirty) return { kind: "no_changes" }
	return { kind: "complete" }
}

const GIT_TIMEOUT_MS = 2000
/** Bounds the whole working-tree snapshot; large checkouts need longer than a ref lookup. */
const SNAPSHOT_TIMEOUT_MS = 10_000
const UNTRACKED_LIST_MAX_BYTES = 64 * 1024 * 1024
/** Untracked files up to this size are hashed by content; larger ones by size and mtime. */
const UNTRACKED_CONTENT_MAX_BYTES = 1024 * 1024
const UNTRACKED_STAT_BATCH = 64

function git(
	cwd: string,
	args: string[],
	signal: AbortSignal,
	options?: { timeout?: number; maxBuffer?: number },
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"git",
			args,
			{ cwd, signal, timeout: options?.timeout ?? GIT_TIMEOUT_MS, maxBuffer: options?.maxBuffer, encoding: "utf8" },
			(error, stdout) => {
				if (error) reject(error)
				else resolve(stdout)
			},
		)
	})
}

/** Stream a git command's stdout into SHA-256 so a large diff is never buffered. */
function gitHash(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, { cwd, signal, stdio: ["ignore", "pipe", "ignore"] })
		const hash = createHash("sha256")
		child.stdout.on("data", (chunk) => hash.update(chunk))
		child.once("error", reject)
		child.once("close", (code) => {
			if (code === 0) resolve(hash.digest("hex"))
			else reject(new Error(`git ${args[0]} exited with status ${code ?? "unknown"}`))
		})
	})
}

async function untrackedEntryDigest(root: string, path: string): Promise<string> {
	const absolute = join(root, path)
	try {
		const stats = await lstat(absolute)
		if (stats.isSymbolicLink()) return `link:${await readlink(absolute)}`
		if (stats.isFile() && stats.size <= UNTRACKED_CONTENT_MAX_BYTES)
			return `file:${createHash("sha256")
				.update(await readFile(absolute))
				.digest("hex")}`
		return `stat:${stats.mode}:${stats.size}:${stats.mtimeMs}`
	} catch {
		return "unreadable"
	}
}

async function untrackedDigest(root: string, paths: string[], signal: AbortSignal): Promise<string> {
	const hash = createHash("sha256")
	for (let start = 0; start < paths.length; start += UNTRACKED_STAT_BATCH) {
		signal.throwIfAborted()
		const batch = paths.slice(start, start + UNTRACKED_STAT_BATCH)
		const digests = await Promise.all(batch.map((path) => untrackedEntryDigest(root, path)))
		batch.forEach((path, index) => {
			hash.update(path).update("\0").update(digests[index]).update("\0")
		})
	}
	return hash.digest("hex")
}

/**
 * Hash the checkout's uncommitted state relative to HEAD: the tracked diff plus every untracked,
 * non-ignored path with its content (or size and mtime for large files). Runs from the checkout
 * root so a subdirectory cwd sees the same files. Stores no source text in the run entry.
 */
async function workingTreeFingerprint(root: string, signal: AbortSignal): Promise<string> {
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)])
	const [diff, untracked] = await Promise.all([
		gitHash(root, ["diff", "--no-ext-diff", "--binary", "--no-textconv", "HEAD", "--"], bounded),
		git(root, ["ls-files", "--others", "--exclude-standard", "-z"], bounded, {
			timeout: SNAPSHOT_TIMEOUT_MS,
			maxBuffer: UNTRACKED_LIST_MAX_BYTES,
		}),
	])
	const paths = untracked.split("\0").filter(Boolean)
	const files = await untrackedDigest(root, paths, bounded)
	return createHash("sha256").update(diff).update("\0").update(files).digest("hex")
}

async function checkoutRoot(cwd: string, signal: AbortSignal): Promise<string> {
	return resolvePath((await git(cwd, ["rev-parse", "--show-toplevel"], signal)).trim())
}

export class NotAGitRepositoryError extends Error {}

export async function readBaseline(
	cwd: string,
	signal = new AbortController().signal,
): Promise<FermentRun["baseline"]> {
	const root = await checkoutRoot(cwd, signal).catch((error: unknown) => {
		throw new NotAGitRepositoryError(error instanceof Error ? error.message : String(error))
	})
	const [head, branch, fingerprint] = await Promise.all([
		git(root, ["rev-parse", "HEAD"], signal),
		git(root, ["symbolic-ref", "--short", "-q", "HEAD"], signal).catch(() => null),
		workingTreeFingerprint(root, signal),
	])
	return { head: head.trim(), branch: branch?.trim() || null, root, fingerprint }
}

/**
 * Compare the checkout the agent works in with the run's baseline. Only edits made after the run
 * started count. A different checkout (for example a worktree the agent created) has no snapshot,
 * so any uncommitted change there counts.
 */
export async function readGitDelta(
	cwd: string,
	baseline: FermentRun["baseline"],
	signal: AbortSignal,
): Promise<GitDelta> {
	const root = await checkoutRoot(cwd, signal)
	if (root !== baseline.root) {
		const [head, status] = await Promise.all([
			git(root, ["rev-parse", "HEAD"], signal),
			git(root, ["status", "--porcelain", "--untracked-files=normal"], signal, {
				timeout: SNAPSHOT_TIMEOUT_MS,
				maxBuffer: UNTRACKED_LIST_MAX_BYTES,
			}),
		])
		return { headMoved: head.trim() !== baseline.head, dirty: status.trim().length > 0 }
	}
	const [head, fingerprint] = await Promise.all([
		git(root, ["rev-parse", "HEAD"], signal),
		workingTreeFingerprint(root, signal),
	])
	return { headMoved: head.trim() !== baseline.head, dirty: fingerprint !== baseline.fingerprint }
}
