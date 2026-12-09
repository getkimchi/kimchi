---
name: open-pr
description: Open or update a pull request for the current task. Use when asked to publish a completed change, including the Ferment PR turn. Covers branch selection, one self-review, committing, pushing, GitHub/GitLab creation, labels, and existing-PR comments.
---

# Open a pull request

Publish the current task as a ready-for-review GitHub pull request or GitLab merge request. Follow the repository's own instructions and PR/MR templates.

## 1. Select the branch

- Identify the repository's default branch and the branch associated with this task. Continue on the current non-default branch only when it relates to the task.
- Otherwise create a feature branch from the up-to-date default branch. If unrelated uncommitted changes are present, use a separate git worktree for this task.
- A new worktree may need dependency installation and local configuration before its checks can run.

Done when the intended task changes are on a non-default feature branch and unrelated changes remain untouched.

## 2. Review your own diff once

Inspect the diff against the merge base with the default branch. Read the changed files and their immediate context. Fix obvious correctness mistakes, debug leftovers, and unrelated changes in the task branch. This is one self-review pass, not a `/review` workflow.

Done when the diff contains only the intended task changes and obvious self-review findings are resolved.

## 3. Commit and push

Commit with a concise conventional message consistent with the repository's history. Then run:

```bash
git push -u origin <branch>
```

Use the repository's actual remote name when it is not `origin`. Publish only ordinary commits on the feature branch; preserve existing history.

Done when the feature branch and its tip commit are present on the remote.

## 4. Open or update the PR

First inspect whether this branch already has an open PR/MR.

For a **new PR/MR**:

- Use `gh pr create` on GitHub or `glab mr create` on GitLab, with the repository's default branch as base.
- Open it ready for review, not as a draft.
- Follow any `.github/pull_request_template.md`, corresponding GitLab template, or repository-documented equivalent.
- Apply labels required by repository instructions. Summarize what changed and why.
- Follow repository rules for reviewers and other metadata.

For an **existing PR/MR**, push the branch, keep its title and body unchanged, and add exactly one comment summarizing this run's changes.

The task authorization covers this feature-branch push and PR/MR creation. It does not cover the default branch, force-pushing, merging, enabling auto-merge, resolving review threads, or requesting reviewers unless repository documentation explicitly requires the last item.

Done when the PR/MR is open and ready for review, or the existing PR/MR has the new commits and one summary comment. Finish by reporting its URL and any watch or publication limitation the user needs to know.
