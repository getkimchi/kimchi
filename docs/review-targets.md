# Review target resolution

`src/extensions/review-targets/` is the surface-independent library for resolving local and provider-backed review comparisons. It does not register a command, create reviewer worktrees, select lenses, or render a report. Local callers pass `ctx.cwd` as `root`; headless callers pass their explicit checkout path instead. Provider URLs may resolve outside a checkout through the managed repository cache. Neither local nor headless use defaults to the process working directory.

## Public entry points

```ts
parseReviewTargetArgs(args: readonly string[]): ParsedReviewRequest
getReviewTargetChoices(request: BareReviewRequest, options: ReviewInvocationOptions): Promise<ReviewTargetChoices>
resolveReviewTarget(request: ExplicitReviewRequest, options: ResolveReviewTargetOptions): Promise<ResolvedReviewTarget>
cleanupReviewSnapshot(options: CleanupReviewSnapshotOptions): Promise<void>
cleanupStaleReviewSnapshots(options: CleanupStaleReviewSnapshotsOptions): Promise<RemovedReviewSnapshot[]>
```

`parseReviewTargetArgs` accepts tokens after `/review` for a bare invocation, `working-tree`, `branch <ref>`, a bare branch name, or a GitHub PR/GitLab MR URL. Branch options include `--base <ref>`, `--prefer local|remote`, `--include-working-tree`, and `--fetch`; provider URLs accept `--base` and `--fetch` but not working-tree or divergence options. Lens and concurrency options are removed before the shared grammar classifies the target, so completions and parsing accept the same options in the same positions. Ref values beginning with an option prefix are rejected. GitHub URLs are limited to `https://github.com/<owner>/<repo>/pull/<number>`; GitLab accepts `<project>/-/merge_requests/<number>` on any HTTPS host, retaining nested groups.

The bare-choice result always contains Working tree followed by Branch and includes explicit command syntax for clients without a picker. Every choice has an `available` flag. An available Working tree is preselected when non-ignored or potentially hidden edits exist; Branch is preselected otherwise. If working-tree preflight finds an applicable content filter or working-tree encoding, Working tree instead has `available: false`, an `unavailableReason`, and no preselection, while Branch stays available so users can choose a committed comparison. `workingTreeStatus` is `clean`, `edits`, or `possible-edits`. The last state reports capped `flaggedPaths` plus their total count for index entries with assume-unchanged or skip-worktree, and also covers preflight checks stopped before status inspection. Rendering and dispatch remain surface concerns.

`ReviewInvocationOptions.excludedDirectories` lists explicit Kimchi-owned paths
to omit from working-tree discovery and stability checks. Directories are
matched exactly, including all descendants; lookalike siblings are not matched.
This includes the effective context/output roots used by the command adapter,
with canonicalization through an existing ancestor to cover symlink spellings
and output roots that do not exist yet.

`ResolvedReviewScope` contains the original ref spellings and optional symbolic base display ref, immutable base/tip/head object IDs, target kind, whether the head is a snapshot, changed/anchorable/unanchorable file counts, context paths, pinned diff metadata, anchor source, structured limitations, and optional sanitized PR/MR presentation metadata. `ResolvedReviewTarget.repositoryRelation` records whether provider resolution reused the current checkout or an external cache. Its `baseDisplayRef` resolves a symbolic remote HEAD for display only. `ResolvedReviewTarget.cleanup` removes owned snapshot/provider refs and any temporary cached-provider checkout; the standalone cleanup function removes only private snapshot refs, while stale cleanup removes old private snapshot/provider refs that still match their expected head.

## Subprocess and conversion safety

Every internal Git subprocess, including config inspection, fetching, and all cleanup paths, runs with `core.hooksPath` set to a fresh process-owned empty directory. Repository hooks under `.git/hooks` or a configured `core.hooksPath` therefore cannot execute. A real empty directory is used instead of a platform-specific device path; marker-hook tests cover both configured hook locations on POSIX Git runners.

Working-tree resolution and bare-choice discovery use a non-converting preflight before status, content diffs, or index capture. A configured filter driver alone is ordinary and does not block resolution: globally installed LFS is fine when no in-scope path uses it. Candidate discovery covers staged changes, working-tree modifications, and non-ignored untracked files, then batches those paths through `git check-attr --stdin -z`. A path is rejected only when its `filter` attribute names a driver with a configured clean/smudge/process command, or it has a `working-tree-encoding` attribute. The existing error names the path and driver, capped at 20 entries plus the remainder count.

Attributes at any `.gitattributes` level, `.git/info/attributes`, and `core.attributesFile` all apply. An attribute on an unchanged path outside the comparison does not block review. An in-scope LFS path is still rejected because faithfully reproducing its result would require the filter. Committed-only branch comparisons do not inspect or convert working-tree contents, so filter attributes do not block them; `--include-working-tree` applies the snapshot rules. Discovery and external-diff suppression avoid executing conversions, and actual subprocesses additionally replace discovered filter executables with empty pass-through values as defense in depth. Every discovered driver also receives `required=false`, preventing Git from aborting a checkout because the filter was deliberately disabled. Reviewers must therefore treat a filtered path in a reviewer worktree as its stored, unfiltered blob—for LFS, pointer text rather than the smudged file contents. This applies equally to required and non-required filters and avoids executing repository-configured programs.

Custom diff drivers and textconv commands are allowed; repositories are not rejected for `diff=` attributes or `diff.<driver>` configuration. Every production diff-producing command passes both `--no-ext-diff` and `--no-textconv`, so these drivers are never executed. Porcelain status and ref-inspection commands do not produce patches, and the library has no production `log`, content `show`, or `diff-tree` calls. Dirty working-tree and committed branch comparisons have executable-marker regression coverage.

Network access is resolution-scoped rather than globally enabled. An unknown bare branch gets one narrow explicit fetch, and provider resolution authorizes its required metadata, head, and base fetches even when `--fetch` is absent. A selected remote-tracking base gets its own narrow `+refs/heads/<branch>:refs/remotes/<remote>/<branch>` fetch, with the run's cancellation signal and a 60-second bound, before merge-base calculation. Local branch heads and local bases are not fetched; working-tree-only comparisons keep their HEAD base. Other local object reads without `--fetch` use `GIT_NO_LAZY_FETCH=1`; missing objects fail with `missing_object` and explain that the caller should make the promisor reachable and retry with `--fetch`. With `--fetch`, the full remote fetch and later object reads can hydrate promised objects. A no-op remote-ref fetch can therefore still hydrate filtered historical blobs needed for the pinned comparison. An authorized failure with an unreachable promisor reports its Git error without suggesting another `--fetch`.

A base-refresh failure is non-fatal: target resolution continues with the local remote-tracking ref and issues one warning that includes the base commit's committer date. This preserves offline review while making a potentially stale base explicit instead of silently reporting unrelated old changes.

## Base selection and fetching

An explicit `--base` wins. Otherwise a validated PR/MR target branch wins, then the selected remote's symbolic `refs/remotes/<remote>/HEAD`, then remote and local `main`/`master` candidates in that order. Fallback candidates are deduplicated when they identify the same commit. The TUI confirms a single fallback or lets the user pick/enter another base. Non-interactive resolution accepts one unambiguous candidate and otherwise fails with the available refs named.

Remote selection follows an explicitly selected remote, then a remote present in the target refs, then `origin`, then a single configured remote. `--fetch` runs `git fetch --no-tags --no-recurse-submodules <remote>` before refs are resolved and pinned, intentionally changing `FETCH_HEAD` and possibly the remote's tracking refs. Apart from narrow/provider fetches and owned private refs, target resolution does not mutate user refs.

A bare name present as both local and selected-remote tracking branches uses the local ref when their SHAs match. Otherwise the TUI offers both revisions with ahead/behind counts; ACP/headless requires `--prefer local|remote`. A remote-only branch is used directly. If no candidate exists locally, one `+refs/heads/<name>:refs/remotes/<remote>/<name>` fetch is attempted before reporting `unknown_revision`; transport details are not copied into that error.

Provider metadata is requested through `gh`/`glab`, with unauthenticated public API fallback only for a missing CLI or unusable authentication and a 30-second deadline. Environment GitLab tokens are passed only when their configured host matches the review host; a pasted different host cannot redirect them, and any saved `glab` authentication remains specific to its configured host. URLs containing credentials or decoded controls/format characters are rejected; other URLs are reduced to origin plus path before use or persistence, and control and escape sequences are removed from provider display text. A unique `refs/kimchi/review/(pr|mr)-<number>-<uuid>` ref is fetched for each resolution and compared with the reported head SHA. The actual fetched SHA, not the reported name, is the review head. The implicit provider target branch is always refreshed once during provider preparation; the subsequent comparison re-resolves that tracking ref before merge-base calculation without repeating the identical network fetch. Explicit bases retain the ordinary branch-comparison refresh.

Provider provenance is independent of the Git remote used for fetching: those refs can point to fork code. GitHub classifies `isCrossRepository` and, when present, differing head owner/name as a fork; its public API requires a positive head repository identity. GitLab requires matching source and target project IDs for `same`, differing IDs for `fork`, and treats missing IDs as `unknown`. Missing public API identity or any unresolved doubt stays `unknown`, never silently `same`. Bare branches do not use PR/MR provenance and retain local-branch trust.

If no local remote matches the provider host and project, resolution uses `~/.kimchi/review-repos/<host>/<path>.git`. Cache locking uses `proper-lockfile` with 60-second stale takeover, bounded waits, and cancellation on compromise; ownership is retained until the temporary checkout and private ref are cleaned up. Clone/cache-fetch operations default to a configurable 15-minute deadline and cached fetches prune removed upstream refs. New clones use a staging directory followed by rename, with a recoverable backup for invalid caches and cleanup of abandoned staging/backup siblings. Locked maintenance collects stale cached-provider worktrees and their temp directories. A temporary detached worktree lets the normal resolver/runner consume the bare cache; final cleanup removes that worktree and the resolution's private head ref. An explicit cached base prefers its freshly fetched remote-tracking branch. A cached repository remains `unknown`/external for change-trust purposes even when provider metadata positively identifies a same-repository or fork head.

Fully qualified branch refs under `refs/heads/`, `refs/remotes/`, or the owned provider namespace resolve only themselves. Unqualified branches check local and remote candidates, while an unqualified same-named tag retains the historical ambiguity rules. A name that exists only as a tag reports that it is a tag, not a branch, and suggests using it as `--base`. Option-like refs are rejected. A base may additionally be a tag or full object ID.

After a successful base refresh, the remote-tracking ref is resolved again before `merge-base <base-tip> <selected-tip>` runs; merge-base is never computed against the pre-fetch SHA. The resulting merge-base commit is the immutable base object ID. `--include-working-tree` requires the selected tip to be identical to the checkout's `HEAD` before capture. A working-tree-only comparison uses the checkout `HEAD` as both its base tip and selected tip.

## Frozen working-tree snapshots

A dirty snapshot is a synthetic commit with the selected tip as its parent. Capture uses `GIT_INDEX_FILE` pointing to a new temporary index, `read-tree <tip>`, `git update-index --add --remove -z --stdin`, `write-tree`, and `commit-tree`. Changed paths are NUL-delimited and passed through stdin rather than argv, so argument length is independent of changed-file count. Literal path input treats a staged path deleted from disk as removed and accepts force-added ignored files. Every path stays literal under the central pathspec environment, including brackets, wildcard characters, and leading-colon pathspec magic. Because `git diff` does not consistently support pathspec files, stability verification performs a second scoped temporary-index capture with the same stdin input and compares tree object IDs. No Git call relies on glob expansion. Starting from `HEAD` and adding only staged, modified, deleted, and non-ignored untracked paths makes final on-disk content win when versions differ without touching unrelated paths or their filters. Empty clean targets reuse the selected tip without creating a synthetic commit. A second scope discovery detects paths that become modified during capture.

`git ls-files -v` runs before clean-tree decisions and capture. Any assume-unchanged or skip-worktree entry produces an explicit `unsupported_index_flags` error naming capped paths and the remainder count. Bare choices report such a tree as `possible-edits`, never clean.

All Git subprocesses use `GIT_OPTIONAL_LOCKS=0`, so status and diff cannot refresh the user's index. Status uses `--ignore-submodules=dirty` to avoid running filters configured only inside submodules; gitlink revision changes still fail explicitly, while edits wholly inside a submodule remain outside the parent snapshot they never contributed to. Capture does not mutate `HEAD`, the current branch, the working tree, the real index, or `refs/stash`. Post-capture checks reject working-tree diffs or new untracked files, and capture fails if `HEAD` moves. The successful stability check is the capture boundary; edits beginning after that boundary belong to a later review, not the pinned snapshot. Git's usual path/stat race limitations still apply to filesystem changes that are deliberately concealed from Git itself.

Private refs use this reserved namespace:

```text
refs/kimchi/review/snapshots/<uuid>
```

This is deliberately distinct from provider review refs and other extension-owned refs. Keep a snapshot ref until all reviewer worktrees and verification using that head are finished. The returned cleanup closure uses a fresh bounded 30-second signal instead of the resolution's signal. Only a genuinely absent ref counts as successful idempotent cleanup; cancellation, timeout, Git failure, and changed ref state are errors. Objects remain for normal Git maintenance and are never pruned by cleanup. Persisted `snapshotRef` and `headSha` can be passed to `cleanupReviewSnapshot` after interruption.

A hard kill between ref creation and scope persistence can leave an unowned snapshot or provider ref. `cleanupStaleReviewSnapshots({ root, olderThanMs, signal })` scans the private namespaces, compares each referenced commit's committer timestamp with the cutoff, deletes only older refs guarded by their expected head, and returns the removed `{ ref, headSha }` entries. The stage 5 coordinator must call it at startup with a conservative threshold, suggested 24 hours, greater than the maximum possible live review age. Every in-use ref must therefore always be younger than the reclamation cutoff.

The following inputs fail explicitly rather than dropping content:

- unmerged paths;
- staged, unstaged, untracked, or differently captured submodule revisions;
- working-tree requests before the first commit (`no_commits`);
- sparse checkouts;
- an applicable configured filter or working-tree encoding on an in-scope working-tree path;
- assume-unchanged or skip-worktree index paths;
- working-tree changes detected during capture, a moving checkout `HEAD`, or an unsafe context directory.

Binary content, deletion-only diffs, pure renames, pure mode changes, submodules already committed in a branch comparison, and other entries without new-side text hunks receive `reason: "no_patch"` in local anchor data. Large Git output beyond the subprocess cap is an error, never a truncated map.

## Pinned diff context

Local target resolution and manifest preparation both atomically write `diff.patch` beside `commentable-lines.json`, before any review agent starts. They first request `git diff --function-context --unified=3 --no-color --no-ext-diff --no-textconv --submodule=short --find-renames <base>..<head>` for the immutable pinned IDs through `gitBytes`, with hooks and configured content filters also disabled. The explicit context width and forced flags keep user diff configuration from changing the patch shape. Binary changes remain in Git's ordinary patch representation; the artifact is not truncated. If function-context output exceeds the safe-Git cap, the coordinator retries without `--function-context` but retains every other flag, records `diff_reduced_context`, and supplies the complete default-context patch instead. Other Git failures propagate, and an overflowing default-context patch also remains an error rather than a partial artifact.

`scope.diff` records the artifact path, exact byte size, line count, format, and SHA-256 digest. Lens, follow-up, and orchestrator prompts use that metadata to describe the available patch and direct agents to the `read` tool with `offset` and `limit` for manageable slices. Ordinary startup reuses only a regular file whose path, size, and digest match; an older scope without metadata, an unexpected metadata/read error, or a missing/mismatched/symlink file is regenerated. Wrap-up attempts regeneration from the persisted pinned IDs before resuming agents, but records `diff_unavailable` and continues durable recovery if that optional artifact cannot be produced.

Normal target cleanup removes `diff.patch` for an actual dirty working-tree snapshot so uncommitted content does not linger after the run; repeated cleanup remains safe. Clean working-tree requests and committed-only branch comparisons resolve to pinned commits, so their patches remain in the context directory after cleanup for reuse and recovery. As before, snapshot-ref cleanup leaves the underlying Git objects for normal Git maintenance.

## Anchor-map correspondence

The resolver computes changed paths with NUL-delimited `git diff --name-only -z` and uses that list as the sole pathname authority. It parses new-side ranges from zero-context unified hunks for the same pinned comparison, forcing `--submodule=short` so user diff configuration cannot remove patch headers. Text ranges are inclusive. Path dictionaries are built with own data properties so `__proto__`, `constructor`, `prototype`, and similar names survive serialization unchanged.

The resulting `commentable-lines/v1` document is atomically written into `commentable-lines.json`, using `review-submit`'s `resolveReviewDirectories` and `checkReviewDirectory` rules with creation enabled. It carries `merge_base_sha` equal to `scope.pinned.baseSha` and `commit_sha` equal to `scope.pinned.headSha`.

A provider map is accepted only when all of the following hold:

1. The head is not a dirty working-tree snapshot. Confirmed committed comparisons, including a clean working-tree invocation, may use provider anchors.
2. The input has a valid `commentable-lines/v1` shape.
3. `merge_base_sha` and `commit_sha` exactly equal the pinned base and head object IDs, respectively. Ref names, dates, tree IDs, branch names, and provider PR numbers are not substitutes.

The provider side must therefore supply both full object IDs for the exact diff from which its new-side hunks were derived and the anchor map shape already consumed by `review-submit/store.ts`. Provider data is passed explicitly in `providerAnchorMap`; an existing context file is never implicitly trusted as provider evidence. Missing, malformed, mismatched, and dirty-snapshot cases fall back to local anchors and return a structured limitation explaining that local publishing needs fresh provider validation.

The focused tests exercise generated maps, including prototype-named paths, through the real `submitFinding` store. They also verify that a provider range for a committed head cannot be transferred to a later dirty snapshot's line numbers.

## Later stages

Reviewer worktrees and permission enforcement, panel/lens parsing and scheduling, reconciliation, `/review` registration and rendering in TUI/ACP, APA manifest integration, and provider publishing are intentionally outside this library's stage 2 scope. The stage 5 coordinator additionally owns startup stale-ref reclamation and timely normal cleanup.
