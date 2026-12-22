# Work attribution

Kimchi keeps a local record of the model requests, file edits, plans and commits that belong to the same work. A `workId` connects them, even when planning and implementation happen in different sessions or worktrees of the same repository.

Records, derived summaries, cost caches and delivery state live in one SQLite database, `~/.config/kimchi/harness/pr-cost-reporting/ledger.db`. Kimchi finds GitHub pull requests and GitLab merge requests for recorded commits. It does not look up request prices at present: `/work` shows totals that earlier versions saved, split into confirmed and inferred spend or an open PR's spend so far, and otherwise `Cost: not priced locally; see the console`. The database itself is not uploaded; [PR cost reporting](pr-cost-reporting.md) sends normalized facts when enabled.

## Where the files live

**The ledger is stored per user, outside the project.** All projects use the same `~/.config/kimchi/harness/` directory. SQLite stores capture records and bookkeeping instead of creating a file for every session, work row or cache update. Retained plans and native edit contents still use files. `~` means the home directory of the user running Kimchi.

```text
# Project: editable plan
~/src/example/.kimchi/plans/add-search.md

# User: capture, summaries, bookkeeping and event outbox
~/.config/kimchi/harness/pr-cost-reporting/ledger.db

# User: retained plan versions
~/.config/kimchi/harness/work/<workId>/plans/add-search-<content-hash>.md

# User: retained native edit contents
~/.config/kimchi/harness/work-attribution/objects/<repository-hash>/
```

Existing JSON/JSONL history remains readable and is imported without deletion. Its original byte hashes and journal cursors make repeated imports idempotent. New capture does not rewrite those files.

Deleting a worktree removes its editable plan but leaves the user-level summary and retained native plan copies. To continue elsewhere, name the **absolute retained path** shown when Kimchi saved the plan. Ordinary Markdown files, such as ADRs written through a skill, are not copied into this plan folder.

## The usual flow

```mermaid
flowchart LR
    A["Session A: plan"] -->|save native plan or write Markdown| P["Saved planning evidence"]
    P -->|name its path or paste the saved native plan| B["Fresh session B: implement"]
    A -->|requests| W["Local work summary"]
    B -->|requests and commits| W
```

1. **Start working.** Kimchi creates a work ID and records model requests under it.
2. **Save a plan or write an ADR.** Native plans get retained copies. A Markdown file written through Kimchi's native write/edit tools keeps its work identity in the local edit journal.
3. **Continue in a fresh session.** Name the saved file, for example `Implement docs/adr/search.md`, or paste a native plan with its work-ID header. Pasted text must match a retained version. Model matching, on by default where Kimchi's matching models are available, can also recognize a paraphrased task in separate model calls. Without matching evidence, the new session keeps its own work ID, even on the same branch.
4. **Implement and commit.** Kimchi adds requests, edits and linked commits to the work's summary. A native plan still works after its original worktree is deleted: use its retained path or paste its saved text.

## Browse works with `/work`

In the terminal, `/work` opens a list of works. The current work comes first, marked `●`, followed by up to 29 works with activity in the last 35 days, newest first. Each row names the work by its saved plan's title, or else by repository and branch, with a short work ID; an issue chosen with `/work issue` comes first, for example `ABC-123 · kimchi · feat/issue`. It also shows the work's own priced spend and PR state, for example `$0.0623 · PR #731 open` or `$0.0123 known so far · 2 PRs`. Own spend covers the work's requests and requests a correction linked into it, not other works on the same PR.

Amounts in the list are rounded; the details keep exact values. `known so far` means some requests still have no price, including requests made since the last cost check. A work whose requests have no price yet shows `cost unknown`, never `$0`. The header adds up the cost reports of the listed works. Connected works share one report, so its requests count once, including those of connected works that are not listed.

The selected row shows what `/work` prints, plus its repository, branch, last activity and request count. Only the current work has live PR lookup lines; other works show their saved PR links. Enter prints the selected work's details into the conversation, and Esc closes the list. The list reads only each work's small `work.json` and `cost-totals.json`, so it opens quickly for long works and never waits for the network. Other works without a readable `work.json` are left out until an update rebuilds their summary.

ACP, RPC and print mode keep printing the current work's details as text. So do `/work new`, `/work <plan path>`, `/work issue`, `/work matching on|off` and `/work link|unlink`.

## Choose the work's issue with `/work issue`

```text
/work issue ABC-123   # select it for the current work
/work issue            # show it, or a key the branch name suggests
/work issue clear      # remove it
```

`/work issue <KEY>` selects an issue for the current work, including work outside a Git repository. A key is a project key, a dash and an issue number, such as `ABC-123`. Lowercase letters are saved, and shown, in uppercase; anything else is refused. Selecting and clearing say what changed, and every form prints the work's details as `/work` does, with the selected issue under the work ID.

The selection applies from the next prompt. Each request records the issue its work had when the request's prompt began, as `"issue": {"key": "ABC-123", "revision": 1}` in its request record; requests already sent keep what they recorded. A run started without a typed prompt, such as one `/ferment` starts, reads the selection again too. When matching moves a prompt to another work, its requests record that work's issue. A selection made in another session of the same work applies there from that session's next prompt.

`/work issue` also checks the current branch. A branch name with exactly one key-shaped token other than the selected issue, such as `feature/ABC-123-add-issue` or `feature/abc-123-add-issue`, is suggested in uppercase with the command that selects it; a name with several keys lists them. A detached HEAD or a folder outside Git suggests nothing. Kimchi never selects an issue from a branch name or from prompt text. `/work` and the work list show the selected issue under the work ID.

Each selection or clear saves the next revision in `work/<workId>/issue.json`, which holds the current one. It is separate from `scope.json`, which never changes, and from the session journals. Writers lock the file while they read and replace it, as the work summary's writers do, so sessions that select at the same time get consecutive revisions and the later one wins. If the file cannot be read, `/work` says the selection is unknown until the next `/work issue <KEY>` or `/work issue clear`. Kimchi does not check the key with its issue tracker. PR cost reports send the selection with each PR the work's requests went to, as a `work` key, so its cost counts for the issue.

## How Kimchi matches things

### 1. Choose the work ID before the request

CLI and Studio choose the work before sending the request. A message queued while the agent is responding takes ownership only when delivered. Until then, requests and edits keep the running input's work. A local child keeps the work and input captured when it was spawned, even if it waits in a queue.

For a main-session input, a verified account or repository change starts separate work before these matching rules run. Missing identity prevents automatic adoption of another work.

```mermaid
flowchart LR
    P["Delivered user message"] --> E{"Explicit work choice,<br/>child or extension input?"}
    E -->|Yes| K["Keep current ID"]
    E -->|No| F{"Reference to recorded work<br/>or native plan?"}
    F -->|Yes| V{"Same account and repository;<br/>one valid owner: current work,<br/>or a fresh session without output?"}
    V -->|Yes| A["Use saved work ID"]
    V -->|No| U["Keep current ID;<br/>input unresolved"]
    F -->|No| J{"Model matching enabled,<br/>same account and saved task text?"}
    J -->|No| K
    J -->|Yes| D{"Compare message with current task<br/>and eligible saved tasks in this repository"}
    D -->|Message names a task on its own;<br/>exactly one saved task matches| A
    D -->|Clearly different from current task| N["Start new work ID"]
    D -->|Same task or uncertain| K
    K --> R["Record next request"]
    A --> R
    N --> R
    U --> R
```

- **Named native plan:** reads the work ID saved at the top of the file and requires the file to match a locally retained version. Its retained copy works after deleting the original worktree. A plan edited by hand stays unresolved until Kimchi saves it again; `/work <plan path>` still selects it.
- **Pasted native plan:** requires the work-ID header and complete text of a locally retained version. Plain text and Markdown code blocks both work. A changed plan, unknown ID, or conflicting plan stays unresolved. File paths inside the verified plan are its instructions, not additional work selections.
- **Named Markdown file:** requires one recorded work owner and the same current Git blob and file mode as the saved edit. A committed ADR can therefore continue work from another worktree. Mentioning an unowned file, such as `Fix README.md`, is ordinary input. A saved plan mixed with another unresolved path still prevents automatic selection.
- **Separate model check:** a small matching model can compare the message with saved task text from the same authenticated account and repository; the selected model does this only after `/work matching on`. It can continue one earlier task or separate an unrelated question. The branch, worktree and recent activity alone do not establish a link.
- **Keep an explicit choice:** `/work new`, local children and extension-injected input do not automatically switch work. An accepted plan or artifact continuation also keeps the session's later inputs in that work, like `/work <plan>`, including after restart. An input that names a plan or artifact again is checked as usual; one that points to other work stays unresolved and ends this. Restored sessions and existing work output prevent adopting another saved task. Naming a verified plan or artifact from the current work still confirms that input, including after restart. The model check can still start new work for a clearly unrelated message. A skill's template paths do not count as user references.

The summary records whether continuation came from a named plan, pasted plan, named artifact, or a model decision. Pasted-plan evidence points to the retained file. Semantic evidence names the model and decision and saves a hash of the input, without copying its text. Older branch-inference records remain readable; Kimchi does not rewrite their history.

Naming one eligible file can select its work even when asking to compare it. Reading a file through a tool does not select its work. Pasting an ordinary document supplies no exact link; model matching may still infer one from the user's message. Earlier requests keep their original work IDs. A verified continuation can also confirm the input that produced the selected plan or artifact, as described below.

Other cases use these rules:

| Case | Work ID used |
| --- | --- |
| New session with no matching saved work | Creates a new ID. |
| Reopen a session | Restores its current ID. |
| Create a local child or branch the conversation | Inherits the parent's ID when the child is created, or the ID at the branch point. |
| Choose explicitly | `/work <plan path>` selects that plan's work unless it belongs to another account or repository; `/work new` creates separate work in the same chat. `/work` shows the current ID, PR links and lookup errors. |

Kimchi does not search other worktrees by filename. One work can span several sessions; one session can contribute to several works.

#### A separate model call

Model matching is on by default when the model catalog has one of Kimchi's matching models. `/work matching off` turns it off and cancels a pending comparison without waiting for the main model to finish. `/work matching on` also lets the model selected when you submit a message decide when neither matching model is available; that model's provider may bill these calls. Backend-routed `auto` is never used for matching. The setting is `workSemanticMatching` in `~/.config/kimchi/harness/settings.json`, and a saved value always wins over the default. Local tracking and explicit saved-plan continuation work while matching is off. This setting does not enable report uploads.

Matching runs beside the turn and never delays sending your message. Requests the turn sends meanwhile get their request IDs and billing tags as usual, but their local rows wait in memory and are written once the decision arrives, with its work and attribution. Tools requested before the decision wait for it, at most five seconds, so their edits belong to the decided work. The calls use their own small models, in order: `kimchi-dev/glm-5.3-flash`, then `kimchi-dev/deepseek-v4.1-flash`. When one cannot answer (no credentials, a provider error, an unusable reply or a check unfinished after two seconds), the next one decides; the last one may use the rest of the five seconds. Permission checks keep their separate list. When the catalog has neither matching model and you turned matching on, the model selected when you submit the message decides. These calls use the model's normal authentication and provider connection. They have no tools and do not enter the chat history. No local model, extra model setting or `judge` role is required. With no saved task to compare, the first message needs no matching call.

While matching is enabled, the first user message is kept in `work/<workId>/intent.json` after its account is verified. Later checks use that text and the latest retained native plan. Candidates must belong to the same Git repository, API endpoint, organization and authenticated user. Rotating a key for the same account keeps that identity. Missing user identity or legacy text without an account prevents automatic semantic continuation; old text is not assigned to whoever is logged in now. Enabled redaction applies before sending. Raw text and credentials are not copied into the work summary.

The model checks the current task first. To find earlier work, it first reads the message alone, then compares each of the repository's and account's eight most recently active saved tasks in its own request, all at once. Exactly one must match and every competitor must be clearly different. Each check is a separate paid request with its own ID, saved before dispatch. Matching requests stay with the work active before the decision; adopting another work never moves those earlier requests.

```mermaid
flowchart TD
    I["Submit message; send the main request now"] --> H{"Saved task text?"}
    H -->|No| R["Keep work ID"]
    H -->|Yes| C["Separate model calls beside the turn:<br/>current task, then recent earlier tasks at once"]
    C -->|Same or uncertain| R
    C -->|Timeout, provider error or limit| S["Keep work ID, as with matching off"]
    C -->|Clearly unrelated to current work| N["New work ID"]
    C -->|Exactly one earlier task matches| A["Saved work ID"]
    R & S & N & A --> W["Write the turn's held request rows with that work"]
```

Model checks share a five-second limit, including provider authentication and redaction; held rows and tools wait no longer than that. Account verification has a separate one-second limit; after a minute the verified identity keeps answering while it is checked again in the background. A folder's Git repository is looked up again after 30 seconds. Cancellation, opt-out, account or model changes, a session change or a newer delivered message prevents a late result from changing work. Unresolved references to recorded work are never overridden by a model guess. Explicit choices and local children keep the rules above.

A task older than the eight most recently active ones is not compared, so the input starts separate work as it would without matching; at most 512 saved task texts are read per input. Each request carries one saved task and the message. A comparison stops rather than omit evidence for a task with more than 32 retained plan versions, a latest retained plan over 16,000 bytes, or a single check over 12,000 serialized characters; `/work` says so instead of warning on every prompt. A limit, a timeout or a provider error keeps the input in its current work with session attribution, exactly as with matching off. Earlier works without saved task text are not backfilled.

These are model judgments and can be wrong. Each request keeps its input's segment ID, matching method and reason. An uncertain answer preserves the current work ID and marks that input as unknown. Later inputs cannot silently reclassify earlier requests. Cost calculations preserve this uncertainty. `/work new` or `/work <plan path>` gives an explicit choice.

Segments distinguish an explicit plan or work choice, a model inference, ordinary grouping within a session, and an unknown result. Retries, delayed side calls and local children retain their originating segment. Restarting a child restores its saved decision; a historical fork keeps the decision at its fork point. Matching calls have their own `session` segment with `reason: "work-matching"` and `purpose: "work-matching"`; they remain overhead of the work active before the decision. With model matching disabled, ordinary session grouping remains available; its source is recorded as `session`, not as a model decision.

Automatic continuation also requires the same verified account and Git repository. New work saves the API endpoint, organization, user and Git common-directory identity in `scope.json`; requests retain that scope. Another worktree of the same repository can continue it. Switching account or repository starts separate work. Missing account verification, a non-Git directory or an older work without scope prevents automatic adoption; matching then stays unresolved without a warning. `/work <plan path>` refuses a plan whose work was saved for another verified account or repository and keeps the current work. A plan without saved scope remains an explicit local choice; older records are never assigned today's account just because they were reopened.

New work saves its scope before its first request, including a turn that a command such as `/ferment` or an extension message starts without a typed message. If account verification is unavailable then, the work keeps waiting for its scope and saves it at the next verified message or turn under the same API key and endpoint; a changed key starts new work instead. Requests made before that stay unscoped. If an existing work's scope file is missing or damaged, the next message starts newly scoped work. An explicit `/work` choice remains selected, with missing scope still unknown. Earlier request records stay unchanged; Kimchi does not fill their missing account data with the current login.

#### Correct earlier requests

Continuing a verified plan or native artifact also checks its producing request. Kimchi confirms the requests from that input under the continued work, whether they were ordinary session work, inferred or unresolved. For example, `Plan docs/new-feature.md` starts as session work; continuing its saved plan later confirms the planning requests automatically. Other inputs in that conversation stay unchanged.

This needs one recorded producer, the accepted retained plan version or native edit, and matching account/repository scope. Requests the work made before its delayed first scope stay unscoped and do not prevent this; a request saved under another account or repository does. Missing or conflicting producer records stay unresolved. An existing correction or revocation takes precedence. The resulting `workLinks` entry names the plan/artifact evidence, producing `requestId` and `segmentId`; no source rows are rewritten. Model guesses do not create these confirmations.

Kimchi saves each accepted continuation, including a reference to the current work. Plan receipts retain a hash of the accepted bytes; receipts also retain the original account, repository and accepting input, plus the producing request when it is known. Editing a plan later does not change that receipt.

After restart and during ordinary background reconciliation, Kimchi retries accepted continuations whose producer could not yet be confirmed. It uses the original scoped records and makes no model or authentication calls for this repair. A restored source record can complete the evidence. A later identical plan cannot replace a known producer; without a pinned producer, the source record must predate acceptance. Missing evidence stays unresolved and is retried. Old plan receipts without an acceptance hash remain unresolved, even when they name a retained snapshot; older native-artifact receipts can use their exact saved transition ID. This never changes original request IDs or exact prices, and it cannot replace a correction or revocation.

Repair shares the existing reconciliation worker and lease. PR discovery and billing run first. Each repair pass reads history once and checks its three-second budget. It skips receipts that are confirmed or can never be, because their producing input already has a confirmation or correction or was an explicit choice, and examines at most 25 others, rotating past slow or failed candidates. Failed or interrupted passes do not mark history complete. When a pass has examined every remaining receipt and confirmed none, later passes skip the read until a journal changes. A retained plan file restored by hand is therefore checked after the next journal write. Once no receipt can still be confirmed, later passes read only the journals changed since, looking for new receipts.

A crash can leave the last journal line unfinished. Readers skip that line while it has no final newline. The next append starts a new line and leaves the unfinished bytes in place, because another process may be appending to the same journal. Readers skip a record that was cut off mid-value once later records follow it, including journals written by v1.7.1, so another session can still continue a plan. Other malformed lines and invalid complete records still block confirmation and historical repair until the journal is repaired; the warning names the journal and its first damaged line. A complete record of a type this version does not know, for example one written by a newer Kimchi sharing this history, is not damage. It blocks confirmation only for the work and requests it names, with a warning that names its journal; other works are still confirmed.

If planning and implementation already ended up in separate works, open the implementing work and run:

```text
/work link <planning-work-id> <planning-segment-id>
```

The planning work's request rows list `segment.id`. The command selects requests already recorded for that input, including its retries and side calls. Other inputs in the same conversation stay separate. Both works and the selected requests must have matching saved account and repository scope. Older records without that evidence cannot be repaired this way.

If an uncertain input already belongs to the right work, use that current work ID as the source. This records your confirmation without changing its original request or work IDs. `/work unlink <link-id>` also revokes this confirmation.

The command saves a `work_link` revision in the implementing work. It names the selected requests and their intended work; original request and work IDs stay unchanged. The target work's summary keeps these revisions in its `workLinks` rows for cost calculations. Model decisions do not retroactively rewrite earlier requests.

To withdraw it, run `/work unlink <link-id>` in the implementing work. A revoked or conflicting correction leaves the affected assignment unknown until corrected again. Linking those requests from another work replaces the earlier link with a newer revision, including a revoked automatic confirmation. Only the work with the newest revision can then revoke it.

### 2. Connect each file edit to its model request

```mermaid
flowchart LR
    R["Model request with requestId"] --> A["Assistant returns tool calls"]
    A --> T["Native write or edit"]
    T --> F["fileTransitions: requestId,<br/>toolCallId, repository and path"]
    F --> W["Same work summary"]
```

One request can produce edits in several repositories. Each edit keeps the ID of the request that produced its tool call, even if another request runs before the file write finishes. The request's `cwd` remains the session's working directory; each edit records the repository and worktree it actually changed.

`fileTransitions` contains these edits in the summary. Old records can have no `requestId`; Kimchi does not invent one. These links support later cost allocation, but edit counts do not determine a price split.

Bash and attributed write-capable MCP calls also compare the starting repository before and after execution. Changed paths appear in `fileObservations`, including writes before a failure or cancellation. Background Bash records its observation when the process finishes. Existing dirty files are compared against their actual starting contents, so a read-only command does not claim earlier human edits.

These observations are candidates: a human or another agent can edit during the same window. They cannot prove exclusive PR ownership or automatically connect a named ADR. MCP calls are observed only when they can change files: a call of a tool that is not qualified read-only, directly or through the gateway, or a gateway action such as an install. Gateway search, describe, instructions, server listing, connect and status calls are skipped. Opaque remote changes and changes outside the starting repository have no local observation. Snapshots read at most 128 dirty paths within a one-second scan budget; other paths are compared through the HEAD commit, so commits, checkouts and resets made by the tool are observed too. An incomplete scan records `complete: false`, with no inferred file ownership. Kimchi does not hash dirty symlinks, oversized files, files with Git filters or nested repositories. It compares a symlink's target, and otherwise the inode, size and modification time, so only a change makes the scan incomplete. None of these cases prints an attribution warning over the terminal.

### 3. Link commits to the work that produced them

There are two routes. A commit made through Bash is linked when the command finishes. Background checks find supported external commits in all repositories already known through local edit journals. They run at startup and every 30 seconds while a top-level Kimchi process remains open; reopening the original worktree is not required.

Linked worktrees share a `repository` path pointing to Git's common directory (usually the main checkout's `.git`). Each edit also records its actual `worktree` path, including worktrees outside the main checkout. Git object comparisons can therefore run from the shared `.git` directory.

Failed background Git comparisons remain eligible for a later scan. Attribution diagnostics stay off the terminal, including when debug is enabled. Launch with `NODE_DEBUG=kimchi:work-attribution kimchi` to save them in `~/.config/kimchi/harness/logs/work-attribution.log`. A failed ancestry lookup stays unresolved; only Git's explicit “not an ancestor” result counts as a non-match.

While the TUI is active, console output from extensions and dependencies goes to `~/.config/kimchi/harness/logs/tui.log`. The file is private and starts over at 1 MiB. Normal console output returns when the terminal stops, including for an external editor or crash. Plain CLI and Studio output are unchanged. In Studio and other ACP clients, notices Kimchi keeps off the screen are written to `~/.config/kimchi/harness/logs/acp.log`, with the same size limit.

**During a Bash call**

```mermaid
flowchart LR
    B["Commit created through Bash"] --> R{"Rebase or cherry-pick?"}
    R -->|No| C["Save under Bash call's workId"]
    R -->|Yes| O{"Original linked<br/>to this work?"}
    O -->|Yes| W["Save new hash<br/>and rewrittenFrom"]
    O -->|No| X["Leave copy unlinked"]
```

**During background checks**

```mermaid
flowchart LR
    F["Check each file's saved edits"] --> M{"Exact edit chain<br/>from one work?"}
    M -->|Yes| T["Save file-chain evidence"]
    M -->|No| B{"New reachable commit changes path<br/>to the same blob and mode,<br/>with one recorded work owner?"}
    B -->|Yes| P["Save weaker path-blob evidence"]
    B -->|No| H{"All native changed sections survive<br/>with unique unchanged context?"}
    H -->|Yes| Q["Save file-hunks evidence"]
    H -->|No| U["Leave file unmatched"]
```

- **Bash route:** covers new commits, reverts and non-fast-forward merges. Rebase and cherry-pick copies keep the original hash in `rewrittenFrom`.
- **Exact matching is per file.** `file-chain` requires a complete chain from the file's state before the edits to its committed state, with one work owning that chain. Other files in the commit can remain unmatched.
- **Rewritten history has a separate match type.** `path-blob` can find the same resulting file after a rebase, squash, checkout or stash changes its parent history. It requires a new reachable commit that changes that path to the recorded blob and mode, and rejects competing work. Equal content is weaker evidence than an observed edit chain, so the method stays visible in `fileMatches`.
- **`transitionIds` points to the saved edits used as evidence.** For example, Kimchi changes a file from A to B, then you commit it after closing Kimchi. The later scan links that exact change and lists its edit IDs.
- **A commit can have several contributions.** File matches keep each work, session and matched paths. Repeating a commit hash does not create another commit or imply another charge.

New edit records reference a snapshot of the visible Git references and worktree heads to exclude commits that already existed before the edit. Edits share a saved snapshot while those references stay the same. Matching can survive removal of the original linked worktree while the repository and new commit remain available. It cannot recover a repository that was deleted entirely.

`file-hunks` handles disjoint human and agent edits in the same text file, including inserted lines that shift the agent's change. Every native changed section must appear completely, with unique unchanged context. A file that native writes created has no such context, so all of its final text is one section: it must appear exactly once, as complete lines, in the commit that adds the file. Lines a person adds before or after it still match; blank text, a changed or inserted line inside it, or text that appears twice does not. A committed empty file that native writes fill is treated the same way. Overlap, partial staging, repeated ambiguous context, broken edit chains and missing objects stay unmatched. Whole-file evidence takes precedence; a later hunk match cannot weaken it.

Native writes retain eligible before/after file contents for this comparison in Kimchi's own Git object store, `work-attribution/objects/<repository hash>/` under the agent directory, never in your repository, so Git's automatic garbage collection there never sees them. Eligible files are UTF-8 text, no larger than 256 KiB, that are tracked or new; a new file that Git ignores keeps no snapshot. Matching allows up to 64 changed sections. The journal still stores hashes and IDs. Kimchi keeps these snapshots and deletes none by age, so the store grows by one object per distinct edited content: the committed version an edit starts from is read from your repository instead of being copied, and identical content is stored once. A missing snapshot only means that file is not matched by hunks. Reading a file for continuation does not create a snapshot. A failed optional snapshot leaves ordinary whole-file tracking available.

### 4. Find pull requests and merge requests

Create the PR or MR through Kimchi, a browser or another tool. Kimchi checks for it at startup and every 30 seconds while open. An older commit is checked less often, at most daily, and a restart keeps that schedule; a commit still without a PR after 32 days is no longer checked, even when its last lookup failed. Otherwise, a failure that needs your action and was saved by an earlier session is retried once at startup, so a fixed token takes effect without waiting. GitHub and GitLab CLIs are optional: Kimchi reads the provider's API directly and can use their existing credentials.

With work tracking loaded, the match starts with a **repository and commit hash** already saved under a work ID. If work A contains commit `abc123` and the provider returns PR #7 for that commit, Kimchi saves the link under work A. GitLab uses the same flow with merge requests.

```mermaid
flowchart TD
    T["Work tracking loaded"] --> C["Use each recorded repository and commit"]
    C --> G["Find its PRs on GitHub or MRs on GitLab"]
    G -->|Found| L["Save links under the work ID; list them in /work"]
    G -->|None yet| P["Keep the commit waiting"]
    G -->|Failed| E["Keep saved links; show the reason in /work; retry later"]
    S["Footer, in every session"] --> B{"Checked-out branch"}
    B -->|Default branch| D["Show the branch name"]
    B -->|Other branch| H["Find the branch's PR or MR"]
    B -->|Detached HEAD| N["Show nothing"]
    H -->|Found| F["Show the branch and a PR link; create no work records"]
    H -->|None or other failure| D
    H -->|Timeout, outage, rate limit or malformed PR record| K["Keep the last footer until the next lookup"]
```

Once a link is known, Kimchi also checks that PR or MR by number to refresh its state. Pending pushes normally go first. If their lookups use up a pass, the next pass starts with known links, oldest checks first; a pass spent refreshing known links gives pending pushes the next first turn. Rate-limit responses delay further calls to that host until the retry time.

| Case | How Kimchi finds or keeps the link |
| --- | --- |
| A PR or MR is opened in a browser or another tool | The provider returns it for the recorded commit on a later check. |
| A known PR or MR merges while Kimchi is closed | The next launch refreshes its saved link, including after a squash merge. |
| A commit is rewritten or removed | Kimchi still checks a saved link by number. An empty commit lookup does not erase it. |
| A repository is renamed or transferred | The provider's PR or MR ID keeps one link, with the latest repository name and URL. |
| The provider returns several associations | All returned links are saved, across every result page. |
| Another Kimchi process does the lookup | This session reads the saved result, and `/work` shows it. |

`/work` lists the current work's links, states, waiting commits and errors. A lookup failure that needs your action also shows once as a warning. A commit no longer checked after 32 days counts as neither waiting nor failed; `/work` says so.

The footer follows the checked-out branch, not the work's commits, because a commit can also belong to another branch's PR or MR. It shows the branch and that branch's PR or MR, such as `feature · PR #7 open` or `feature · MR !7 merged`. Only the number is accented and underlined as the link; when the status line runs out of room, the state goes first (`feature · PR #7`).

- On the repository's default branch, as GitHub or GitLab reports it, the footer shows only the branch name: unrelated PRs and MRs share that branch. If the provider reports no default branch, every branch shows only its name.
- On a detached HEAD, the footer shows nothing.
- A PR or MR matches when its source branch has the same name and, on GitLab, comes from the same project. An open one is shown first. A closed or merged one is shown only when it closed after the local branch was created, which Git records as the branch's oldest reflog entry. A new branch that reuses an old name therefore does not show the old branch's PR. Only deleting and re-creating the branch starts a new reflog; `git checkout -B`, `git branch -f`, a rename or a copy keeps the old one, and with it the old PR. A branch checked out after its PR closed, or one whose reflog Git does not keep, shows no closed PR.

Kimchi asks GitHub or GitLab about the branch again only after a branch change, a `git push`, `gh pr create` or `glab mr create` run by the agent's Bash tool, or five minutes. In the terminal, the link disappears as soon as Git reports another branch; ACP clients get the new branch at the next check, at most 30 seconds later. The branch is read in the directory the session's shell commands actually run in, so a `cd` or `git -C` into a linked worktree of the session's repository is followed; every other directory falls back to the session's own. While commands run in a linked worktree, the status line also names it (`⎇ directory`), absent in the session's own directory; status line scripts receive that directory as `workspace.anchor_dir` in their payload, and the header branch follows it too. This lookup asks only the branch's own remote. It therefore does not find a PR or MR opened from a fork to its parent repository. The number is a terminal hyperlink; use your terminal's link gesture, usually Cmd-click or Ctrl-click. ACP clients receive plain status text and the URL separately; how they display them depends on the client.

Each commit keeps two extra fields, `prLookup` and `pullRequests[]`. The rows after `pullRequests[]` describe the fields of each saved link:

| Field | Meaning |
| --- | --- |
| `prLookup.status` | `pending` when no PR or MR was found, `linked` after a successful lookup with links, or `error` when the lookup failed. A new commit has no lookup result yet. |
| `prLookup.checkedAt` / `error` | Time and error of the last saved lookup result. Unchanged checks do not append another record; the ledger's `pr-checks` bookkeeping note keeps their time. |
| `pullRequests[]` | Confirmed GitHub or GitLab links. The existing field name stays the same for compatibility; later errors do not erase links. |
| `provider` / `number` | `github` uses the PR number; `gitlab` uses the project's MR number (`iid`), not its global ID. Older links without `provider` mean GitHub. |
| `id` / `repositoryId` | Stable provider IDs for the PR or MR and its target repository, when returned. These survive repository renames; older records can omit them. |
| `title` / `author` | The provider's title, cut to 1,024 characters, and the author's login (GitHub `user.login`, GitLab `author.username`), read from the responses lookup already receives. Only PR cost reporting uploads them; `/work` and the footer do not show them. Empty or malformed values are left out. Older records omit both and gain them on the link's next check; a merged link with stable IDs is no longer checked, so one saved by an earlier version usually keeps omitting them. |
| `branchIssueKeys` | The issue keys the PR's head branch names (GitHub `head.ref`, GitLab `source_branch`), at most 20; lowercase project prefixes are emitted in uppercase, and the branch name is not kept. Only PR cost reporting uploads the keys, as `branch` keys. Older records omit them. |
| `headSha` / `mergeCommitSha` | The head commit and the provider's merge hash. GitHub may return a test-merge hash before merging; use `state` to establish an actual merge. |
| `mergedAt` / `closedAt` / `checkedAt` | Provider event times, or `null` when unavailable, and when Kimchi checked the link. GitLab's state can be `merged` even when its response omits `mergedAt`. |

Lookup uses no model calls. With work tracking present, commit discovery runs under the existing background worker's lease, with a separate time budget from local Git matching. Deleting the original worktree is supported while the repository's shared Git directory remains available.

Work tracking and PR discovery load as separate extensions. Work tracking saves the commits; PR discovery adds their provider links. Without the PR extension, local work recording and Git matching still run. Without the work-tracking extension, PR discovery shows the current branch's PR or MR. That branch lookup runs its own read-only check and, like the branch status with tracking, asks the provider again only after a branch change, a push or PR creation, or five minutes; it does not create work records or link costs. Both load by default; this change adds no setting to disable tracking. Removing the work-tracking extension alone would still leave direct tracking calls in other parts of Kimchi.

The PR entrypoint, provider queries and their tests live in `src/extensions/pull-request-status/`.

GitHub's commit-to-PR endpoint may omit a PR that was closed before Kimchi ever found it. Known closed PRs are rechecked so reopening is detected.

Kimchi tries credentials in this order: an environment token for the selected host, a saved Kimchi Git token for that host, then the matching CLI's saved token. It does not prompt, install a CLI, or change your login. A rejected token produces an error instead of silently trying another identity. A `glab` token saved without a host is ignored.

`glab` before 1.115 has no `glab config path`. Kimchi then finds its `config.yml` the way glab 1.76 and later do: `$GLAB_CONFIG_DIR`, then `~/.config/glab-cli`, then the XDG config folder (`~/Library/Application Support/glab-cli` on macOS, `%LOCALAPPDATA%\glab-cli` on Windows). If several of these files exist, glab 1.75 and earlier may use a different one. Keyring logins are read through `glab`, including those saved before 1.84 without a `use_keyring` setting.

| Available access | Result |
| --- | --- |
| Signed-in `gh` or `glab` | Uses that host's saved token for API reads. |
| Token but no CLI | Uses the token directly. |
| No token and no CLI | Tries public repository access. Private repositories require credentials. |
| No access, network failure or rate limit | Shows the reason and retries later; local request, edit and commit recording continue. |

`GH_TOKEN` or `GITHUB_TOKEN` apply to github.com and to GHE.com hosts (`<subdomain>.ghe.com`). GitLab accepts `GITLAB_TOKEN`, `GLAB_TOKEN` or `GITLAB_ACCESS_TOKEN`. Its host comes from `GITLAB_HOST`, then `GL_HOST`, then `GITLAB_URI`; gitlab.com is the default only when none is set. An invalid host disables the environment token. It never falls back to sending that token to gitlab.com. Enterprise GitHub tokens require the matching `GH_HOST`. Saved Kimchi tokens are read by exact host. Credentials never follow a redirect to another host. Anonymous requests have lower rate limits.

### 5. Build the local summary

Before sending a covered model request, Kimchi saves and flushes its request ID, work ID, session ID, input segment and account/repository scope. Missing scope is saved as `null`. It then sends `X-Request-Id`. This also works with telemetry disabled.

Records with the same work ID go into the same summary. Requests are deduplicated by request ID; commit records keep the contributing sessions. `fileTransitions` keeps native edits, `fileObservations` keeps candidate Bash/MCP changes, `continuations` explains why an input continued the current or another saved work, and `workLinks` keeps correction revisions. IDs identify records; positions have no meaning.

`work.json` is a small manifest written on one line. It holds what `/work` lists (latest activity, repository, branch, retained plan and every commit's PR links) and one entry per log. Each collection is an append-only log, `rows/<collection>.<generation>.jsonl`, with one JSON row per line. The work's sessions are a log too, `rows/sessions.<generation>.jsonl`, which gains a row when a session first contributes. A later line with the same key replaces an earlier one and keeps its position. Keys are the request, transition, observation and session IDs; a commit's key is its session, SHA, repository and worktree; a plan's is its session, path and retained copy; a continuation's is its session, source and evidence; and a work link's is the whole revision. Only the first `bytes` of each log, as `work.json` records them, are committed (formatted here):

```json
{
  "version": 2,
  "workId": "6f102360-39a9-4d6e-8ac7-984c97c0e313",
  "logs": {
    "requests": { "generation": 3, "bytes": 33441207, "rows": 15012 },
    "commits": { "generation": 1, "bytes": 41877, "rows": 38 },
    "sessions": { "generation": 1, "bytes": 106, "rows": 2 }
  }
}
```

To read one collection by hand, take its committed bytes and keep each key's last row:

```sh
cd ~/.config/kimchi/harness/work/<workId>
g=$(jq .logs.requests.generation work.json); n=$(jq .logs.requests.bytes work.json)
head -c "$n" "rows/requests.$g.jsonl" | jq -sc 'reduce .[] as $r ({}; .[$r.requestId] = $r) | [.[]]'
```

A request record describes an attempt. It does not prove a successful response or a charge. Covered HTTP replies add their status and safe response IDs. Billing lookups later add exact prices when available. The summary contains paths, request metadata, PR links and billing rows, with no prompts or file contents. Retained native plans contain the plan text and stay local. PR lookup sends repository and commit identifiers to the repository's GitHub or GitLab API.

<details>
<summary>Local files and recovery</summary>

All paths below are inside the agent directory.

| File | What it is for |
| --- | --- |
| `pr-cost-reporting/ledger.db`: capture and translation | Original work/request/tool/edit records and pending translation intents. An event and its fulfilled source hashes commit together; unresolved evidence stays pending. |
| `pr-cost-reporting/ledger.db`: summary projection | Rebuildable manifests and keyed rows for work, requests, plans, edits, continuation, commits, PR links and sessions. |
| `pr-cost-reporting/ledger.db`: bookkeeping | Cost totals, full calculations, billing poll schedules, original scope, matching intent, issue selection, ref-tip snapshots and reconciliation progress. Existing JSON files supply compatibility reads where supported. |
| `pr-cost-reporting/ledger.db`: outbox | Revisioned normalized events, exact frozen HTTP bodies, acknowledgement history and durable retry notes. Retained legacy snapshots and receipts use their own bookkeeping namespace. |
| `work/<workId>/plans/<name>-<content-hash>.md` | Saved plan versions that survive worktree deletion. Identical content reuses the same copy. |
| `work-attribution/objects/<repository hash>/` | Kimchi's own Git object store of native edit text kept for `file-hunks` matching. Nothing is deleted by age; it grows by one object per distinct edited content, without copies of the committed version an edit starts from. |
| `pr-cost-reporting/ledger.db`: `pr-checks` bookkeeping note | When each recorded repository and commit was last checked for a PR or MR, including unchanged results. A restart keeps the schedule. Kimchi updates the note only when it changes and drops entries for unrecorded commits or checks more than a day old. A retained `work-attribution/pr-checks.json` supplies the initial cache only when the note is absent; Kimchi leaves that file untouched. |

- Each plan record has `path` for the editable file, `snapshotPath` for its retained version and `contentHash` to detect changes. Plans produced by an attributed tool also name its `requestId`. If saving the retained copy fails, Kimchi logs the failure and leaves the local plan usable. Naming or pasting that plan later then does not continue its work or confirm its producing input; `/work <plan path>` still selects it.
- Native capture commits the source record, translation intent and summary update in one SQLite transaction. A failed write rolls back rather than leaving a half-recorded event.
- A missing or version-invalid projection is rebuilt from stored capture records; the authority and pending outbox are preserved. Cost calculations read the authority rather than stale legacy summary files.
- Import cursors retain file identity, consumed byte offset and boundary hash. Repeated imports preserve original hashes, avoid replaying duplicate old records over newer state, and do not delete the source files. A failed transaction leaves its cursor unchanged.
- SQLite uses WAL and private local files. Retained content can still grow; moving bookkeeping into the database is not an automatic retention or deletion policy.

</details>

<details>
<summary>Request coverage and matching limits</summary>

**Model requests**

- Covers the main model, compaction, permission classification, image descriptions, Ferment evaluation and session naming.
- Background memory capture can combine several sessions, so it is not assigned to one work.
- If saving attribution fails, Kimchi continues and records a diagnostic when debug is enabled. Permission checks still apply, but the records can have gaps.

**Bash commits**

- A conflicted rebase or cherry-pick can continue after a restart. Kimchi caches Git's state-file paths per working directory and reads the files before each Bash call. Continuing through another repository's `git -C` can remain unmatched.
- Bash traces are read line by line, so a trace larger than 8 MiB can still produce commit records. Missing or changed Git history, unreadable or malformed traces and ambiguous concurrent commands can prevent a match.

**Background commit matching**

- Partial staging, overlapping human edits, competing work, Bash/MCP-only edits, unsupported filters and symlinks can leave files unmatched. Disjoint human edits, including lines added around the text of a file Kimchi created, can match through `file-hunks`.
- The scan checks up to 512 recent commits within a time budget. Files, journals and logs have 8 MiB limits. Finished candidates are checkpointed; changed evidence allows another attempt.
- `historyBoundaryId` connects an edit to its saved Git reference snapshot. Large snapshots share the journal's size limits; when the required history is unavailable, Kimchi leaves the weaker match unresolved. Old journals can only use the history they actually recorded.
- Top-level sessions in one process share a worker. Separate processes take turns through a nonblocking lease. Children neither start scans nor wait for a parent's scan at shutdown. Closing the last owning session stops its worker; no separate daemon runs after Kimchi exits.

The implementation uses Pi's existing hooks and native Git tracing. It adds no dependency or upstream patch.

</details>

### 6. Read exact request costs

Kimchi adds a unique `kimchi-request:<requestId>` tag to each covered HTTP attempt. It saves the tag and the original billing source before sending the request. The existing billing API can then return that attempt's charged rows, including for streaming requests. No backend deployment is needed for this tag lookup.

The tag identifies the request; it does not decide which PR owns the cost. That decision uses the recorded work and commit links. Kimchi does not use token estimates, session timing or local model rates as a substitute for a billed price.

```mermaid
flowchart TD
    R["Saved request attempt"] --> T{"Request started after<br/>all linked PRs merged?"}
    T -->|Yes| L["Exclude from PR totals;<br/>retain its own price status"]
    T -->|No| I{"Saved billing tag and<br/>original account available?"}
    I -->|No| U["Keep price unknown"]
    I -->|Yes| B["Fetch exact billing rows for that request"]
    B -->|Invalid, incomplete or empty before 24 hours| P["Show known subtotal;<br/>keep full total unknown"]
    B -->|Complete and empty after 24 hours| Z["Record no charge;<br/>keep checking for late bills"]
    Z --> K
    B -->|Complete with priced rows| K{"Same verified account<br/>in work and bill?"}
    K -->|No| UO["Keep price;<br/>leave PR assignment unknown"]
    K -->|Yes| D{"Work match unresolved?"}
    D -->|Yes| UO
    D -->|No| C{"This request's work belongs<br/>to several PRs?"}
    C -->|Yes| F{"Every native edit from this input<br/>that a commit names has complete<br/>file-chain evidence to exactly one PR?"}
    F -->|No| S["Give it to the PR the work was<br/>heading for when it started"]
    F -->|Yes| M
    C -->|No| M{"One confirmed merged PR?"}
    M -->|No| O["Keep request unlinked or unmerged"]
    M -->|Yes| E{"Native input edits landed,<br/>or explicit plan/work choice?"}
    E -->|Yes| SU["Confirmed spend"]
    E -->|No| IN["Inferred spend"]
    SU --> A["One PR total: confirmed plus inferred;<br/>count each billing row once"]
    IN --> A
```

Planning, implementation, local children and fixes count together when their saved work links point to the same PR. Related discussion also counts when it belongs to that work, even if it changes no files. Two works contributing to one PR produce one combined total only when their API endpoint, organization and user match. Different accounts get separate totals. Separate works in one conversation keep their own PR links and costs. A malformed PR link affects only its own work. Repeating a lookup, rebasing a commit or rebuilding the summary does not multiply its charges.

Confirmed spend includes the requests from an input whose own native edits landed in that PR, plus explicit plan, work and correction choices. Other session inputs, model matches and requests without an input record are inferred spend. An input can include several requests and local children; they keep the same confidence when their complete edit evidence belongs to one PR.

When one work spans several PRs, every recorded native edit from an input that a commit names must lead to one PR to confirm that assignment. An edit no commit names, such as a scratch, ignored or reverted file, neither confirms nor blocks it while every commit of the work is matched. One exception keeps a merged PR complete when the same work continues: a request that started before a PR merged is not shared with a follow-up PR whose first linked commit in the work was recorded after that merge. Planning without edits, an input touching both PRs, missing or conflicting proof, and weaker `path-blob` or `file-hunks` evidence then follow the work's time split, as the backend splits Claude Code and Codex work: each commit's PR takes the requests up to that PR's first listing or the work's next commit, whichever came first, and the last PR takes the rest. The follow-up exclusion dates a rebased commit from its original. Time-split boundaries use when each new SHA was first recorded, so a later rebase does not move earlier requests between PRs. A request in the stretch of a commit first listed in several PRs at once, a request linked to other works, and a request whose PRs are in different repositories stay shared. These timing rules only ever yield inferred spend; they never make a request confirmed. Kimchi never divides one request's charge by file count or a guessed percentage. Rewrite ancestry alone cannot establish an exclusive allocation.

Automatic confirmation also checks the input's Bash and MCP activity, including local children. An observation that changed a file natively edited in the same work and worktree, an incomplete or truncated scan, or a Bash commit linked to another PR or to no PR blocks that input from becoming confirmed through native evidence. Tool changes to other files, such as build output, do not block it. A Bash commit that never reaches a PR, for example one squashed outside Kimchi before pushing, keeps blocking it. The input stays inferred when the work has one PR, or follows the time split when it has several. A Bash commit in the same PR does not block native proof, but cannot establish that proof by itself.

Kimchi does not look up gateway prices at present: the PR-cost service prices requests from its own bills, so `/work` and `costs.json` add no new gateway prices. When lookups run, pending prices, including never-checked and failed lookups, are checked after 30 seconds, slowing to five minutes after a day. Known prices and settled no-charge attempts are rechecked less often as they age: after a sixteenth of the request's age, at least five minutes and at most a day apart. Each pass looks up never-checked, pending and failed requests before rechecking known results, so rechecks cannot delay a new price. Each pass has time and request limits, so a backlog can take several passes. Polling stops once a lookup at or beyond the end of the fixed 32-day window reaches the billing API. Kimchi records that final result in the journal even when it is unchanged. A late launch can make that final check; one that fails before any billing page is retried hourly. Polling times survive restarts without adding unchanged billing rows to the journal. `/work` reads the saved result without waiting for the network.

Prices are USD decimal strings with up to nine decimal places. `knownCostUsd` is the known subtotal; `totalCostUsd` includes confirmed and inferred spend and is `null` while required prices or PR ownership remain unresolved. `explicit` and `inferred` hold the two portions. An explicit billed zero is valid. A complete empty lookup also settles to zero once the attempt is 24 hours old, with `billingLookup.status: "no-charge"` and no invented billing ID. Errors, incomplete pages and missing account evidence cannot settle a request. A later bill replaces the zero.

`/work` rounds these amounts for reading; `costs.json` keeps them exact. Amounts below $1 keep about three significant digits, for example `$0.000581` or `$0.0286`. Amounts below $10 keep three decimals and larger ones show cents. A positive amount below one millionth of a dollar shows as `<$0.000001`; only an exact zero shows as `$0.00`.

An exact price does not confirm a model's task match. Inferred requests remain listed under `inferredRequestIds` and in the `inferred` cost portion. `/work` shows the combined total and its confirmed/inferred split. Shared requests stay outside individual PR totals. Requests started after all linked PRs merged also stay outside those totals, including when their billing or task match is unresolved.

A refresh that fails before any billing page arrives adds no evidence. This covers being offline, DNS or TLS errors, a failed API key check, an HTTP error such as 429 or 5xx on the first page, and Kimchi's pass deadline. The last known price stays usable and nothing is added to the journal. `billing-polls.json` keeps the failure, the request's `billingLookup` in `costs.json` shows it with its real timestamp, and `/work` says that the last refresh failed. Errors after the first page, including partial pagination, keep the full total unknown. Failure records saved by earlier versions also stay unknown until a complete lookup succeeds, because they do not record whether a page had arrived; their pass-deadline records marked as happening before any page are the exception.

Billing details appear on the matching request row in `rows/requests.<generation>.jsonl`. This excerpt uses example IDs; comments explain the fields and are not part of the stored JSON:

```jsonc
{
  // Kimchi's unique ID for this HTTP attempt.
  "requestId": "11111111-1111-4111-8111-111111111111",
  // The input this request belongs to, and the evidence for its work assignment.
  "segment": {
    "id": "22222222-2222-4222-8222-222222222222",
    // explicit, inferred, session, or unknown; an exact price does not strengthen this evidence.
    "attribution": "explicit",
    "reason": "saved-plan"
  },
  // Saved before sending; the tag selects this attempt's billing rows.
  "billingSelector": {
    "type": "tag",
    "tag": "kimchi-request:11111111-1111-4111-8111-111111111111",
    // Fixed query bounds allow charges to arrive after the stream ends.
    "startTime": "2026-10-02T09:55:00.000Z",
    "endTime": "2026-11-03T10:00:00.000Z"
  },
  "response": {
    "status": 200,
    "receivedAt": "2026-10-02T10:00:01.000Z"
  },
  "billingRows": [
    {
      // Stable billing-row ID; repeated observations count once.
      "id": "33333333-3333-4333-8333-333333333333",
      // Exact backend price, preserved without floating-point rounding.
      "costUsd": "0.000166000",
      // The billed model can differ from the model requested by the session.
      "model": "glm-5.3-flash",
      // Raw billed counters stay exact strings. Cache reads are separate here.
      "promptTokens": "1000",
      "completionTokens": "20",
      "cacheReadInputTokens": "200",
      "totalTokens": "1020",
      // These explain costUsd; they are not added to it again.
      "promptPrice": "0.000150000",
      "completionPrice": "0.000010000",
      "cacheReadPrice": "0.000006000",
      "cacheCreationPrice": "0.000000000"
    }
  ],
  "billingLookup": {
    "status": "priced",
    "checkedAt": "2026-10-02T10:00:30.000Z",
    // Organization verified for the credential that made the request.
    "organizationId": "44444444-4444-4444-8444-444444444444",
    // Verified API-key owner; required to assign the bill to scoped work.
    "userId": "55555555-5555-4555-8555-555555555555"
  }
}
```

The request also keeps the API and gateway addresses and a one-way credential fingerprint in `billingSource`. Kimchi uses them to avoid querying another account after a login or endpoint change; it never saves the credential itself in work records. After a key, endpoint or account change, older requests become `account-changed` when refreshed. A request that already had a complete verified price, or had settled as no charge, keeps that result: the change cannot withdraw it, so it still counts toward complete totals. For other requests, saved prices count only toward the known subtotal, and the full total stays unknown until the original source is available again. Billing calls send the request tag and account scope, without plans, prompts, file contents, work IDs or PR data.

The verified billing account must also match the request's saved work account. If the account changes between choosing work and sending the request, the exact billed charge remains visible but its PR assignment becomes unknown. Missing user identity or old requests without saved work scope also remain unassigned. Kimchi never fills that gap with the current login.

Each PR total in `costs.json` has an `account` alongside its canonical `key`. Compare both fields when combining reports. `account: null` means the work account could not be established. If an older work contains several account groups for one PR, `/work` labels those groups separately. A work's `costs.json` also lists the requests and PR totals of every work connected to it through a shared PR or a work link, so connected works' files repeat the same rows; adding them together counts those requests more than once. `/work` prices only the work's own requests and those linked into it.

The gateway accepts ten combined tags across the body and headers. Kimchi preserves existing tags and skips its billing tag when the request is full, uses the reserved tag already, or has a body it cannot safely inspect: a streamed or `Request` body, or a text body over 64 MiB. A context with a few inline screenshots stays well below that bound. Kimchi's own usage tags count too: every Kimchi request carries a `model:` tag and a `phase:` tag (`phase:plan` in plan mode, `phase:build` in every other mode), so at most seven tags from `/tags`, `KIMCHI_TAGS` or the tag files leave room for the billing tag. `/tags add` warns when an added tag passes that limit; Kimchi never drops a user's tag to make room. The skip reason stays in the request record and in `costs.json` as `billingTagSkipped`, and `/work` counts untagged requests by reason, for example `3 requests untagged: tag limit (Kimchi adds model and phase tags; keep at most 7 in /tags).` A request without the tag stays unpriced (unknown); a captured `X-Prompt-Id` is diagnostic only and never selects a bill. Old untagged requests cannot be recovered from timestamps alone.

The lookup window stays fixed from 12 hours before dispatch, which tolerates a fast local clock, to 32 days after it. This fits the API's time-range limit and includes delayed reports; the UUID tag still supplies the exact match. A charge outside that window or no longer retained by the backend stays unknown.

When the API supplies them, each billing row also retains token counters, price components, model/provider details and the report time. Original and recommended prices are comparisons, not extra charges. Missing fields stay absent; `metadataUnavailable` names optional fields rejected as malformed. Prompt previews and arbitrary response fields are not stored.

Saved records can be recalculated offline. An air-gapped client still needs actual billing observations to know a charge; token counts or a current price page cannot establish a missing historical price. Keeping the original counters and components allows later checks without changing the original work or request IDs.

The footer and Ferment budgets have different token scopes. Ferment V2 counts parent turns, while children and evaluation have their own requests. Local model rates can be zero even for billed requests. The work total uses the API's charged USD, including the price components already included in each returned total.

## Where the matching runs

The matching and upload described above normally run in a separate process, off the thread that handles typing. Before each round of matching, the session itself briefly takes the ledger's write lock; if another Kimchi process is writing at that moment, this can pause typing for up to a quarter of a second. The installed `kimchi` binary starts that process itself, from the worker file shipped in its `share/kimchi/bridge/lib` folder, and stops it when the session ends. There is nothing to configure: when Cost per PR is on, the worker does this work; when it is off, nothing runs.

Kimchi does the work inside its own process instead only in a run from source, in the e2e inline seam, or when the ledger's write lock could not be taken for a reason other than a busy ledger. In those cases the work can delay typing, as it did before the worker existed. The result is the same either way. An installed binary whose worker cannot be used does not do the work in its own process; see below.

After each pass, the process holding the reconciliation lease writes `work-attribution/worker-status.json` in the agent directory. The file records which process wrote it, whether reconciliation used the worker, ran inline, or was deferred, and why, the live worker's pid and build, when the last pass completed without a failed channel, and any failed channels with their errors. `/pr-reporting status` shows this in a `Reconciliation` row, and names a failed channel and its error under delivery problems. `/pr-reporting status` and `/work` warn when no reconciliation pass has completed successfully for three minutes.

A source run, the e2e inline seam, or a ledger that cannot grant a writer epoch reconciles in the session (`inline`). An installed binary whose worker is missing, belongs to another release, fails to start, or crashes three times in fifteen minutes does not: running a pass on the input thread is the stall the worker removes. It records `deferred` with the reason and skips the pass. Durable results already in the ledger keep displaying while passes are deferred, and the stale-data warning appears after three minutes.

What happens next depends on the reason:

- A worker that failed to start or crashed repeatedly is retried on the first scheduled pass after a delay of 30 seconds, then 60, doubling up to 10 minutes. The delay resets when a worker pass completes. Because the delay is measured from the failure and passes are scheduled every 30 seconds, the first retry usually lands on the second scheduled pass.
- A missing, mismatched or unpinned worker file is checked again on every scheduled pass. It recovers once the install is complete (for example after an update finishes). If it never does, the install needs repair: the status row keeps saying the session is waiting for the worker.

`lastPassOutcome` is `canceled` for a deferred pass: no pass ran to its end, and `lastPassAt` keeps the time of the last pass that completed without a failed channel.

The worker's health is kept once per Kimchi process, not per agent directory, because it depends on the installed binary and its worker file. Its state moves like this:

| Event | Effect |
|---|---|
| Start or handshake failure | disabled, delay doubles (30 s start, 10 min cap) |
| Third crash within fifteen minutes | disabled, delay doubles |
| First scheduled pass after the delay | enabled again, crash window cleared, the delay is kept |
| A worker pass completes | delay resets to zero |

## Turning Cost per PR off

Cost per PR is listed in `/resources` like other built-in extensions and is on by default. Disabling it there, or with `kimchi resources disable extensions.cost-per-pr`, takes effect at the next start: Kimchi records no work, looks up no PRs, shows no `/work` or PR/MR status and uploads no PR cost reports. Other extensions stop recording work at once. Records already saved stay on disk.

An organizational `FORCE_ON` on this resource also mandates detailed PR reporting over an explicit local opt-out, independently of Agent telemetry policy. `FORCE_OFF` suppresses it. Neither lock rewrites the saved `prReporting` preference; that preference applies again after the lock is relaxed. Soft ON/OFF defaults leave the choice with the user.

## What still needs work

- **Shared costs:** a commit first listed in several PRs at once, and a work across repositories, keep requests without complete exclusive edit evidence shared.
- **Missing request identity:** older untagged attempts and requests whose billing tag had to be skipped stay unpriced.
- **Stable repository IDs:** recover stable provider IDs for older links that lack them.
- **Historical repair:** accepted plan and artifact continuations are retried automatically, but plan receipts saved without an acceptance hash and records without account or producer evidence stay unresolved.
- **Remote agents:** link their requests and returned commits to the local work. Remote sessions are outside this MVP.

<details>
<summary>Current billing and remote-agent limits</summary>

- With telemetry enabled, main requests send the stored Pi session ID as `X-Session-Id`. Session naming, permission classification and image-description calls do not explicitly send that header.
- Cost lookup uses only the saved request tag. A request without a tag stays unpriced (unknown). A failed attempt can still have a charge. Complete empty lookups settle under the 24-hour rule above. HTTP capture covers chat-completions, Responses and Anthropic messages. WebSocket requests need separate coverage.
- Remote ACP requests carry a parent-session tag but no work ID. Returned commits bypass Bash tracing. Both are absent from the parent's work summary.

</details>
