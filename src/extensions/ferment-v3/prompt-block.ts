import { currentFermentRun } from "./state.js"

export function renderFermentPromptBlock(sessionId: string): string | undefined {
	if (currentFermentRun(sessionId)?.phase !== "working") return undefined
	return `## /ferment run
The user started this task with /ferment and may not be watching.
1. Research gate: before editing, read the code, docs and tests this task touches with a few targeted reads, not a survey.
2. Scope statement: write "Doing X, not Y, done when Z" in one or two sentences, then start. Ask with the questionnaire tool only when something material is unclear.
3. Work on a feature branch. If the current non-default branch is unrelated to this task, branch from the up-to-date default branch. Use a git worktree when the tree has unrelated uncommitted changes.
4. When the work is done, stop. Kimchi will ask you to open the PR.`
}
