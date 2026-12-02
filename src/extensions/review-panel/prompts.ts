import type { ResolvedReviewScope } from "../review-targets/types.js"

export const STATIC_REVIEW_EXECUTION_GAP_PROMPT =
	"Execution is unavailable by design in this static review, not as an environment gap. Do not report the absence of shell/Git commands, setup, builds, tests, reproductions, or execution-only tools as an environment gap; no per-lens execution gaps are expected. By contrast, read, grep, or find failures are reportable environment gaps when they block available static work, including unreadable files."

export function reviewDiffContextPrompt(scope: ResolvedReviewScope): string {
	const diff = scope.diff
	if (!diff) {
		return "Pinned diff context is unavailable after a recovery error. Use the pinned checkout and any remaining original review context; do not assume a patch was available."
	}
	const comparison = `${scope.pinned.baseSha}..${scope.pinned.headSha}`
	const description =
		diff.format === "default"
			? `Pinned complete git diff ${comparison} with default context because function-context output exceeded the Git cap`
			: `Pinned full git diff --function-context ${comparison}, including removed/replaced code and Git's binary-file reports`
	return `${description}: ${diff.path} (${diff.byteSize} bytes, ${diff.lineCount} lines). Read it with the read tool. For large diffs, use offset and limit to read manageable successive line slices instead of assuming one response contains the whole patch.`
}
