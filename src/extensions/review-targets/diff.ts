import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { writeReviewContextFile } from "./context-files.js"
import { gitBytes } from "./git.js"
import type { ResolvedReviewTarget, ReviewDiffContext } from "./types.js"

export const REVIEW_DIFF_FILENAME = "diff.patch"

function patchLineCount(patch: Buffer): number {
	if (patch.length === 0) return 0
	let lines = patch[patch.length - 1] === 0x0a ? 0 : 1
	for (const byte of patch) if (byte === 0x0a) lines += 1
	return lines
}

/** Write the exact pinned patch without converting content or truncating Git's output. */
export async function writeReviewDiff(
	root: string,
	contextDir: string,
	baseSha: string,
	headSha: string,
	signal?: AbortSignal,
): Promise<ReviewDiffContext> {
	const patch = await gitBytes(
		root,
		[
			"diff",
			"--function-context",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--submodule=short",
			"--find-renames",
			`${baseSha}..${headSha}`,
			"--",
		],
		{ signal },
	)
	const path = await writeReviewContextFile(contextDir, REVIEW_DIFF_FILENAME, patch.stdout)
	return { path, byteSize: patch.stdout.length, lineCount: patchLineCount(patch.stdout) }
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
	return { ...target, scope: { ...target.scope, diff } }
}

/** Reuse an intact artifact on ordinary startup; older or incomplete scopes are regenerated. */
export async function ensureReviewDiff(
	target: ResolvedReviewTarget,
	signal?: AbortSignal,
): Promise<ResolvedReviewTarget> {
	const diff = target.scope.diff
	if (diff && diff.path === join(target.scope.contextDir, REVIEW_DIFF_FILENAME)) {
		try {
			const metadata = await lstat(diff.path)
			if (metadata.isFile() && !metadata.isSymbolicLink() && metadata.size === diff.byteSize) return target
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		}
	}
	return materializeReviewDiff(target, signal)
}
