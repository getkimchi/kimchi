import { isFermentRunActive } from "./state.js"

export function renderFermentPromptBlock(sessionId: string, prWatchAvailable: boolean): string | undefined {
	if (!isFermentRunActive(sessionId)) return undefined
	return `## /ferment run
The user started this task with /ferment and may not be watching. The task is done only when its pull request is open: don't end your turn after a local edit or commit. Stop earlier only to wait for the user's answer to a question, or when rule 5 applies. These steps take precedence over skills or habits that stop at a local commit.
1. Research gate: before editing, read the code, docs and tests this task touches with a few targeted reads, not a survey. If the task links to a ticket, issue or document, read it first with the tools you have; if you can't, ask the user to paste it.
2. Scope statement: write "Doing X, not Y, done when Z" in one or two sentences, then start. If something material is unclear, ask with the questionnaire tool.
3. Work on a feature branch. If the current non-default branch is unrelated to this task, branch from the up-to-date default branch. Use a git worktree when the tree has unrelated uncommitted changes.
4. Opening the pull request is part of this task. When the work is done, use the \`open-pr\` skill. /ferment already authorizes committing, pushing this feature branch and opening the PR, so don't ask for approval to do that. Never push the default branch, force-push or merge. End with the PR URL.
5. If you can't open a PR (not a git repository, no remote, no access), say why and ask the user what to do with the questionnaire tool.${
		prWatchAvailable
			? ""
			: "\n6. PR Watch isn't available in this client: when you share the PR URL, tell the user CI and review fixes won't start automatically."
	}`
}
