import { currentFermentRun } from "./state.js"

export function renderFermentPromptBlock(sessionId: string): string | undefined {
	if (currentFermentRun(sessionId)?.phase !== "working") return undefined
	const noRepository = currentFermentRun(sessionId)?.baseline === null
	return `## /ferment run
The user started this task with /ferment and may not be watching.
1. Research gate: before editing, read the code, docs and tests this task touches with a few targeted reads, not a survey.
2. Scope statement: write "Doing X, not Y, done when Z" in one or two sentences, then start. Ask with the questionnaire tool only when something material is unclear.
3. Work on a feature branch. If the current non-default branch is unrelated to this task, branch from the up-to-date default branch. Use a git worktree when the tree has unrelated uncommitted changes.
${noRepository ? "4. If this folder isn't a git repository, or the repository can't be used, ask the user with the questionnaire tool what to do: initialize a repository here, switch to the right directory, or carry on without a PR.\n" : ""}${noRepository ? "5" : "4"}. When the work is done, stop: write no final summary or wrap-up, and send no Inbox message or other notification. Kimchi will ask you to open the PR next, and that reply carries the PR URL.`
}
