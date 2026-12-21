# `/review`, manifests, and headless panel protocol

`src/extensions/review-command/` connects the target resolver, reviewer runner,
and panel coordinator to TUI, ACP, and print sessions. All three entry points use
the same target, trust, and panel workflow. Interactive `/review` is
experimental: launch with `--enable-experimental-features` to register it in the
TUI and ACP command lists and completions. Without that opt-in, it is an ordinary
unknown command. A bare `/review` reviews the current branch against its inferred
base when commits are ahead, including uncommitted changes when present. With no
commits ahead, it reviews a dirty working tree. When no base or reviewable target
can be inferred, or there is nothing to review, the TUI offers Working tree and
Branch; ACP and print sessions retain the explicit-syntax fallback. Automatic
selection emits one short notice naming the target, and `--fetch` still applies.
Successful bare discovery carries its completed full fetch into automatic
resolution, avoiding a duplicate full fetch while retaining the narrow base
refresh and authorization for lazy object reads. If the resolved comparison
for an automatically selected branch has zero changed files, including a
working-tree snapshot whose changes cancel the committed diff, the command
cleans up the target and stops with a no-changes notice before creating a run.

The `kimchi -p --review ... '/review --manifest ...'` path is always registered
and does not require the experimental flag. All `--review*` switches,
`--trust-change`, and `--allow-install` are hidden from `--help` but continue to
parse normally.

```text
/review [panel options] [--fetch] [--context <file>]...
/review working-tree [panel options] [--fetch] [--context <file>]...
/review <branch> [--base <ref>] [--prefer local|remote] [panel options] [--fetch] [--context <file>]...
/review branch <ref> [--base <ref>] [--prefer local|remote] [--include-working-tree] [panel options] [--fetch] [--context <file>]...
/review <GitHub PR or GitLab MR URL> [--base <ref>] [panel options] [--fetch] [--context <file>]...
```

## Custom review lenses

Define custom lenses once under `review.lenses` in `~/.config/kimchi/config.json` or, for a trusted project, `.kimchi/config.json`:

```json
{
  "review": {
    "lenses": {
      "db-migrations": { "name": "DB Migrations", "focus": "Review migration idempotency and rollback safety." },
      "api-compat": { "name": "API Compatibility", "focus": "Review all existing callers for contract breakage." }
    }
  }
}
```

The object key is both the lens ID and its `--lens` value. Keys match `^[a-z][a-z0-9-]{0,31}$` (1–32 characters) and cannot reuse a built-in ID or an internal writer ID (`orchestrator`, `final`, or `follow-up-<n>`). Config and persisted-definition validation reject these collisions before any reviewer worktree is created. `focus` is required and trimmed to 1–1000 characters. `name` is optional, defaults to the key, and is trimmed to 1–40 characters; it must have positive visible width after terminal-control sanitization and cannot contain `/`, `:` (reserved for environment-gap references), or Unicode format (general category Cf) characters. Entries reject unknown fields. Invalid entries retain a clear config error without breaking unrelated settings; selecting one fails with `invalid_arguments`. Duplicate display names are disambiguated for display, while writer names and structured progress events use the config keys.

Global config is always eligible. Project config is read only through the existing project-trust gate, and a project entry wins over the same global key. Each selected definition records its tier in run state, and reviewer/report headers identify it as `global config` or `project config`. In `--manifest` mode only global config is read: even a trusted reviewed project cannot provide reviewer instructions.

Custom lenses run only when explicitly named with `--lens`. Repeat the option or use comma-separated IDs, including mixed selections such as `--lens spec,db-migrations`. Any explicit selection replaces the default panel; with no selection, the default panel is unchanged. `--all` runs only built-in lenses and remains incompatible with explicit `--lens`. At most 8 custom lenses may be selected per run. An unknown ID fails with `invalid_arguments` and lists the built-in and valid configured custom IDs after terminal sanitization. Built-ins run in registry order, then selected custom lenses follow their first occurrence on `--lens`. Concurrency and memory budgeting count all selected lenses.

A custom focus occupies the built-in focus slot in a labelled, delimited block. The fixed generated-files rule, tool rules, and finding contract follow it and cannot be overridden by focus text. Resume and wrap-up use validated definitions persisted in `panel.json`, never rereading config. Human-facing findings/reporting, summaries, and TUI progress use custom names where available; structured print progress retains IDs. All custom lenses share the `custom` child-usage bucket, without names or focus text in metric labels.

Repeatable `--context <file>` and `--context=<file>` options supplement provider intent with up to 20 explicitly selected regular files. Input order and duplicate basenames are preserved. Files are read relative to the session cwd (deliberate symlinks are followed), with 64 KiB per-file and 256 KiB combined UTF-8-safe limits and explicit truncation markers. Every requested basename remains a heading under `UNTRUSTED user-supplied context`; absolute source paths and NUL/malformed UTF-8 are never copied into `intent.md`. All selected inputs are read before target resolution can reset the CLI-owned context directory, so selecting its canonical `intent.md` preserves those original bytes. Read failures stop before trust prompts, run creation, or agents. Bare target selections retain the ordered files. `--context` is rejected with `--manifest` because the host owns `intent.md`, and with `wrap-up` because resumed host context is unchanged.

A bare branch uses a local or remote-tracking branch directly. An unknown bare
name is fetched once with a narrow head-to-tracking refspec. Different local
and remote tips show ahead/behind counts in the TUI; ACP and print sessions must
disambiguate them with `--prefer local` or `--prefer remote`. Local branch heads
are not fetched merely because they have a configured remote.

After a remote-tracking base is selected—whether explicit, inferred from remote
HEAD/main/master, or chosen interactively—the resolver fetches only that branch,
with the run's cancellation signal and a 60-second bound. After a successful
refresh, the tracking ref is resolved again before computing the merge base, so
a stale pre-fetch SHA cannot survive into the pinned comparison. A failed
refresh continues with the existing local ref and emits one warning containing
its commit date so staleness is explicit. Local bases are not fetched, and
working-tree comparisons keep their usual HEAD base.

GitHub PR URLs and GitLab MR URLs, including nested groups and self-hosted
GitLab, may be used inside or outside a checkout. GitHub PR tabs `changes`,
`files`, `commits`, and `checks`, and GitLab MR tabs `diffs`, `commits`, and
`pipelines`, are accepted with an optional trailing slash; resolution uses the
canonical PR/MR URL. Completions use the same target grammar and keep the
complete command text when an option or branch is selected.

PR/MR metadata comes from `gh` or `glab`. A missing CLI or unusable
authentication falls back to the unauthenticated public provider API with a
30-second deadline across all requests. Self-hosted providers, including
private-network hosts, are supported directly. Metadata redirects are followed
manually, with at most three hops only when scheme, host, and port match; other
redirects are rejected. Other CLI failures
remain explicit. Query strings and fragments are removed before a URL is used
or persisted; URLs containing userinfo are rejected. Provider titles and branch
names are stripped of control sequences. Each head is fetched into a unique private ref pinned to
its fetched SHA; a move from the metadata-reported SHA produces a warning. The
provider target branch is refreshed whenever it supplies the implicit base. Metadata also carries the real PR/MR description into the bounded, untrusted `pr.md` context. A named branch target reuses pull-request-status discovery and the repository identity that lookup already selects for the branch (its configured upstream first) to find one open PR/MR; an ambiguous lookup supplies no PR/MR context. Its head must exactly equal the pinned branch tip before its context is used. This best-effort match does not alter provider provenance, trust, or `scope.pullRequest`. Other local, range, commit, working-tree, and unmatched-branch reviews do not synthesize `pr.md` from commit messages.

Local runs own and regenerate or remove `pr.md`, `comments.json`, and `intent.md` in their context directory on every run. Manifest runs leave those host-owned inputs unchanged; no ownership manifest is used. Explicit PR/MR targets and exact-head branch-discovered PR/MRs use the same host-scoped provider client for best-effort prior review threads, discussion replies, and top-level review bodies. Locally fetched history is bounded `review-comments/v1` read-only evidence with both reply-scope booleans false; failures omit it without failing the review.

When the current checkout has no matching remote, resolution uses a cached bare
clone under `~/.kimchi/review-repos/<host>/<path>.git`. `proper-lockfile`
serializes cache access with stale takeover and bounded waits; compromise
cancels the review. Clones are staged and renamed atomically, invalid caches
are recoverable, and abandoned staging directories are collected under the
lock. Each cached resolution owns a temporary checkout and cleans it with its
private head ref. Cancellation signals cover metadata, clone/fetch, cache-lock
wait, target resolution, and every interactive choice.

## Change trust and ordinary execution

Change trust selects whether repository code may run. It is not a permission
bypass: every executing lens, orchestrator, follow-up, and focused command uses
the standard worker gate, allow/deny rules, hard blocks, classifier, danger
setting, and parent prompt queue. Mode inheritance and review-scoped overrides
are described below.

- A working tree or local branch in a trusted project executes without an
  additional change prompt.
- An untrusted project asks once per review, before worktree/reviewer setup. Its
  choices are **Run code for this change**, **Run code and install dependencies**,
  **Review without running code**, and **Cancel**. There is no remembered
  “always” exception.
- Choosing **Review without running code** produces a static/read-only review.
  **Cancel** and Escape stop the command without starting a review. Lacking a
  usable prompt surface or a prompt failure falls back to a static review.
- An explicitly requested mode always wins. Explicit Plan produces a static
  read-only review, and `--trust-change` then gets a one-line ignored-option
  notice. A mode that exists only because organization policy downgraded another
  request is not explicit.
- With no explicit mode and an executing trust decision, reviewer workers get a
  review-scoped `auto` mode when allowed, otherwise `default`; implicit selection
  never chooses `yolo`. The invoking session's mode and persisted entries are not
  changed. If only `yolo` can execute, the command fails before any reviewer
  starts and asks for `--yolo` explicitly or a static review. If no executing
  mode is allowed, the review becomes static with a notice. Manifest runs keep
  their current Plan handling and caller-owned execution boundary.
- The local decision is bound to the resolved base/head identity.

When Plan, policy, or an unsafe plain-headless trust decision selects a static
review, the command announces the reason and how to enable execution once before
reviewers start. `--allow-install` on a static decision similarly gets one
ignored-option notice. An unavailable or failed trust prompt also announces that
the review is static because the prompt could not be shown. Choosing **Review
without running code** adds no duplicate startup notice. Interactive and ACP
sessions use an info notification; print mode writes static notices to stderr so
stdout and JSON output are unchanged. A cancelled ACP selection shows
`Review cancelled.`; a cancelled TUI selection is silent. Neither creates a run
directory, reviewer sessions, or model turns; a real ACP
`session/cancel` still resolves the original prompt with `stopReason: "cancelled"`.
Print sessions do not show a trust prompt or cancellation notice. TUI/ACP result
text and print-mode text summaries also state when no repository code was run,
without changing `summary/final.json`.

Repository identity determines provider-target trust:

- A PR/MR executes without an additional prompt only when provider metadata
  positively confirms that its head belongs to the current repository. A
  matching Git remote alone is not enough: provider PR/MR refs can contain a
  contributor's fork head.
- GitHub uses `isCrossRepository` and repository owner/name when available;
  GitLab compares source and target project IDs. A fork asks to run code. Public
  API data without positive repository identity, missing or conflicting fields,
  and any other doubt use `unknown` provenance and also ask.
- A target materialized from a cached clone of another repository is external
  (`unknown` provenance). Bare branch targets on the current project's remote
  are not PR heads and retain the existing local-branch trust behavior.
- Fork and unknown prompts offer **Run code for this change**, **Review without
  running code**, or **Cancel**. Plain headless remains static unless
  `--trust-change`; Plan remains static.

The prompt identifies the exact sanitized URL and pinned head SHA. An untrusted
project asks, “This project is not trusted. Run repository code in this exact
change?” A fork asks, “This contribution comes from a fork. Run repository code
while reviewing this exact change?” An external or indeterminate target asks,
“This target is outside the current project. Run repository code while
reviewing this exact change?” The provider-supplied PR/MR title is not part of
the consent decision text, so its prose cannot steer the execution choice.

It warns that repository code may run with normal network, user caches,
toolchains, and environment access, and that dependency installation requires
explicit consent. **Run code and install dependencies** grants review-scoped
consent. **Run code for this change** does not. Trusted local or same-repository
execution is implied without a prompt, so it grants installation consent only
when `--allow-install` was supplied; the command deliberately adds no second
prompt for this implied-trust case.

Each review worker's gate tells the ordinary classifier that exactly its
assigned worktree and scratch directory are project-local workspace roots.
Ordinary scoped tests and captured output can therefore be judged in scope even
though scratch lives beside, rather than inside, the checkout. Another worker's
or run's scratch directory, every other temporary directory, and the invoking
session retain their existing out-of-scope behavior.

With consent, the review worker also supplies a scoped approval fact to the
ordinary classifier: dependency installation from that reviewer's assigned
worktree and its ordinary cache/toolchain effects are already user-approved.
The classifier must identify the semantic operation and its scope; there is no
command-name or package-manager matching. Whenever a classifier verdict relies
on consent, including in auto mode, a deterministic backstop also requires one
shell command, optionally preceded by simple `export PATH=... &&` toolchain
prefixes. Simple `eval` and shell `-c` payloads are recursively checked as
command text to a bounded depth. Interpreter basenames include anchored numeric
versions and `/usr/bin/env` invocation forms; an unclassified interpreter or
recognized inline-evaluation option fails closed. Package-manager subcommand
options retain package-manager semantics rather than becoming evaluator flags.
The gate
rejects directory changes, unsupported operators or substitutions, other
exports, and explicit paths or output redirects outside the worker's workspace
roots; the exact device sinks `/dev/null`, `/dev/stdout`, `/dev/stderr`, and
`/dev/fd/<n>` remain allowed. The classifier still judges the original complete
command. Consent-backed calls that fail the backstop are classified again
without the approval fact, then retain the ordinary prompt or headless block.
Mode and rule changes observed while asynchronous checks are pending trigger a
fresh decision. Safe verdicts that do not rely on consent keep the ordinary mode
behavior. Deny rules, hard blocks, independent risks, and out-of-scope effects
still apply. Without consent, classification, prompts, and fail-closed headless
behavior are unchanged. Static reviews never carry consent.
Orchestrator, lens, and follow-up prompts state `dependency installation:
allowed` or `dependency installation: not allowed`. An explicitly chosen yolo
mode counts as installation consent for an executing review without
`--allow-install` or the interactive install choice, because it already
bypasses install approval. Auto/default modes still require one of those
choices, and static reviews never carry consent.

Coordinator-owned submission, reconciliation, and orchestration tools are
internal control flow. Worker gates accept result submissions through the
read-only provider registry, but orchestration calls require coordinator-owned
registration provenance in a separate registry rather than a matching provider name.
Deny rules, hard blocks, and Plan behavior still take precedence.

Setup recipe acceptance and every replay attempt resolve each output redirect
against that command's real worktree-relative cwd. Literal relative file targets
must normalize and canonicalize inside the destination worktree. Non-device
absolute targets are rejected at capture and replay because they cannot be
rebased into another worker. Parent traversal, escaping symlinks,
`$HOME`/other expansions, tilde paths, and nested-shell escapes are rejected.
Exact `/dev/null`, `/dev/stdout`, `/dev/stderr`, and `/dev/fd/<n>` sinks are
the only exceptions to the relative-path requirement.

Static orchestrator, lenses, and follow-ups get only `read`, `grep`, `find`, and
coordinator panel/submission tools—no Bash, write/edit, or other command tools.
Executing lenses and follow-ups use focused tests/reproductions and record
exact commands and results; the orchestrator owns whole-project builds,
type-checks, and full test suites. A setup recipe may include a build step
reviewers need, but must not include whole-project type-checks, tests, or lint.
Setup recipes and shared commands follow the exclusions in
[review-orchestrator.md](review-orchestrator.md). One orchestrator
sets up worktrees, reviews findings, and runs relevant tests as ordinary
background Bash. Its asynchronous follow-ups share the lens slot budget and return through
`wait_for_results`; see [review-orchestrator.md](review-orchestrator.md).

Static prompts state that execution is unavailable by design rather than being
an environment gap. Lenses, follow-ups, and the orchestrator therefore report no
gap merely because shell/Git commands, tests, or reproductions are unavailable;
they report failures of available static read, grep, or find work, including
unreadable files. The final summary separately states once that no
code was run and that per-lens execution gaps are not expected. Submitted gaps
are preserved normally, without free-text filtering.

All static and executing roles also receive `review-context/diff.patch` for the
same pinned base/head comparison, with its byte size and line count. This is
normally a full `git diff --function-context` artifact, including
removed/replaced lines and Git's binary-file reports. If only that expanded
form exceeds the Git output cap, a complete default-context patch is used and
the reduced-context limitation is recorded. Prompts direct agents to read
large patches in `offset`/`limit` slices. Fresh local and manifest targets both
write the patch before agents start, and wrap-up attempts to regenerate it from
durable pinned identities without blocking recovery when that is impossible.

Fresh local runs write `state/trust.json` with the execution decision, basis,
project/provenance classification, invocation kind, pinned identity, and
`installAllowed`. It contains no author profile or tokens.

### Plain headless versus manifest runs

A print-mode positional `/review` prompt without `--review` fails during
startup with exit code 1 and a message requiring that flag, before any model or
review work starts. Other unknown slash commands are unchanged.

Plain headless `/review` without a manifest cannot prompt and is static by
default. Text print mode writes the final review summary as plain text. The
process-level `--trust-change` flag
explicitly enables ordinary execution for that one resolved target:

```sh
kimchi -p --review --trust-change '/review working-tree --lens spec'
```

The flag does not assert a sandbox, disable permissions or rules, or override an
explicit Plan. With no explicit permission mode, the review-scoped auto/default
selection and notice described above apply. An operation that needs an
unavailable approval remains blocked.

Execution consent does not implicitly include installation consent, even for a
trusted target. Add `--allow-install` to grant it for that executing review:

```sh
kimchi -p --review --allow-install '/review working-tree --lens spec'
```

On a static decision the install flag has no effect and produces a one-line
notice. No additional prompt is introduced for implied trust. Like
`--trust-change`, this is a process-level option: if an interactive process runs
multiple `/review` commands, the flag applies to each of them. These parsed flags
are not written to session logs or replayed by resuming in a new process;
interactively selected install consent still belongs only to its one review.

A `review-manifest/v1` run is different: its caller supplies the outer execution
boundary and owns change trust. It executes with ordinary subagent tools and no
Kimchi change-trust prompt or project gate. The schema has no execution/trust
fields and is unchanged. Standard headless permissions still apply, and Plan
still selects static review. Manifest runs do not add a review-scoped mode
override. `--allow-install` grants dependency-install consent for an executing
manifest review; on a static decision it has no effect and produces the same
ignored-option notice. Install consent is decided when the review panel starts.
`/review wrap-up` restores the original panel's consent and never grants new
consent: supplying `--allow-install` only on wrap-up produces an explicit
ignored-option notice when the restored consent is false, including for static
panels. No notice is emitted when the restored panel already allows installs or
the flag is absent. Other ordinary permission behavior is unchanged.

## Interactive presentation

On submission, the TUI immediately mounts an animated one-line startup indicator in the review widget's existing loader. It progresses through **Starting review…**, **Resolving target…**, provider **Fetching PR…**/**Fetching MR…**, **Pinning changes…** when capturing a dirty tree, and **Preparing review…**. Target/base and trust prompts temporarily unmount it and stop its timer; a cancelled trust decision leaves it stopped throughout cleanup. The pinned scope panel atomically replaces it, and completion, errors, and cancellation stop and remove it without removing the visible error. ACP and print sessions emit no startup animation frames.

The TUI shows a branch-to-base header with the pinned head's short SHA when
available, and at most 13 progress rows: **Setup**, **Review** with selected
reviewers only, **Verify** with queued and actively running follow-ups plus its
current checking or test activity, and **Report**. Every follow-up has its own
row, with no summary row, and follow-ups never change Review's counts; Review
and Verify can run concurrently. Verify starts with the first follow-up or when
all reviewers are terminal, whichever comes first, so post-review checking is
not a silent waiting gap. Running rows share the existing spinner without
elapsed time labels.

Completed empty reviewer rows say “no issues”; other issue counts are shown only when
nonzero. Checkout paths, selection reasons, and diagnostic text stay out of the
widget. Startup tips are hidden while it is mounted, and it is removed on every
exit path. Report remains active through final artifact writing. The TUI
publishes the completed transcript message before best-effort store and
worktree cleanup; ACP and print lifecycle ordering are unchanged.

Completion publishes one transcript message whose headline includes the finding
count, refs, and available short pinned head SHA. Refs wrap onto a separate
indented line at narrow widths, never dropping the count, and use the normal
text colour in both layouts; only the separate separator dot is dim. The
running scope header likewise renders the target, base, and short SHA in
normal-colour bold text. The headline status prefix is independent of the
findings: fully completed reviews are success green, partial or otherwise
incomplete reviews with submitted reviewers are warning yellow, and zero
submitted reviewers are error red. The findings count and Verdict separately
share their result tone: success green for no issues, warning yellow for
worth-fixing/minor findings or incomplete no-finding results, and error red for
blocking findings, change-related relevant-test failure, or an empty review
with no submitted reviewers. The existing complete/partial/error glyphs remain
unchanged. Findings are grouped
under counted, severity-colored priority headings (`Critical`, `Blocking`,
`Worth fixing`, or `Minor`). A deterministic Verdict is **Blocking issues
found** for any introduced P0/P1, an unknown-origin P0/P1 security finding
with explicit reachable harm, or explicitly attributed failure of the change's
own committed tests. Other unknown-origin P0/P1 findings are capped at P2.
**Issues worth fixing found** covers introduced P2 and those capped unknown-origin
findings; **Only minor issues found** covers P3/P4 only, and **No issues found**
applies otherwise,
with no verification qualifier. Visible pre-existing and deferred findings
never contribute to Verdict. The applicable Verdict gains an **(N pre-existing)**,
**(M deferred)**, or **(N pre-existing, M deferred)** suffix for the published
exclusions. If no counted finding or attributed failure remains, only
pre-existing exclusions produce **No issues introduced by this change (N
pre-existing)**, while any deferred exclusion produces **Only deferred issues
found (…)** with the same suffix rules. The summary body states how many
published and summary-only pre-existing items were excluded.
Every retained P0–P3 finding has a short contrary-evidence check in the internal reconciliation
`verification` record. It names the real supported production caller or entry point,
uses the origin-triage base contract check below, and records an outside-diff search
for every missing-test claim. Falsified findings are rejected; unresolved doubts stay
in internal unresolved questions rather than becoming terse public P4 findings.
Deeper verification goes to P0–P2 and security, while unsupported P3/P4 prose drops
instead of receiving lengthy verification. P3 admits only a demonstrated current
defect, a supported-path failure, or a specifically named critical-path test risk.
Hypothetical future hardening, non-exhaustiveness with every current variant covered,
and subjective style/component preferences do not qualify; they need a concrete
low-impact discrepancy for P4 or drop unless repository instructions request them.
A low-impact P4 with no concrete discrepancy drops, and a demonstrated current
behaviour bug submitted as P4 promotes to P3. The structured verification fields
remain internal and never change the public `review-finding/v1` keys.
Origin triage follows the root cause, not just whether the exact failure occurs
at base. A change that adds another instance of an established pattern is
pre-existing when the root cause is unchanged and other unchanged tree locations
share the exposure. The reviewer must cite an earlier instance and the unchanged
root-cause path using exact labels in `origin_evidence`.
Both citations must normalize to other repository-relative paths, remain unchanged
by the locally computed pinned diff, and resolve through `git ls-tree` to
non-symlink blobs at the pinned head without hydrating partial-clone blobs.
Provider anchor coverage alone cannot establish that the diff is complete; capped
or unavailable sets cannot authorize the pattern shortcut. The diff listing uses
NUL-delimited `git diff --name-only -z --no-renames` output, so rename detection
never needs blob contents and unusual filenames cannot be split on newlines. An
unsafe or incomplete path set, or a diff failure, selects the ordinary base check.
Git history is optional; the mutable working tree cannot substitute for those
pinned objects. Trigger and root-cause citations use maximal bare runs of non-whitespace, non-backtick characters or the text inside paired backticks. The coordinator tries de-duplicated candidates with 0–3 leading opening-bracket, straight-quote, or backtick characters and 0–3 trailing closing-bracket, straight-quote, backtick, period, comma, semicolon, colon, exclamation-mark, or question-mark characters removed, each with at most one final positive :N, :N-M, or :N:C suffix removed; a leading dot is never removed, candidates prefer fewer removed characters and then no suffix removal, and lookup stops at the first non-symlink blob at the pinned head, with root-cause self-citation and changed-path checks using that accepted path. Invalid root-cause evidence does not use the pattern shortcut and instead runs the ordinary base check.
Likewise, `common` and `occasional` triggers on findings admitted at P0–P3,
including a P4 promoted to P3, require `trigger_note` to cite
at least one repository-relative `path` or `path:line`, including extensionless
root files, that exists as a non-symlink blob at the pinned head and shows the
shipped caller, configuration, mode, or distribution channel. Paths accept
non-control Unicode and `#`. Trigger and root-cause citations use maximal bare runs of non-whitespace, non-backtick characters or the text inside paired backticks. The coordinator tries de-duplicated candidates with 0–3 leading opening-bracket, straight-quote, or backtick characters and 0–3 trailing closing-bracket, straight-quote, backtick, period, comma, semicolon, colon, exclamation-mark, or question-mark characters removed, each with at most one final positive :N, :N-M, or :N:C suffix removed; a leading dot is never removed, candidates prefer fewer removed characters and then no suffix removal, and lookup stops at the first non-symlink blob at the pinned head, with root-cause self-citation and changed-path checks using that accepted path. Affirmative, negated, and modal wording does not
affect the decision. Without such a citation the trigger becomes `rare`: ordinary
findings cap at P3, while P0–P2 security findings and `safety_boundary: true`
findings with explicit reachable security or data-integrity harm in
`safety_boundary_harm` floor at P2 and remain in the worth-fixing verdict. The
ordinary cap still applies without that reachable-harm evidence. A deliberate P0–P2
security finding with that evidence keeps its security type and is exempt from the
deliberate-design cap; trigger caps still apply. Every non-empty
`safety_boundary_harm` is appended to the public explanation as a `Safety harm: ...`
line, and the completed explanation still passes normal size validation. Transient lookup failure,
abort, or timeout preserves submitted trigger/origin and records an environment
note; only a definitive missing path rejects the evidence. Each submission attempt gets its own bounded evidence-lookup budget, started when that attempt's lookups begin rather than during unrelated pre-validation I/O. Every budget remains bounded by the remaining final-write deadline and cancellation, and stops between citations after cancellation.
An otherwise identical accepted submission is reused at publication without
repeating Git lookups only when its thread-history and scope-context digests also
match. A change to either input repeats semantic, reply, and scope validation.
Cached recovery with an unavailable pinned head reuses previously accepted
evidence only as a compatibility limit and emits the same environment diagnostic.
Only finding IDs persisted as fully validated restore the established-pattern
explanation. Initially unverifiable patterns keep the weaker `Pre-existing: ` prefix
and republish identical finding bytes even if a later recovery can read the head.
Older caches without that metadata also use
the weaker prefix rather than inferring a validated claim from citation shape.
Submitted strong or weak prefixes are stripped before the coordinator adds this
validation-gated prefix. If a cached pinned-diff lookup fails while the candidate
and pinned inputs still match, a persisted validated added-file pattern remains
validated instead of attempting an impossible ordinary base check.
The only completion-wording exception is partial/unfinished coverage with zero
submitted reviewers and no findings: Verdict is **Review not completed** there,
including in Markdown and the summary body. If findings remain, their severity
still determines Verdict. Notes marked pre-existing or not shown to be related
do not prove a change failure. `full` means every scoped relevant command chosen completed, whether
passed or failed; `partial` means some chosen checks could not complete due to
timeout, missing tool, or environment. Deliberately not running the full
repository suite is not partial by itself. If no relevant-test outcome was
accepted before finalization, the panel uses `unknown`; this does not claim that
tests did or did not run. Coordinator submissions still use only `full`,
`partial`, or `not_run`. The same shared helper writes optional
`reviewed`, `checks`, `relevant_tests_failed`, and `completion` fields to
`summary/final.json`; it does not infer failure from note text, and the
verdict requires both `suite_outcome.relevant_failures` and non-empty
`failing_commands` identifying existing or change-added committed tests that
failed because of the change. Reviewer-authored probe failures never qualify,
produce no blocking verdict, and leave `relevant_tests_failed` false. Valid
failing commands are named in the summary body. `completion` reuses coverage,
with deadline/cutoff time-limit state rather than ordinary cancellation.

The collapsed block aligns optional reader-facing Reviewed text and Checks with
Verdict; older/fallback sessions omit Reviewed. Checks says `Relevant tests
ran` in success green, uses error red for change-related relevant-test failure,
and uses warning yellow for `Some relevant tests didn't run: <reason>`,
`Relevant tests didn't run: <reason>`, or `Relevant-test outcome unknown:
<reason>` without such a failure. `Code not run (static review)` is muted
because static mode is a choice, not a failure. A
warning describes the time limit, failed reviewers, or partial reviewer
coverage; complete coverage adds no reviewer-finished text. These colours use
only the TUI theme; NO_COLOR and Markdown preserve the same text without ANSI
styling. Reasons are capped
at roughly 60 columns using the backtick-safe sentence logic. No failure count
is inferred from free text. **Ctrl+O**
appends the full process account, relevant-test note, and environment gaps.
Expanded findings separate metadata from the description, add standalone bold
Explanation and Fix labels with indented paragraphs, and place dim rules
between findings. Long explanations split only at sentence boundaries outside
backtick spans. Inline code uses accent text without backticks in the TUI and
moves complete short spans to the next line when needed; the Markdown mirror
retains backticks. Semantic category colors and the priority colors are
independently defined; finding paths remain accent. Non-empty `Pre-existing
issues`, `Outside stated scope`, and `Edge cases considered` sections derived
from structured reconciliation (and also written to the summary body) appear
compactly in collapsed and expanded TUI/Markdown results; prose marker lines
are not reparsed as triage facts. They are
omitted when empty. Summary-only pre-existing entries do not contribute to
finding counts, and no pre-existing item contributes to Verdict.

The shared exact coordinator/home path alias replaces `<checkout>`, `<scratch>`,
`<review>`, and `~` in finding description/explanation/suggestion display and in
outward `findings/final.jsonl`, `summary/final.json`, and reply bodies for TUI
and manifest/headless consumers. The longest known prefix wins; raw per-agent
candidates, `panel.json`, semantic state, and checkpoints retain their original
text for debugging. Unresolved gaps render individually (at
most five) and resolved gaps collapse to a count. All labels and wrapped lines
reserve their prefixes and output padding.

ACP keeps the existing notification and string-widget sequence; print JSON and
`summary/final.json` keep their existing schemas and structured fields. The
posted summary body prepends the same deterministic Verdict and validated
Reviewed text, when present, before its existing coverage and process details.

## Run directories, cancellation, and Plan

ACP reports immutable base/head, selected lenses, effective slot count,
per-lens progress, final findings, and complete or partial coverage. Structured
artifacts use `.kimchi/review-context` and `.kimchi/review-output` by default,
outside reviewer worktrees. Startup sweeps reclaim private snapshot refs older
than 24 hours and worktree runs that are either older than 24 hours or owned by a
provably dead same-host process, regardless of age. Live owners and fresh
unverifiable owners are preserved; normal cleanup uses the owning runner's
finalization path.

Fresh local runs are isolated in `.kimchi/review-output/runs/<timestamp>-<uuid>/`,
with the concrete run directory shown in the report. The persistent lock
provides mutual exclusion per output root; within one process, reviews are also
exclusive per checkout. A lock records owner hostname and process start identity
(`/proc/<pid>/stat` on Linux, `ps lstart` elsewhere). It is reclaimed only on
the same host when the PID is dead or that identity differs. Foreign-host locks
and locks whose identity cannot be established are preserved with a diagnostic
and manual-removal guidance. Durable local runs are **not** automatically
deleted. Output roots and `runs/` use directory safety validation; symlinked
components are rejected and subsequent paths use canonical locations. Effective
context/output directories are excluded exactly from working-tree discovery so
generated artifacts cannot appear as changes in a later review.

Deferred private snapshot/worktree maintenance is best-effort: its failure
emits one warning and continues the fully resolved review, while an actual cache
ownership compromise still cancels. Escape and Ctrl+C cancel a TUI review,
including target resolution and prompts. ACP `session/cancel` and session
shutdown use the same pending/active controller. Cancellation stops queued
launches, grants a
one-second submission window and bounded cleanup, finalizes saved candidates as
partial coverage, removes owned worktrees and the snapshot ref, and then
returns. Generic command lifecycle ownership cleans up descendants. ACP releases
the prompt with `stopReason: "cancelled"`; TUI displays the partial result.

Plan/read-only sessions retain finding, summary, reply, and reconciliation
submission through the ordinary session-scoped read-only provider registry.
These tools write only coordinator-owned output or return structured results;
they do not modify worktree source or run scripts. Ordinary Bash/write/edit are
not available to a static reviewer, and the worker gate continues to reject
unapproved writes and commands even if called directly.

## `review-manifest/v1`

The headless caller writes `review-context/manifest.json`; Kimchi only reads it.
Every manifest contains exactly these fields, with no grace, lens, concurrency,
or trust extras:

- `schema_version`: exactly `review-manifest/v1`.
- `base_sha`, `head_sha`: full lowercase 40- or 64-hex commit IDs.
- `checkout_path`, `context_dir`, `output_dir`: non-empty absolute paths.
- `deadline`: an absolute UTC RFC 3339 timestamp ending in `Z`, with a real
  calendar date and time. Numeric offsets and local-time forms are invalid.

Missing/additional fields, wrong types/schema, invalid deadlines, and
subdirectory checkout paths are rejected. Kimchi canonicalizes the checkout,
resolves both commit IDs, and verifies `base_sha` is its merge base of
`head_sha`. Before reading provider anchors or writing `diff.patch`, Kimchi
also validates `context_dir` with the shared directory-safety rules, rejects a
symlink leaf or non-directory, and uses the checked canonical path. The anchor
map must identify the same comparison to be used as provider evidence;
otherwise the normalized target uses local anchors and records the standard
limitation.

## Print JSON invocation

The explicit manifest entry uses the existing flags and positional input:

```sh
kimchi -p --mode json --review --review-writer final \
  --review-context-dir <absolute-context-dir> \
  --review-output-dir <absolute-output-dir> \
  '/review --manifest <absolute-manifest-path>'
```

Lens, orchestrator, and follow-up sessions are saved like other subagent
sessions in the parent session's directory and link back to that parent. They
are not saved when the parent uses `--no-session`.

`--lens` (repeated or comma-separated), `--all`, and `--concurrency` compose with
`--manifest`; local target options and `--context` do not. Manifest runs load custom definitions only from global config, never project config even when trusted, and wrap-up restores the persisted definitions without rereading config. Manifest directories must exactly
match the context/output flag directories and the writer must be `final`. Fresh
runs persist a caller-owned manifest trust decision. The staged submit tools
must already appear in the initial system message. The coordinator launches no
top-level model turn: the stream begins with the session header and initial
system message, then emits only applicable extension events and final
`agent_settled`. Worktree creation and manifest validation are not reported as
`tool_execution_*` events. Child assistant messages stay in child sessions. The
protocol input is persisted synchronously through SessionManager's user-message
boundary so the root session remains recoverable after a hard kill; this is not
a model turn or JSON event.

A resumed invocation is:

```sh
kimchi -p --mode json --session <id> --review --review-writer final \
  --review-context-dir <absolute-context-dir> \
  --review-output-dir <absolute-output-dir> \
  '/review wrap-up'
```

Wrap-up is accepted only after a `resume` session start. The new manifest must
match the saved panel's base/head, canonical checkout, context, and output
identity. Its new deadline supersedes the saved deadline. The persisted
orchestrator resumes with durable candidates; unfinished lenses and background
commands are not implicitly restarted. A missing summary is recovered, and
repeated finalization preserves final IDs and counts. Fresh startup validates
the manifest before atomically creating an empty `findings/final.jsonl`;
existing interrupted checkpoints are not truncated during wrap-up.

## `review_progress`

Print JSON emits the same visible progress model used by the TUI widget. Fresh
manifest runs, resumed `/review wrap-up` runs, and plain headless `/review` JSON
runs emit additive events shaped as:

```json
{
  "type": "review_progress",
  "phase": "verify",
  "lenses": [
    { "id": "spec", "status": "submitted", "candidates": 3 },
    { "id": "standards", "status": "running", "candidates": 1 }
  ],
  "verify": { "queued": 1, "running": 1, "done": 2 },
  "activity": "running commands",
  "elapsedMs": 123456
}
```

`phase` is `setup`, `review`, `verify`, `report`, or `done`. Report corresponds
to final artifact writing; a successful review ends with `done`. Lens status is
`queued`, `running`, `submitted`, `failed`, or `cancelled`; `candidates` is that
lens's submitted candidate count, not the final finding count. Lenses retain
selection order, and wrap-up uses the persisted lens order. Wrap-up's first
snapshot comes from restored durable panel and orchestration state: a reusable
final reconciliation starts at Report, unfinished work starts at its derived
Review or Verify state, and only a session without prior orchestration progress
starts at Setup. Restoration does not reset candidate or terminal follow-up
counts. `verify.queued` and `verify.running` count follow-ups in those states;
`verify.done` counts every terminal follow-up, including failed and cancelled work.

The optional `activity` is one of the widget's fixed coarse labels: `reading
files`, `running commands`, `starting follow-up`, `follow-up running`, `waiting
for reviewers`, `submitting findings`, `checking findings`, or `reviewing
findings`. It never copies tool arguments, command lines, paths, file contents,
or environment values. `elapsedMs` is non-negative elapsed time since the
review command's JSON stream started.

There is no heartbeat. The first changed snapshot is emitted immediately;
subsequent changes use a 100 ms trailing coalescing window and keep only the
latest snapshot. Phase, lens status/count, verify counts, and activity changes
trigger emission; elapsed time alone does not. The latest state is flushed
before `agent_settled`, so finalization cannot be lost to the window. Phases
remain in lifecycle order, but coalescing can skip short-lived intermediate
phases.

The event and fields above are stable. Consumers must continue to ignore
unknown event types and should tolerate additive fields. They should not rely
on receiving every intermediate state. Text print output and the existing ACP
notification/widget sequence do not change; there is no ACP `review_progress`
notification.

## `child_usage`

The panel's differential usage buffer synchronously enqueues JSON events shaped
as:

```json
{
  "type": "child_usage",
  "writer": "security",
  "provider": "actual-provider",
  "model": "actual-model-id",
  "usage": { "input": 100, "output": 25, "cacheRead": 4, "cacheWrite": 0 },
  "parentToolCallId": "optional-parent-tool-call-id"
}
```

Events are delta usage aggregated per child writer and actual provider/model.
The final orchestrator uses writer `orchestrator`; every custom lens uses the single writer bucket `custom`. Normal flushes occur at reserve,
finalization, and cleanup; signal-driven cancellation also triggers reserve/final
flushes. Subscriptions and flushed ledgers prevent double counting. A callback
at the deadline that cannot be synchronously enqueued is dropped and reported
rather than awaited.

## Signals and execution environment

The headless caller sends TERM at the manifest deadline and KILL 60 seconds
later. An active print review handles TERM, INT, and (on non-Windows) HUP
instead of upstream's immediate signal disposal; other print sessions retain
upstream behavior. The first signal aborts the coordinator, continues forwarding
submit/usage events, finalizes durable candidates, runs bounded worktree cleanup,
emits `agent_settled`, and returns through the normal print host. Exit code 143
indicates TERM, 130 indicates INT, and 129 indicates HUP. Review-session
`agent_settled` records keep `aborted: false`. A repeated signal during
finalization may exit immediately with that signal's conventional code; any
leftovers remain available to dead-owner recovery. The manifest last-resort
watchdog fires at deadline + 60 s − 3 s after flushing extension output.
Aborted outer finalization is capped by the earlier of the manifest deadline and
one post-abort settlement second. Checkout writers are stopped at signal receipt
and drained under their separate named post-cancellation cleanup bound; an
unsettled writer or failed removal retains its manifest for later recovery.

Lens, follow-up, and orchestrator commands are ordinary subagent Bash
processes with generic descendant lifecycle cleanup. Background commands left
by the orchestrator are stopped at final submission or session shutdown. There
is no review-owned offline/proxy/package-manager
rewriting, network wrapper, or serialized command queue. Commands inherit the
invoking environment, user caches, toolchains, and network. When the supplied
headless environment contains values such as `GOTOOLCHAIN=local`,
`CARGO_NET_OFFLINE=true`, or `GOPROXY`, resulting capability gaps may be merged
into structured `environment_gaps`; those values are observations, not Kimchi
environment modifications, and proxy values or credentials are never copied
into evidence.
