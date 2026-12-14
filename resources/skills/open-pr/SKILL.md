---
name: open-pr
description: Open or update the current task's PR or MR.
---

# Open a pull request

Publish the current task as a ready-for-review GitHub pull request or GitLab merge request. This skill is the whole publishing flow: write the title and body yourself from the task and the diff, and follow the repository's own PR/MR instructions and templates.

The task authorizes everything below: committing, pushing the feature branch, opening its PR/MR, and the one summary comment on an existing one. Every other remote action still needs the user's approval, in particular pushing the default branch, force-pushing, merging, enabling auto-merge, resolving review threads, and requesting reviewers (unless repository instructions require reviewers).

## 1. Select the feature branch

- Find the default branch and the current branch. Keep the current branch when it is a non-default branch for this task.
- Otherwise create a feature branch from the up-to-date default branch. When unrelated uncommitted changes are present, create it in a separate git worktree so they stay where they are.
- A new worktree may need dependency installation and local configuration before its checks run.

Done when the task's changes are on a feature branch and unrelated changes are untouched.

## 2. Review your own diff once

Read the diff against the merge base with the default branch, with the changed files' immediate context. Fix correctness mistakes, debug leftovers, and changes unrelated to the task. One pass.

Done when the diff holds only the task's changes.

## 3. Commit and push

Stage only the task's changes. Commit with a concise message in the style of the repository's history, then push the feature branch to its remote (usually `origin`):

```bash
git push -u origin <branch>
```

Run the push and the PR/MR command each as its own command (`cd <checkout> && …` is fine), with literal arguments: write the body to a file under the checkout's `.kimchi/docs/` and pass it with `--body-file` (GitHub) or `--description-file` (GitLab) rather than `$(…)`. Add ordinary commits on top of the existing history.

Done when the branch's tip commit is on the remote.

## 4. Open or update the PR/MR

Check whether the feature branch already has an open PR/MR.

- **None open:** create it with `gh pr create` (GitHub) or `glab mr create` (GitLab), based on the default branch and ready for review. Fill in the repository's PR/MR template when there is one. Add the labels and metadata its instructions ask for.
- **One open:** keep its title and body, and add one comment summarizing this run's changes.

Done when the PR/MR is open and ready for review, or the open one has the new commits and the summary comment. End with its URL, plus any limitation the user needs to know (for example, CI or review fixes won't start automatically).
