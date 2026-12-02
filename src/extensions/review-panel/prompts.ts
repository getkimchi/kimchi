import type { ResolvedReviewScope } from "../review-targets/types.js"

export const STATIC_REVIEW_EXECUTION_GAP_PROMPT =
	"Execution is unavailable by design in this static review, not as an environment gap. Do not report the absence of shell/Git commands, setup, builds, tests, reproductions, or execution-only tools as an environment gap; no per-lens execution gaps are expected. Report a gap only for a static read-only action the available tools could have performed but could not complete, such as an unreadable file."

export function reviewDiffContextPrompt(scope: ResolvedReviewScope): string {
	const diff = scope.diff
	if (!diff) throw new Error("The pinned review diff must be materialized before starting review agents.")
	return `Pinned full git diff --function-context ${scope.pinned.baseSha}..${scope.pinned.headSha}, including removed/replaced code and Git's binary-file reports: ${diff.path} (${diff.byteSize} bytes, ${diff.lineCount} lines). Read it with the read tool. For large diffs, use offset and limit to read manageable successive line slices instead of assuming one response contains the whole patch.`
}
