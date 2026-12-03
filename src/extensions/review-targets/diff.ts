import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { writeReviewContextFile } from "./context-files.js"
import { GitCommandError, gitBytes } from "./git.js"
import type { ResolvedReviewTarget, ReviewDiffContext, ReviewLimitation } from "./types.js"

export const REVIEW_DIFF_FILENAME = "diff.patch"

function patchLineCount(patch: Buffer): number {
	if (patch.length === 0) return 0
	let lines = patch[patch.length - 1] === 0x0a ? 0 : 1
	for (const byte of patch) if (byte === 0x0a) lines += 1
	return lines
}

function patchDigest(patch: Buffer): string {
	return createHash("sha256").update(patch).digest("hex")
}

function diffArgs(baseSha: string, headSha: string, functionContext: boolean): string[] {
	return [
		"diff",
		...(functionContext ? ["--function-context"] : []),
		"--unified=3",
		"--no-color",
		"--no-ext-diff",
		"--no-textconv",
		"--submodule=short",
		"--find-renames",
		`${baseSha}..${headSha}`,
		"--",
	]
}

function outputCapExceeded(error: unknown): boolean {
	return (
		error instanceof GitCommandError &&
		(error.cause as NodeJS.ErrnoException | undefined)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
	)
}

export function reviewDiffLimitations(diff: ReviewDiffContext): ReviewLimitation[] {
	if (diff.format !== "default") return []
	return [
		{
			code: "diff_reduced_context",
			message: "Function-context output exceeded the Git cap; the complete default-context patch is provided instead.",
		},
	]
}

function replaceDiffLimitations(limitations: readonly ReviewLimitation[], diff: ReviewDiffContext): ReviewLimitation[] {
	return [
		...limitations.filter((item) => item.code !== "diff_reduced_context" && item.code !== "diff_unavailable"),
		...reviewDiffLimitations(diff),
	]
}

/** Write the exact pinned patch without converting content or truncating Git's output. */
export async function writeReviewDiff(
	root: string,
	contextDir: string,
	baseSha: string,
	headSha: string,
	signal?: AbortSignal,
): Promise<ReviewDiffContext> {
	let format: "function-context" | "default" = "function-context"
	let patch: Awaited<ReturnType<typeof gitBytes>>
	try {
		patch = await gitBytes(root, diffArgs(baseSha, headSha, true), { signal })
	} catch (error) {
		if (signal?.aborted || !outputCapExceeded(error)) throw error
		format = "default"
		patch = await gitBytes(root, diffArgs(baseSha, headSha, false), { signal })
	}
	const path = await writeReviewContextFile(contextDir, REVIEW_DIFF_FILENAME, patch.stdout)
	return {
		path,
		byteSize: patch.stdout.length,
		lineCount: patchLineCount(patch.stdout),
		format,
		sha256: patchDigest(patch.stdout),
	}
}

/** Regenerate the patch from durable pinned identities, including after a crash. */
export async function materializeReviewDiff(
	target: ResolvedReviewTarget,
	signal?: AbortSignal,
): Promise<ResolvedReviewTarget> {
	const diff = await writeReviewDiff(
		target.scope.checkoutPath,
		target.scope.contextDir,
		target.scope.pinned.baseSha,
		target.scope.pinned.headSha,
		signal,
	)
	return {
		...target,
		scope: { ...target.scope, diff, limitations: replaceDiffLimitations(target.scope.limitations, diff) },
	}
}

/** Reuse a digest-intact artifact on ordinary startup; older or incomplete scopes are regenerated. */
export async function ensureReviewDiff(
	target: ResolvedReviewTarget,
	signal?: AbortSignal,
): Promise<ResolvedReviewTarget> {
	const diff = target.scope.diff
	if (diff?.sha256 && diff.path === join(target.scope.contextDir, REVIEW_DIFF_FILENAME)) {
		try {
			const metadata = await lstat(diff.path)
			if (metadata.isFile() && !metadata.isSymbolicLink() && metadata.size === diff.byteSize) {
				const contents = await readFile(diff.path)
				if (patchDigest(contents) === diff.sha256) return target
			}
		} catch {
			// Regeneration below provides the useful error if the context is not writable.
		}
	}
	return materializeReviewDiff(target, signal)
}
