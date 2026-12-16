# PR cost reporting

PR cost reporting follows the SaaS telemetry setting by default. When SaaS uploads are on, Kimchi reports existing work automatically, including requests made before a PR exists. An explicit `/pr-reporting on` or `off` overrides that default and survives restart. Existing saved choices are preserved.

The organization's **Cost to PR attribution** resource policy supersedes that choice only while it is locked: **Force on** enables detailed PR-cost reporting, and **Force off** disables it. Agent telemetry is a separate channel, so telemetry **Force off** does not suppress PR reporting that is independently forced on. A locked choice leaves the saved preference unchanged; relaxing the lock restores it, even after ordinary queue writes advanced the legacy version or another build rewrote the preference while the lock was active. Enforcement state is reconciled at startup even when the resource is disabled, so a released lock restores the legacy reporting state and clears its record. For a posture that must keep PR/request metadata local, Cost to PR attribution must also be disabled.

The first interactive main session shows one notice that PR costs are reported, with `/pr-reporting off` to disable it. Studio shows it as a notification after the first turn, because notifications sent before a session is registered are dropped. The notice is saved per installation and does not repeat after restart. It is skipped when reporting is off or the user already made an explicit choice.

- `/pr-reporting on` enables uploads for the verified account and requests an immediate update. It resets retry scheduling for event batches and retained legacy snapshots.
- `/pr-reporting status` shows the saved choice, whether this session uploads, queued and acknowledged events, frozen batches, retry time and last event acknowledgement. Legacy repository counts and limits remain separate. Delivery problems come first and make the message a warning, including saved event failures after capture resumes successfully. Incomplete history alone is informational. Counts cover the local queues across accounts; sending still requires verification of their original account. Status does not freeze or send batches. It reads consent the way the upload path does: a saved choice that has not been applied to the legacy state yet shows as `Paused (saved choice "on" not applied yet)`, and a legacy state changed by another build shows as `Paused (choice changed outside this session)`, not as enabled. Lines fit a 60-column terminal.
- `/pr-reporting off` cancels delivery and retains pending payloads locally for a later retry. Local work history and revision counters remain. Reports already accepted by the server remain there.

While Cost to PR attribution is locked on, `/pr-reporting status` shows `Enabled (enforced by organization)` and `/pr-reporting off` leaves both preference files unchanged. `/pr-reporting on` remains available to request an immediate reconciliation without changing saved consent. Activation can deliver retained pending events, not only new events.

Typing `/pr-reporting ` suggests `on`, `off` and `status`.

For example:

```text
Delivery problems
- PR cost reporting paused for this organization:
  organization limit reached (requests 50,000 of 50,000).
  Ask an admin to free space or wait.
  Next try in about 5 h.
- owner/repo is partially reported: 1,200 requests left
  out to fit the upload limits.

PR reporting   Enabled (SaaS default)
This session   No uploads; local attribution continues
               Reason: CI environment (GITHUB_ACTIONS)
Repositories   2 queued · 3 acknowledged
               1 waiting for the 5-minute upload window

History coverage incomplete
  3,693 requests skipped without original account or
  repository evidence. Other requests are still reported.
```

Only main sessions with work tracking run this extension. Child sessions contribute their existing request records through the local calculator; they do not start upload workers. Turning Cost per PR off in `/resources` turns off work tracking, PR/MR status and reporting together.

The existing reconciliation worker captures local history at startup, after agent turns and every 30 seconds while Kimchi runs. New observations become revisioned events in the same SQLite database as work tracking. There is no separate daemon or model call for delivery. A request can appear as unlinked or unknown, then acquire a PR or price through a later revision without adding the same charge again.

New capture does not create legacy repository snapshots. Older pending snapshots still drain through their original endpoint with their original bytes, but events do not wait for them: a snapshot the server never accepts, such as one above the 1 MiB request limit in front of the API, would otherwise hold its account's events for good. A change still queued when Kimchi exits remains durable for the next session.

## Current event uploads

Kimchi sends `POST /ai-optimizer/v1beta/organizations/{organizationId}/pr-cost-events:batchIngest`, using the reporting Kimchi API key. Inference can use a different endpoint and provider. Each frozen body is `{"batch":{...}}`; the acknowledgement is a flat object containing `batchId` and complete per-event receipts. SQLite advances only the acknowledged persisted bytes. Lost, invalid or partial acknowledgements retain the batch for replay. A receipt is `accepted`, `unchanged` or `conflict`. A conflict means the server kept the entity's current revision and stored the rest of the batch: Kimchi sets that event aside, never sends it again and counts it among the blocked events in `/pr-reporting status`. HTTP 409 means the server holds other content under the batch ID, so Kimchi drops that frozen batch and sends its events in a new one.

Uploads include only facts available in the captured records:

- Physical request IDs, observed model/provider usage and reported cache/iteration counters, source version and completeness. Missing attempts, counters, pricing dimensions or catalog rates remain unknown.
- Work metadata and allocation from the existing calculator, repository/PR metadata and issue references. Work/session/device and plan/file identities use opaque identifiers; an explicit work title and provider PR title/login can be included.
- Terminal tool category, outcome and duration when observed, plus captured file revision transitions. Filesystem observation windows remain ambiguous about which process changed a file.
- Observed plan revision identities, Git commit SHAs and explicit coverage gaps. Raw plan hashes, local paths, prompts, plan contents, file contents, tool arguments/results and credentials are not sent.
- Genuine billing aliases when available. Authentication establishes the contributor; the harness source is retained separately. Shared credentials cannot distinguish people.

Direct-provider costs are server-side rate-card estimates when usage and pricing dimensions suffice. These are distinct from verified Cast billing rows; a matching owned bill can replace an estimate. Missing usage is not zero, and observing a response does not prove that hidden gateway retries or negotiated prices are known. Tool/file links do not establish an exact dollar allocation per file. Server deployment and the supported harness capture surfaces still bound what a report can show.

The outbox freezes at most 100 events and 1 MiB per batch. Each revision names the entity's previous event in `baseEventId`, which the server compares with its current event like a Kubernetes `resourceVersion`; after a conflict, the next revision builds on the last event the server stored. Ambiguous or unsupported records keep their translation intent instead of being discarded. Empty queues and batches whose retry is still in the future make no authentication request. A candidate send freshly verifies the key/account and rechecks consent and lease ownership. Pending state and retries survive restart. No proxy metrics are required.

### Sessions that never upload

CI jobs, one-shot runs and benchmarks would only add noise, so they keep recording and attributing work locally but skip the reporting pass and never upload. A later interactive session on the same machine builds and sends the same reports from those records. `/pr-reporting status` names the reason:

- `KIMCHI_PR_COST_REPORTING=0` (also `false`, `off` or `no`) turns uploads off for the process, whatever the saved choice.
- `--print`/`-p` and `--mode json` runs, including piped input, which Pi runs in print mode. Interactive TUI, Studio (ACP) and RPC sessions upload.
- CI: any of `CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `JENKINS_URL`, `TEAMCITY_VERSION`, `CIRCLECI` or `TF_BUILD` set to a value other than empty, `0`, `false`, `off` or `no`.
- Benchmark runs, recognized by a positive `KIMCHI_INFRA_BREAKER_THRESHOLD`; only the benchmark harness and CI set it.

The saved choice and the default-on notice are unaffected; nothing overrides the detection to force uploads.

Copying conversation history between machines does not transfer the local accounting journals or account scope. In a fresh environment, normal continuation starts a new work on the first input. An explicitly selected work keeps its ID, but its missing scope remains unknown. Neither case establishes a complete cost across local and remote work. Remote-agent accounting is outside this reporting change.

## Consent ownership and mixed-version upgrades

`prReporting` remains the public choice: `on`, `off`, or `follow-telemetry`. The optional local `prReportingSync` object stores only a small synchronization record—a protocol version, its state (`synchronized`, `pending`, or `conflict`), the config and legacy choices, and the legacy version from `state.version`. The separate optional `prReportingPolicy` object records a temporary Cost to PR enforcement value and the choice to restore afterward; it does not replace either preference record. Neither object contains credentials, account bodies, prompts, file contents, or report contents.

Reconciliation, explicit choices, and organization activation/restoration share a per-agent-directory lock. An in-flight forced mirror cannot be restored or adopted as a new user choice. A failed or overtaken forced mirror write is retried without changing `prReporting` or `prReportingSync`.

The consent record in `config.json` tracks the legacy state of the default agent directory (`~/.config/kimchi/harness`), which is also the one older builds and the plugins read. A session started with another `KIMCHI_CODING_AGENT_DIR` reads and writes consent there too, creating the default directory if it is missing; its own directory's legacy state only receives the resulting answer. Judging the one record by each directory's own state would make every switch of directory look like a stale write and pause reporting everywhere.

On first migration, Kimchi derives the public choice from legacy state, preserving inherited follow-telemetry. It records a synchronization root. On later version switches, it distinguishes which side changed: a newer explicit opt-in from another build is adopted, while an unchanged synchronized root is not rewritten just because queue progress advanced the revision sequence. A legacy value that became off under an unchanged config choice is a conflict, not an adoption: ordinary queue writes store this build's fail-closed answer in the legacy state as an explicit off, and nothing in that file tells it from an older build's opt-out. Uploads stay off in both cases; the user confirms the choice with `/pr-reporting on` or `off`. Direct `/pr-reporting on|off` writes the intent first and a completed pair after the queue write, without changing their established notifications or retry scheduling.

A legacy write that fails records the intended choice and the observed legacy version in the pending record. The end of the next turn, and any later start, retries the mirror idempotently while the legacy revision is unchanged, rather than turning a merely delayed write into permanent ambiguity; the same retry adopts an opt-in another build made during the session. While the live consent read cannot vouch for the stored choice (a pending mirror, an unreadable config, or the two sides disagreeing), the session leaves the reporting channel out of its passes, so that the fail-closed answer is not written into the legacy state. A pass that was already running when the choice changed can still write it; the next reconciliation then records a conflict. A transient session-start migration error is also retried on the next session start rather than cached for the process lifetime. All consent writers use strict JSON reads: a syntactically malformed config makes the update fail without replacing the original file or its credentials. Incomplete inherited records, invalid metadata, or conflicting changed preferences never become a new synthetic opt-on. They make effective consent off, retain both inputs in the synchronization record, and require an explicit new `/pr-reporting on` or `off`. Recording a conflict also sets the legacy state to off, because older builds and the bundled Claude Code and Codex plugins decide from that file alone and would otherwise keep uploading while Kimchi reports the choice as paused. A conflict that cannot be recorded, as with an unreadable config, leaves the legacy state as last synchronized. Startup warnings report that conflict through the existing Pi notification transport, including Studio's fire-and-forget ACP notifications. Those notifications are not gated by `pi_notify`; resumed histories are not edited and no replay-only notifications are created.

When conflict metadata itself cannot be persisted, Kimchi still blocks for the current process using a small in-memory fallback keyed by config path and expected choice. It is re-evaluated on reads, cleared only by matching new explicit/synchronized intent, and is not cleared by tearing down another live session. Upload consent additionally compares raw config and legacy choices live in every process, so contradictory inputs and unfinished or inconsistent synchronization records disable uploads even without that process-local fallback. If the same inputs conflict on the next startup, Kimchi re-establishes the fallback rather than silently resuming uploads.

Preference changes in Kimchi's config and legacy queue files are revision-checked, but are not claimed to be one atomic cross-file transaction. There are bounded crash and stale-read windows. A legacy choice changed during completion, or a legacy revision that persistently predates the synchronization root, is preserved as a conflict instead of becoming a completed pair. Arbitrarily interleaved competing writers and pre-versioned data with an unrecoverable original order require a new explicit choice rather than an inferred winner. This does not create or activate an out-of-process reporting worker.

The raw `state.version` advances for ordinary queue progress as well as preference writes. Consequently, an interrupted pending mirror followed by a legacy revision advance is ambiguous even when the legacy choice returns to the recorded value: it can be queue progress or an interleaved consent round-trip. Reconciliation treats that case as a conflict and keeps effective consent off until a newer explicit `/pr-reporting on|off` command resolves it. An unchanged legacy revision still retries the pending mirror idempotently. Eliminating the ambiguity requires a separate consent-write revision; it is not inferred from the existing queue version.

## Shared-state ownership

| State | Owner and scope | Transitions and cleanup |
|---|---|---|
| Reconciliation `supervisors` map | One in-process supervisor per resolved agent directory; identity-checked deletion | `running`, `requested`, `passFrozen`, first tick and subscriber/channel transitions; final unsubscribe aborts, drains and removes only that same instance |
| Channel controllers and `channel.running` | One controller per subscribed channel kind | A mid-pass join requests another pass; reporting joins/leaves abort and replace the affected channel; channel exit waits for the pass-settled promise |
| Consent `conflictFallbacks` | Per process, keyed by resolved config path plus consent value, at most three values per path | Set after an unpersisted conflict; cleared by matching explicit/synchronized intent or invalidated by a changed matching pending/synchronized pair; raw upload-consent reads also independently reject contradictory cross-process inputs |
| Bridge account-verification cache and pending checks | Per process, keyed by API URL and credential | A pending verification shares one request; completion clears the pending entry and caches the verified scope, which account changes invalidate |
| Bridge repository-identity cache | Per process, keyed by repository identity inputs | Discovery hits retain scoped roots and negative lookups for their documented TTL; a later refresh replaces that key's result |
| Bridge reporting own-write/body caches and pass context | Per agent directory | Queue updates publish the newest body only while their pass owns the matching directory; a pass or outside-session write bypasses this in-process shortcut |

## Retained legacy snapshot format

The remainder of this section describes old snapshot bodies that this version preserves and drains. It does not describe new event capture.

Each upload replaces one producer's inventory for one account and repository. It contains:

- The Git provider, host, stable target repository ID, and optional repository name.
- Stable PR/MR IDs, numbers, links, state and merge or close times.
- Each PR/MR's `title` and `author` login, as the provider returned them to PR discovery, so the console can name the PR. A title is cut to 1,024 characters. An unknown or empty value, or a login longer than 255 characters, is left out rather than sent empty or cut.
- Each PR/MR's `issueKeys`, so Kimchi counts its cost for its issues: the issue chosen with `/work issue` for the work whose requests went to it (`work`), then the keys its head branch names (`branch`), at most 20. The cap takes work keys first and preserves first-seen order within each source before sorting. Lowercase branch project prefixes are emitted as uppercase keys. Only the keys are sent, never the branch name. A PR without keys leaves the field out. The reporting service reads keys in titles itself. The separate events path uses a narrower wire rule: a prefix of 1–32 uppercase ASCII letters or digits, starting with a letter and excluding underscores, and an issue number of 1–20 digits. Unsupported keys are omitted from `issueKeys`; their work and PR facts remain.
- Exact request attempt UUIDs, verified billing-row UUIDs and request start times.
- Allocation kind, referenced PR IDs and evidence method. An `unknown` request names the PRs it may belong to, so only those totals stay incomplete. An input whose native edits landed in the PR sends `native`; other session inputs send `session` and stay inferred. Continued plans send `explicit`; `/work link` corrections send `user-correction`. Model guesses send `model` and stay inferred.
- Request counts, missing-price counts, history completeness and the latest applicable cost refresh time.

Optional fields explain later updates. `windowedPullRequestIds` lists finished PRs deliberately left out of this upload. A request's `correction` contains the validated link's UUID, revision, time and source (`work-command` or `producer-confirmation`). The source distinguishes an explicit `/work link` or `/work unlink` from a verified saved-plan or artifact confirmation. `coverage.trimmedRequests` counts requests left out to fit the upload limits; it appears only when some were, and then `historyComplete` is `false`.

Kimchi does not upload prompts, plans, messages, local paths, work IDs, session IDs, commit hashes, credential fingerprints or prices. The backend reads its own billing rows. A request without a confirmed price remains in the inventory; it is not reported as free. Authentication determines the contributor; the body has no user field.

An upload with one request still waiting for billing looks like this:

```json
{
  "schemaVersion": 1,
  "producerId": "11111111-1111-4111-8111-111111111111",
  "revision": "3",
  "generatedAt": "2026-10-05T12:00:00.000Z",
  "repository": { "provider": "github", "host": "github.com", "id": "42", "name": "example/repo" },
  "pullRequests": [],
  "requests": [{
    "requestId": "22222222-2222-4222-8222-222222222222",
    "billingRecordIds": [],
    "startedAt": "2026-10-05T11:59:00.000Z",
    "allocation": { "kind": "unknown", "pullRequestIds": [], "method": "session" }
  }],
  "coverage": { "observedRequests": 1, "unpricedRequests": 1, "historyComplete": true }
}
```

## Legacy snapshot matching and delivery

```mermaid
flowchart TD
    A[Original request and billing records] --> B{Complete readable inventory?}
    B -- No --> Hold[Hold affected snapshots and show a local error]
    B -- Yes --> C[Reuse the local cost calculator]
    C --> D{One repository or several?}
    D -- Several --> U[Unknown allocation in each repository]
    D -- One --> E{What evidence exists?}
    E -- Confirmed PR --> PR[PR allocation]
    E -- Shared within repository --> Shared[Shared allocation]
    E -- Model or session --> Inferred[Keep the inferred method]
    E -- Missing or conflicting --> Unknown[Unlinked or unknown]
    E -- Open PR or later request --> Outside[Unmerged or post-merge]
    U --> Trim
    PR --> Trim
    Shared --> Trim
    Inferred --> Trim
    Unknown --> Trim
    Outside --> Trim[Trim to the upload limits]
    Trim --> Queue[Save and fsync a replacement snapshot]
    Queue --> Consent{Reporting on, interactive session and account matches?}
    Consent -- No --> Wait[Keep for an interactive session of the original account with reporting enabled]
    Consent -- Yes --> Window{Urgent change or five minutes since the last upload?}
    Window -- No --> Later[Retain frozen revisions for a later retry]
    Window -- Yes --> Send[Send bounded authenticated request]
    Send --> Ack{Matching acknowledgement?}
    Ack -- Yes --> Done[Remove only the acknowledged revision]
    Ack -- PR_COST_LIMIT --> Quota[Trim, skip the repository or pause the account, then wait about six hours]
    Ack -- No --> Retry[Keep payload and retry later]
```

GitHub IDs come from the PR's `id` and target `base.repo.id`. GitLab IDs come from the MR's `id` and `target_project_id`. A fork's source repository ID never replaces the target ID. Old merged links without these IDs are refreshed.

The inventory comes from the original journals through the same billing validation and calculator used by local cost summaries. It does not concatenate per-work `costs.json` files. Two works contributing to one PR do not duplicate requests. Cross-repository shared requests are reported as unknown in each repository; the backend handles duplicate billing evidence across snapshots. A request that starts after several PRs merged keeps all candidate IDs as a shared claim. The backend compares its start time with each merge time and places it outside those PR totals. Per commit, only the PR it was first linked to takes that commit's cost. A PR last seen closed without merging yields to an open or merged one. A commit first listed in several PRs at once stays shared. A work whose commits sit in different PRs of one repository splits its other requests by time, as [work attribution](work-attribution.md) describes.

Records without their original account or repository are skipped; Kimchi never attaches them to today's login. Independent valid repositories can still report with `historyComplete: false`. Only records of work with repository evidence (a scoped request or a commit) count; a question asked outside Git has neither. Records that would fall outside the upload window anyway do not affect completeness. A request in a repository without a GitHub or GitLab identity (no such remote, or the local repository no longer exists) has no snapshot to go to and does not affect completeness either. The same applies to a self-hosted server that Kimchi cannot recognize as GitHub or GitLab, for example because its API cannot be reached without saved credentials; Kimchi checks it again a day later. A repository lookup that failed for another reason, such as a network error or rate limit, leaves recent history incomplete until it succeeds. Missing earlier requests or conflicting provider metadata hold the affected repository. A GitLab MR with no merge time leaves its requests unknown while other MRs keep reporting. An unparseable final journal line without a newline is ignored as an interrupted append, as is a cut-off record that later appends moved past (older versions start a new line after it). Other malformed records, including a cut-off final record, and unreadable journals still hold the scan. These cases appear in `/pr-reporting status`: skipped records as incomplete history coverage, held repositories and scans as delivery problems. `historyComplete` describes the captured inventory, not activity before tracking was installed or while it was disabled.

## Local state and retries

State lives under `getAgentDir()`:

```text
~/.config/kimchi/harness/pr-cost-reporting/state.json
~/.config/kimchi/harness/pr-cost-reporting/ledger.db
```

An isolated harness home uses its own directory. The legacy state file contains consent, a producer UUID, account/repository revision bookkeeping, pending snapshots, upload times, the PR states and `/work` correction receipts the server last acknowledged, validated server limits, and how many requests the latest capture skipped for missing evidence. Its producer and salted machine fingerprint remain unchanged after a home is copied, so pending uploads keep their original identity and bytes. New legacy snapshot capture refuses a known machine mismatch while those uploads can still drain. Delta producer registration uses a separate SQLite bookkeeping note: it seeds the legacy identity once, rotates only for a known hardware change, and never rewrites frozen events or batches. The server deduplicates bills across producers, so copied history is not counted twice. Revision bookkeeping includes SHA-256 values of request UUIDs from acknowledged and possibly delivered snapshots, so a later incomplete scan cannot silently remove earlier claims. These hashes shrink to the new membership only when that exact revision is acknowledged. A lost or late acknowledgement leaves the earlier evidence intact. Opt-out pauses delivery and retains pending bodies and membership metadata. Files are private to the local user. A lock protects concurrent legacy writers; a synced temporary file and rename publish each update before HTTP starts.

The legacy JSON queue holds the newest pending snapshot for each repository; SQLite retains every pending body this version observes before capture or sending. Retries send that exact string to its original snapshot route, account and producer, including after an older writer changes the JSON queue. A valid ACK moves the body to retained receipt storage in the same database transaction. Receipt replay can finish interrupted JSON cleanup without sending again; a missing or malformed receipt never counts as an ACK. Corrections and revocations with preserved request membership replace earlier allocations. When all requests move to another verified repository in the same account, an empty higher-revision snapshot withdraws the old group. The old membership remains protected while that withdrawal is pending, including after opt-out and restart. Missing source evidence alone cannot trigger that withdrawal. An older ACK or retry cannot mutate a newer live body. Restarting resumes durable state instead of adding the same charges again.

The existing reconciliation worker runs reporting after local cost lookup; a proxy lookup failure does not prevent direct usage reporting. Capture and each transport have bounded five-second passes. Event batches drain until no progress, an error, cancellation, or the pass deadline, rather than stopping at three sends. Each event batch holds at most 100 events. The worker translates only the works whose records changed since their last translation, one group of works sharing a PR or link at a time, and commits their events at most 100 requests or records per transaction, so a pass that runs out of time resumes where it stopped. Building a group's translation plan (reading its records, pricing them, looking up repository identities and building events) can take longer than one pass on a large group; it yields to the interface throughout, is limited to one minute, and runs once per round. The saved plan then commits under the five-second pass, resumes first in the next pass, and keeps resuming while records arrive; those records wait for the next round. A group still waiting for evidence or for a repository identity retries at most every five minutes unless new records arrive. Legacy pending uploads and completed receipts have separate indexed namespaces. Explicit `/pr-reporting on` resets scheduling through one resume marker. A pass without new records reads no history; a work's next record also refreshes its repository identity, unless a failed lookup for that repository is less than 30 seconds old. A request claim sent with a correction receipt keeps the allocation it was reported with until a newer receipt arrives, because the server takes no other allocation under the same receipt. A claim update the server would refuse leaves that request unresolved, and the rest of the pass still reports. Queued uploads can still drain when capture fails. Verification and upload reject redirects and cap response bodies at 64 KiB. Credentials and endpoint are checked after awaited operations and before dispatch. Opt-out from another process cancels an active upload through state-file stat polling; each upload also rereads consent before dispatch.

Repository lookups get their own five-second window while a translation plan is built. A found identity is kept for a day, and so is a repository without a GitHub or GitLab identity. Other failed lookups wait at least 30 seconds before retry. Unchecked repositories go first, and each pass reserves time to queue the repositories it already knows. A slow or unavailable provider does not discard that progress.

Failed attempts retain their payload and retry time. Event failures retain their local error with the batch until a matching acknowledgement; older retry notes without an error show a generic failure. Legacy snapshots also use their repository's five-minute window. Transient and rejection backoff applies to both transports; structured quota handling below belongs to the legacy snapshot route:

- Transient: timeouts, network errors, HTTP 408, 5xx and HTTP 429 without a limit detail. A `Retry-After` is honored between 30 seconds and six hours. Without one, the wait doubles from 30 seconds to 30 minutes with ±20% jitter.
- Rejection that retrying cannot fix, such as HTTP 404 from a backend without this endpoint: one hour, doubling to six hours, with ±20% jitter. HTTP 403 means the API key may not upload; `/pr-reporting status` says that an Owner or Member role is needed.
- Body too large: HTTP 413, or a snapshot-scope `PR_COST_LIMIT` on bytes. The rejected legacy snapshot body is trimmed with the same trimming order and replaced (its revision unchanged, `historyComplete: false`, `trimmedRequests` accumulating), so the next pass retries a smaller body instead of resending the identical one forever. A 429's stated byte cap is the trim target; a bare 413 halves. Halving stops at a floor of 16 requests or 64 KiB; a body already there defers like any other rejection and bumps the `frozen-413-floor` diagnostic.
- Server limit: HTTP 429 whose JSON body carries a `google.rpc.ErrorInfo` with reason `PR_COST_LIMIT` and domain `ai-optimizer`. It is quota, not an outage: the next try waits six hours with ±20% jitter. Only the validated scope, limit name and integer `current`/`maximum` are saved; response text never is. What happens depends on the scope:
  - `snapshot`: Kimchi learns a smaller cap for that dimension (`requests`, `pullRequests` or `bytes`) and trims later snapshots to it for a week. The cap is the smaller of the server's `current` scaled onto Kimchi's own measure and Kimchi's measure minus the server's overflow (`current` − `maximum`), so one rejection is enough whether the server measured the upload differently or counted records besides it. A limit trimming cannot meet, such as `billingIds` or `windowedPullRequests`, only waits.
  - `producer`: that repository is skipped until the retry; other repositories keep uploading.
  - `contributor` or `organization`: every repository of the account pauses. Empty withdrawal snapshots still go out, because they free space. One notice per pause says `PR cost reporting paused for this organization: limit reached. Ask an admin to free space or wait.` (or `for your account in this organization` for a contributor limit). An accepted upload that adds claims ends the pause.
  - Any other scope waits on that repository alone. The server's `frozen` limits bound its queries and never reject an upload.

The reason appears in `/pr-reporting status` until an upload is accepted. An unavailable or older backend therefore leaves a visible pending report. Nothing is sent to a different account to clear that queue.

Uploads match the server's per-snapshot limits: 32,000 requests, 250 PRs and 8 MiB of JSON, measured with the longest envelope a later revision can have. A request with more than 8 billing IDs, the server's per-request limit, is sent without IDs; the server then finds its bills by the request's exact tag. A larger inventory is trimmed rather than held. Kimchi leaves out the oldest unlinked and candidate-less unknown requests first, then the requests of finished PRs, earliest finish first, and the oldest requests of open PRs only after everything else. The PR limit is met by removing whole PRs, finished ones first. A PR left without requests is removed rather than listed in `windowedPullRequestIds`, because the server would restore its earlier claims into the same snapshot. Correction receipts are never left out. If they alone exceed the limits, the snapshot is held and `/pr-reporting status` says so. A trimmed snapshot sets `historyComplete: false` and `trimmedRequests`, and each repository shows one notice, for example `PR costs for owner/repo are partially reported: limit reached. See /pr-reporting status.` The local queue is bounded to 24 MiB, and each repository key's pending frozen bodies to 64 MiB in total: past that, the oldest non-held bodies are dropped and the `frozen-queue-capped` diagnostic is bumped, so one undeliverable repository cannot grow its backlog without limit. A body another process replaces or drops mid-upload settles as transferred ownership instead of an error. No request, session, PR or user IDs are added to metric labels.

## Legacy upload window and saved totals

The client sends each request from the last 32 days and each request that may belong to an open PR. A merged or closed PR stays in uploads with all its contributing requests for 32 days plus two days of clock-skew grace after its provider-reported finish time. Older requests of a long-lived work stay out, so snapshots stay small. A correction receipt is sent only while the server can still apply it, until five minutes before the PR's details expire at day 90. Missing finish metadata keeps the work eligible. The local source inventory distinguishes requests deliberately left outside this window from records that went missing; missing evidence still holds an affected upload.

The client names intentionally omitted finished PRs in `windowedPullRequestIds`. The server keeps those PRs and their claims, including when its clock has not reached day 32 yet. Omitting a PR without naming it withdraws its uploaded claims; it does not silently change an already frozen assignment.

At day 32 the server saves a frozen subtotal. It keeps detailed claims for 90 days after merge or close, then keeps only the small report. Frozen reports do not expire, and their original freeze date never changes. Missing prices and disputed ownership stay incomplete. Expiring one PR's details does not mark the rest of the repository's recorded history incomplete.

Until day 90, an explicit `/work link`, `/work unlink` or verified producer confirmation can correct frozen ownership. The server saves the changed total before acknowledging an accepted correction and records `correctedAt`; `frozenAt` stays unchanged. Replayed corrections and ordinary uploads cannot move frozen costs. The dashboard shows both dates.

For attempts without billing IDs, the server checks the exact request tag. A complete empty lookup settles the attempt at $0 once it is 24 hours old. Missing and zero prices are checked again about once a day after freezing, until day 90, so late bills can still count. The saved check time survives server restarts. Failed lookups preserve the last verified price and cannot settle an attempt. After day 90 the saved total and any missing prices remain as they are.

```mermaid
flowchart TD
    Update[Update for a finished PR] --> Age{Before day 90?}
    Age -- No --> Final[Keep saved total and freeze date]
    Age -- Yes --> Change{What changed?}
    Change -- Explicit correction --> Correct[Update ownership and total; save correction date]
    Change -- Late bill --> Price[Refresh price when daily check is due]
    Change -- Named window omission --> Keep[Keep saved claims and total]
    Change -- Ordinary or stale upload --> Preserve[Keep frozen ownership]
    Correct --> Dates[Keep original freeze date]
    Price --> Dates
```

The backend also caps what each producer, contributor and organization stores: 32 repositories per installation; 64 repository snapshots, 32 MiB, 128,000 requests, 1,000 PRs and 128,000 billing IDs per contributor; and organization totals that grow with the number of contributors. An upload that would cross one is rejected with that scope's limit, and existing reports stay readable.

## Health metrics

The existing telemetry setting controls these metrics separately from `/pr-reporting`. They use the normal telemetry flush; there is no extra history scan or model call.

- `kimchi.pr_cost.matching.count` counts one final outcome per input: `explicit`, `inferred`, `session`, `unknown`, `limited` (too much history to compare) or `failed`.
- `kimchi.pr_cost.delivery.count` counts delivery attempts, including account verification: `success`, `failed` or `canceled`.
- `kimchi.pr_cost.pricing.unpriced` records the unpriced request count from the latest local cost report.
- `kimchi.pr_cost.queue.depth` records legacy repository snapshots waiting for acknowledgement, including zero after the queue clears. It is not the event outbox depth; use `/pr-reporting status` for that.
- `kimchi.pr_cost.snapshot.requests` and `kimchi.pr_cost.snapshot.bytes` describe legacy snapshot capture, not current event batches.
- `kimchi.pr_cost.reconciliation.age` records seconds since the worker last started a scan. It measures liveness, not lookup success.

Only `client=pi` and the fixed outcome appear as labels. The metrics add no session, user, work, request, repository or PR identifiers. Turning telemetry off drops buffered health counts and stops retries; turning it back on starts a new counter stream. An already dispatched request cannot be recalled.

`kimchi config telemetry off` changes a local consent version in the config file. A quick `off` then `on` from another terminal also discards older health batches, even when the running session did not check settings while telemetry was off. This version stays local and is not sent as a metric label.

Counters are cumulative within their OTLP start time; gauges describe the latest observed state and can decrease. Repeated exports must keep the latest value for that stream. Backend health queries use raw samples rather than session-based productivity rollups. These metrics help find missing prices and stuck delivery; they do not establish matching accuracy or change any PR total.

## Validation scope

Colocated tests cover fork target IDs, legacy refresh, source validation, exact billing IDs, privacy, missing prices, inferred and cross-repository allocation, consent, account changes, replacement revisions, restart, late acknowledgements, retries, the upload window and its urgent changes, trimming, server limits, sessions that never upload, response limits and shutdown. HTTP tests use local fixtures; they do not establish that a shared backend deployment is available.

## Journal problem notes

Importing a legacy journal records parse problems in `journal-coverage` notes; a pass that re-reads them reports history as incomplete, so `historyComplete` stays false while any problem is saved. A mutated prefix no longer marks a healthy journal incomplete by itself: every line is re-imported from the start and earlier generations' records stay in the store, so only lines that fail to parse do. A journal that already carried problems keeps them through a rewrite, because a rewrite can hide the correction or producer evidence behind them. A journal with saved problems is re-read from the start once per process, continuing across passes until the whole file has been re-read; when the re-read reaches the end without a new problem, the saved note is retired. A journal emptied or truncated to nothing retires both its coverage and tail notes instead of wedging capture forever.
