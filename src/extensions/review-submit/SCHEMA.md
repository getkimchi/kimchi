# Review submit-tool schemas

The finding and summary schemas below are the current v1 producer contract. The reply context and ingest schemas are **provisional until the consumer-side reply implementation lands**. The submit tool intentionally does not inspect comment bodies or bot handles: the producer computes `is_ours` and `mentions_bot` before writing the context.

## Directory selection

`--review` is the only switch that enables review mode and its three submit tools. The other review flags parse without enabling that mode and have no side effects without it. `--review-writer` selects the writer (default `final`); `--review-writer-limit` sets the non-final finding limit to a decimal integer from 1 to 1000 (default 50; no sign, decimal point, exponent, or whitespace). Invalid values return structured `invalid_writer_limit` without writing output, and `final` always remains 50.

`--review-context-dir` and `--review-output-dir` select the directories read and written by the tools. Absolute values are used as-is and relative values resolve from the session's project directory (`ctx.cwd`). Without these flags the directories are `.kimchi/review-context` and `.kimchi/review-output` under the current project. There is no home-directory fallback. The platform supplies `--review --review-writer final --review-context-dir /home/sandbox/review-context --review-output-dir /home/sandbox/review-output` on every fresh and resumed invocation.

The examples below use `<review-context>` and `<review-output>` for the selected directories. With a default path, every component from the project directory through the selected directory is checked and created one level at a time; a symlink or non-directory component is never followed. With a flag-selected path, existing ancestors may be symlinks but the selected leaf and every newly created component must be real directories. Context paths are validated without creating anything: unavailable context leaves anchors unchecked and rejects replies as missing context. Output containment, atomic replacement, and per-writer locking apply in every case. `<review-output>/${writer}.lock.sqlite` is the lock database, kept at the root of `<review-output>`, outside `findings/`, `summary/`, and `replies/`.

Preventing a concurrent process from swapping an already validated component for a symlink before a later write is a non-goal. Such a process already has the same filesystem access as the agent, and Node has no openat-style no-follow traversal.

The `--review*` switches are intentionally omitted from `kimchi --help`; they remain valid for the platform's headless integration.

## `review-finding/v1`

Accepted findings append one compact JSON object per line to `<review-output>/findings/<writer>.jsonl`. A writer holds at most 50 findings, subject to the configured non-final writer limit, and all files remain within the shared 1 MiB limit.

Every candidate and final record contains:

- `schema_version`: exactly `"review-finding/v1"`.
- `id`: `<writer>-<seq>`.
- `writer`: the configured writer ID.
- `seq`: contiguous positive sequence, starting at 1.
- `created_at`: RFC 3339 UTC timestamp.
- `path`: repository-relative path, maximum 4 KiB in UTF-8, no NUL.
- `line`: new-side line number, a positive signed 32-bit integer validated against the applicable anchor map.
- `title`: required, 1..80 Unicode code points after trimming. A single plain line saying what is wrong; control characters and line separators are rejected.
- `description`: required, 1..250 Unicode code points after trimming. The impact: who is affected and how, for quick triage.
- `explanation`: required, 1..2000 Unicode code points after trimming. Reasoning and evidence, including relevant code paths. State what was run (commands, probes, tests) and the observed results, or state that the finding comes from reading code.
- `suggestion`: required, 1..500 Unicode code points after trimming. The concrete fix.
- `priority`: required, one of `P0`, `P1`, `P2`, `P3`, `P4`.
- `type`: required, one of `bug`, `security`, `reliability`, `performance`, `convention`, `test-gap`, `docs`, `design`.
- `origin`: optional `introduced`, `pre_existing`, or `unknown` from reconciliation triage. Records without triage omit it; null and empty values are invalid.
- `deferred`: optional literal `true` for a triaged deferred security, permission-control, or data-loss finding. Omit it otherwise; `false` and null are invalid, and `origin: pre_existing` takes precedence so the two are never emitted together.
- `derived_from`: optional array of at most 50 prior or merged finding IDs; each ID is non-empty and at most 256 UTF-8 bytes.

Priority means likely impact under the conditions that actually trigger it, not worst-case impact:

| Value | Meaning | Short example |
| --- | --- | --- |
| `P0` | An outage, security hole, or data loss that can happen in production. | A request can delete another tenant's data. |
| `P1` | A main feature is broken, or a likely bug is on the main path. | The normal export command rejects valid input. |
| `P2` | A minor feature is broken, or an edge-case bug exists. | Only an empty optional filename is mishandled. |
| `P3` | Only a demonstrated current defect, supported-path failure, or specifically named critical-path test risk. | Production cancellation still persists state, or a named security check lacks regression coverage. |
| `P4` | A concrete negligible-impact docs, test, or maintenance discrepancy. | An edge-path helper has a named low-impact coverage gap, or a guide names a retired option. |

P0–P3 findings require a contrary-evidence check against a real supported production caller and the base contract; missing-test claims require a recorded search outside the changed files. Hypothetical future hardening, fully covered current variants, and subjective style/component preferences are not P3. A low-impact observation is P4 only when it names a concrete discrepancy; otherwise it drops. A demonstrated current behaviour bug submitted as P4 promotes to P3. Test-gap and maintainability findings are P3 when they put security checks, data integrity, or the main user flow at risk, and P4 for minor/edge paths or cosmetic duplication. They are never above P3 without a demonstrated concrete bug, which becomes a bug finding. Claims about call behavior require checking the callee's real definition and citing its file:line in the explanation. Deliberate-behavior findings must identify the intent and its source, demonstrate concrete impact, propose an intent-preserving alternative, and use `design`; intent alone does not lower priority, but solely "looks unintended" arguments are dropped or P4 when no concrete impact remains.

Text lengths are measured in Unicode code points after trimming; UTF-8 bytes are not substituted. The stored fields are trimmed. Over-limit input is rejected with the field, maximum, and actual length so the caller can rewrite it. Description, explanation, and suggestion rejections request a fresh rewrite toward their drafting targets (200, 1600, and 400 code points respectively), not incremental trimming. A rejection's `errors` list aggregates all invalid finding text fields with their individual messages, limits, and actual lengths. The tools never truncate silently. Unknown fields, including the removed `severity` and finding-level `evidence`, are rejected. Stored submission reads and final serialization validate schema, matching writer/sequence/ID, timestamps, and all semantic fields.

Interim candidate checkpoints preserve submitted priorities. Only final wrap-up publication, including reused or recovered fallback, applies caps in code: `convention` and `docs` become `P4`, and `test-gap` becomes at most `P3`. No `priority_capped_from` metadata is emitted. Final ranking and coverage use capped priorities and remapped contiguous final IDs. Reconciliation may change `title` and `priority`; omitted fields copy from the first listed candidate. Its internal `verification` record carries the admission basis, contrary evidence, outside-diff test search, and concrete low-impact discrepancy used to enforce the P3/P4 rules before caps; this record is not added to `review-finding/v1`. Multi-candidate merged findings may additionally supply synthesized `description`, `explanation`, and `suggestion` text, subject to normal validation. Other semantic fields must exactly match one best-supported source candidate. The final writer copies `origin` and true `deferred` only from validated semantic triage; legacy-recovery and deterministic-fallback findings omit both.

## `review-summary/v1`

`<review-output>/summary/final.json` remains the review summary. Its optional structured `coverage` includes lens completion counts, candidate and final finding counts, `provenance_truncated_count`, and `findings_by_priority`, an object with nonnegative `P0` through `P4` counts whose sum equals `final_finding_count`. The panel summary body includes the same capped-priority counts.

The following optional fields coexist with `body`, which stays as its own backward-compatible fallback rather than duplicating or replacing producer prose:

- `reviewed`: 1–2 reader-facing sentences, maximum 350 UTF-8 bytes.
- `checks`: an object with `status` (`ran`, `partial`, `not_run`, `unknown`, `static`) and optional `reason` of at most 300 UTF-8 bytes. `ran` means every chosen scoped relevant command completed (pass or fail), `partial` means some chosen checks could not complete, `not_run` means execution was available but no checks ran, `unknown` means no relevant-test outcome was accepted before the review finished and makes no claim about whether tests ran, and `static` means repository code was not allowed to run. The CLI uses the same helper and clipped backtick-safe reason text for the same value.
- `relevant_tests_failed`: boolean from the orchestrator's structured `suite_outcome.relevant_failures`, not from failure prose. Missing old submissions default to false.
- `pre_existing` and `outside_scope`: arrays of at most 20 objects with required `title`, `path`, `line`, and `note` fields. Trimmed title, path, and note are respectively 1–80, 1–512, and 1–500 Unicode code points. Line is a positive signed 32-bit integer.
- `edge_cases`: an array of at most 20 strings, each 1–500 Unicode code points after trimming.
- `completion`: `reviewers_total`, `reviewers_finished`, `reviewers_failed`, and `time_limit_reached`. Reviewers are lenses. Counts reuse existing coverage; the deadline flag is set only when deadline reserve/setup cutoff is reached with unfinished reviewers, not for ordinary user cancellation.

Triage-list text is a single line with no NUL, control, or line-separator characters. Empty lists are omitted. The panel leaves unanchored or otherwise host-ineligible items in the unchanged body sections instead of emitting invalid structured entries, and never truncates text beyond the existing derived-note bounds. If present, `checks.status`, `relevant_tests_failed`, and `completion.time_limit_reached` must be booleans or the required enum values as appropriate; completion counts are nonnegative and may not exceed `reviewers_total`. Validator unknown fields remain rejected. Older readers ignore these optional fields, and older records without them remain valid. The shared v1 fixture includes each of these fields while retaining its original body.

## `review-comments/v1`

`<review-context>/comments.json` is one JSON object, never a raw array or an unversioned document:

- `schema_version`: required, exactly `"review-comments/v1"`.
- `threads`: required array. Every entry is an object with:
  - `thread_id`: required, non-empty string (maximum 256 UTF-8 bytes, no NUL).
  - `is_ours`: required boolean, computed by the producer.
  - `mentions_bot`: required boolean, computed by the producer.

Normal diff/general threads also carry nullable `path`, `line`, and `original_line` anchors, boolean or null `resolved` state, boolean `outdated` state, and `comments` entries with `author`, `role` (`reviewer`, `author`, `bot`, or `participant`), and untrusted `body` evidence. `resolved` may be absent or null in legacy context and is then treated as open; any other non-boolean value is invalid. Missing/deleted authors use `unknown`; system and empty notes are omitted. Newest threads come first. Within a capped thread the initial finding and latest replies are retained in chronological order so the author's answer survives. A non-empty top-level GitHub review body becomes a `provider-review:<id>` thread with `top_level:true` and null anchors. Locally fetched documents contain at most 100 threads, 50 comments per thread, 16 KiB per comment body, and 1 MiB overall.

Local provider history is read-only provenance: `is_ours` and `mentions_bot` are both false on every thread. Bodies do not override those fields, and this history cannot authorize replies. Existing host-supplied records retain their own values. These context fields are not aliases for the required scope fields and are not interpreted by `submit_reply`.

The whole document and every thread are validated before use. Missing, null, incorrectly typed, unversioned, or differently versioned input returns `invalid_context` and writes nothing. Replies are allowed only when `is_ours || mentions_bot`; `resolve` and `reopen` additionally require `is_ours`.

## `review-reply/v1`

Accepted replies append one compact JSON object per line to `<review-output>/replies/<writer>.jsonl`. Nothing is posted.

Fields:

- `schema_version`: exactly `"review-reply/v1"`.
- `id`: `<writer>-<seq>`.
- `writer`: the configured writer from `--review-writer` (default `final`).
- `seq`: contiguous positive sequence, starting at 1.
- `created_at`: RFC 3339 UTC timestamp.
- `thread_id`: the validated existing thread ID.
- `body`: non-empty string, maximum 64 KiB in UTF-8, no NUL.
- `action`: `resolve`, `reopen`, or `none`.
- `verdict`: optional for mention-only threads; required for our threads. One of `fixed`, `not_fixed`, `partially_fixed`, `no_longer_applicable`, `withdrawn`, `regressed`, or `unverified`.
- `evidence_kind`: optional for mention-only threads; required for our threads. One of `code_reference`, `existing_test`, `new_test`, or `none`.
- `evidence`: optional for mention-only threads; required (possibly empty) for our threads, maximum 16 KiB in UTF-8, no NUL.

Use `fixed` when the change fixes the finding, `no_longer_applicable` when code changes make the claim inapplicable, and `withdrawn` when rechecking code that still contains the cited behaviour disproves the original claim (a spurious finding). Use `not_fixed` when the finding remains reproducible, `partially_fixed` when only part is fixed, `regressed` when a previously fixed problem has returned, and `unverified` when available evidence cannot decide.

Actions must agree with the verdict:

| Verdict | Allowed actions |
| --- | --- |
| `fixed` | `resolve`, `none` |
| `not_fixed` | `none`, `reopen` |
| `partially_fixed` | `none`, `reopen` |
| `no_longer_applicable` | `resolve`, `none` |
| `withdrawn` | `resolve`, `none` |
| `regressed` | `none`, `reopen` |
| `unverified` | `none` |

The same verdict/action/evidence rules apply to optional verdicts on mention-only replies.

A `withdrawn` reply uses action `resolve` on an open own thread and action `none` on an already-resolved own thread or a mention-only thread. It always requires an `evidence_kind` other than `none` and non-empty evidence identifying the probe, test, or code path that disproves the earlier finding. Its body plainly states that the earlier finding is withdrawn and why, in one or two sentences.

For our threads, `resolve` is valid only when `resolved` is false, null, or absent, and `reopen` is valid only when `resolved` is true. A still-present finding on an open thread uses action `none`, not `reopen`. Reopening a resolved thread requires new evidence at the current head: an `evidence_kind` other than `none` and non-empty evidence such as a failing probe, test, or changed line. A thread we resolved as fixed or withdrawn must not be reopened on re-judgement alone.

A writer file holds at most 30 replies. Counting, sequence assignment, and append happen under the writer lock and survive process restarts.

The local tests include accepted in-scope replies, missing/invalid context, unknown and out-of-scope threads, forbidden actions, missing verification fields, exact artifact content, and a fresh process enforcing the 30-reply cap. The shared fixture supplies `comments.json`; its contract replay exercises an accepted reply after comparing the expected finding and summary artifacts, while exact reply-output sequences remain covered by local process tests.
