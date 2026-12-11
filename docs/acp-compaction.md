# ACP compaction wire contract

How context compaction is driven, tracked, and reflected over the ACP wire —
the `_kimchi.dev/compact` and `_kimchi.dev/compact_abort` ext methods, native
ACP v1 compaction updates, the `agent_activity` lifecycle notifications, and
the post-compaction `usage_update` refresh. Native lifecycle and summary
updates require the client's `session.compaction: {}` capability. Clients that
omit it retain the previous behavior: custom activity notifications and usage
refreshes, with no native compaction updates or replay rows.

## Driving compaction: `_kimchi.dev/compact`

ACP has no native client→agent compaction request (the upstream Session
Compaction RFD only covers agent→client status), so the affordance lives in
kimchi's own `_kimchi.dev` ext namespace — a vendor method of our own design,
shaped after what Zed asks external agents to expose (free-text instructions,
a force flag, a compaction-abort counterpart); Zed itself does not know this
method.

Request: `{ sessionId, instructions?, force? }`. `instructions` is free-text
guidance for the summary; `force` bypasses the token threshold (matching Zed's
native `/compact`), mapping one-to-one onto `AgentSession.compact(
customInstructions, force)`.

The method rejects with `invalid_params` when a prompt turn is active —
compact before or after a turn, never during it.

Response terminal statuses:

| status      | when                                                                 |
| ----------- | -------------------------------------------------------------------- |
| `completed` | compaction committed; carries `summary`, `tokensBefore`, `firstKeptEntryId` |
| `cancelled` | `_kimchi.dev/compact_abort` fired; resolves (not errors) with the cancellation message |
| `failed`    | routine no-ops and expected failures ("Nothing to compact", "Already compacted", …) with the message in `error` |

Anything else propagates as a JSON-RPC internal error.

`_kimchi.dev/compact_abort` cancels a compaction in flight. It is safe to
call while the terminal notification is still in flight: the `cancelled`
response and the aborted `compaction_end` activity are ordered independently,
so clients should treat them as two views of the same outcome, not wait for
both.

## Invoking compaction: the `/compact` command

Prompt-driving clients (JetBrains Air, Zed) discover the manual compaction
affordance as an advertised ACP command: `/compact` in `availableCommands`
(the ACP Slash Commands contract). The command arrives as an ordinary
`session/prompt` whose first text block starts with `/compact` — optionally
followed by free-text instructions for the summary, mapping onto the same
`instructions` parameter as the ext method. The name must be followed by
whitespace or the end of the block, so `/compactfoo` is an ordinary prompt.

The prompt is handled locally: it never reaches the model and creates no
turn. There is no live `user_message_chunk` echo — commands arrive as
regular user messages, which clients render when the prompt is sent. To keep
the invocation from vanishing on session reload (the runtime records only
the summary, not the command text), the raw prompt text is persisted as a
metadata-only custom session entry (`type: "custom"`, customType
`compact-command`) BEFORE the compaction runs — so even an aborted or failed
compaction leaves its mark — and session/load replay re-emits it as a
`user_message_chunk`, positioned where the command was issued. The entry
never enters model context (same pattern as the bash-background settle
rows).

The command runs the same handler as `_kimchi.dev/compact` — so progress
streams through the `agent_activity` notifications and the usage gauge
refreshes via the same `compaction_end` event — and the terminal outcome is
reported as an `agent_message_chunk` (live-only, not persisted): a one-line
status on success ("Context compacted from N tokens.") or the
cancelled/failed outcome. The full summary is deliberately NOT printed —
mirroring the TUI's collapsed-by-default `[compaction]` row; ACP chat
surfaces have no expand affordance — but stays available programmatically
in the `_kimchi.dev/compact` ext-method response, through native compaction
summary updates for capable clients, and in the runtime's compaction entry.
The PromptResponse carries `stopReason: "end_turn"` for
`completed`/`failed`, or `cancelled` when the compaction was aborted.

## Native lifecycle: `compaction_update` and `compaction_summary_chunk`

When `initialize` advertises `clientCapabilities.session.compaction: {}`, every
manual or automatic compaction also becomes one ID-addressed ACP v1 timeline
entity. `compaction_start` emits `compaction_update` with `status:
"in_progress"`. `compaction_end` emits the terminal `completed`, `failed`, or
`cancelled` status; failures include the human-readable `errorMessage` when pi
provides one. A successful result emits one `compaction_summary_chunk`
containing the complete retained summary before its `completed` update. Pi does
not expose incremental summary deltas, so Kimchi deliberately does not invent
smaller chunks.

The ACP-owned ID is unique within the session and stable across `session/load`.
Start and terminal facts are persisted before emission as metadata-only
`acp-compaction-lifecycle` custom entries; terminal success rows reference Pi's
compaction entry rather than duplicating its summary. Replay emits the same
update/chunk sequence and ID. Compaction entries written before native support
(or while the capability was absent) replay as a completed entity with a
summary chunk, using an ID derived from the persisted entry ID. No lifecycle
custom entries are written for clients without the capability.

Replay reconciles an interrupted lifecycle that has a start row but no terminal
row. If Pi's compaction entry was committed directly after the start, replay
recovers `completed` with that summary under the original ACP ID and does not
also create a legacy entity. Otherwise an orphan with no live active owner is
closed as `cancelled`; a compaction still active in the current process remains
`in_progress`.

## Legacy lifecycle: `_kimchi.dev/agent_activity`

The session's messages don't change until the summary commits. Independent of
native capability support, progress also rides the `agent_activity` ext
notification, forwarded verbatim from pi session events:

| `kind`                         | fires when                                    | notable fields |
| ------------------------------ | --------------------------------------------- | -------------- |
| `compaction_start`             | compaction begins                             | `reason`: `manual` \| `threshold` \| `overflow` |
| `compaction_end`               | compaction settles, any outcome               | `reason`, `result`, `aborted`, `willRetry`, `errorMessage?` |
| `summarization_retry_*`        | the summary LLM call is retried               | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |

Outcome discrimination on `compaction_end`: **success ⇔ `result` is present**.
Every cancel (client abort, extension cancel) and every failure — including
overflow recovery exhausted after its one compact-and-retry attempt — carries
`result: undefined`. `errorMessage` is *not* a discriminator: aborted events
carry none either. `willRetry: true` can accompany a *successful* compaction;
it flags turn continuation after overflow recovery, not failure.

## Value refresh: `usage_update` after success

A successful compaction rebuilds the context, so the client's context-usage
gauge is stale the moment `compaction_end` lands — and `getContextUsage()`
reports `tokens: null` until an LLM responds *after* the new compaction
boundary (the pre-boundary usage would misreport the pre-compaction size).
Waiting for the next turn would leave the stale number up, reading as
"compaction did nothing."

So on **every successful compaction** — manual or automatic (`threshold`,
`overflow`), in-turn or out — the server emits a `session/update`:

```json
{
  "sessionUpdate": "usage_update",
  "used": 40000,
  "size": 200000
}
```

Semantics:

- **Value**: pi's own post-compaction estimate
  (`CompactionResult.estimatedTokensAfter`, a chars/4 heuristic over the
  summary plus kept entries — the same number pi's compaction threshold
  logic consumes). If a pi build ever omits the field, the server recomputes
  the identical fold over the rebuilt message list, so a success emits
  whenever the context window is known — and that guard is unreachable for a
  compaction that actually succeeded, since both pi compaction paths require
  a model. `used: 0` can only appear when the context is genuinely empty.
- **Precision**: the estimate overstates somewhat; the next assistant
  response's `message_end` emits the usual usage-anchored `usage_update`,
  which supersedes it (clients apply last-wins).
- **No `_meta`**: the `_meta` piggyback on turn-flow `usage_update`s carries
  cumulative turn usage; compaction may run with no turn at all, so this
  emission is bare.
- **Ordering**: the refresh lands after the `compaction_end` activity
  notification, so clients process lifecycle-end before the new count.
- **Silence on cancel/failure**: the context did not change, so nothing is
  emitted — the pre-compaction number remains correct.

## Where it lives

- Ext methods: `src/modes/acp/ext-methods/compact.ts`, `compact-abort.ts`
- Command advertisement + dispatch: `src/modes/acp/commands.ts`
  (`tryParseCompactCommand`, `COMPACT_COMMAND_ENTRY_TYPE`),
  `src/modes/acp/server.ts` (`runCompactCommand`, `replayTranscript`)
- Activity forwarding: `src/modes/acp/activity-updates.ts`
- Native lifecycle persistence, emission + replay: `src/modes/acp/compaction-updates.ts`
- Capability detection: `getClientSupportsCompaction` in `src/modes/acp/capabilities.ts`
- Live dispatch + value refresh: `src/modes/acp/server.ts`
  (`onSessionEvent`, `emitPostCompactionUsage`); replay integration:
  `src/modes/acp/transcript-replay.ts`
- Unit tests: `src/modes/acp/compaction-updates.test.ts`,
  `src/modes/acp/server.test.ts` ("KimchiAcpAgent post-compaction
  usage_update", "compact command"); e2e: `tests/e2e/acp/compaction.test.ts`
