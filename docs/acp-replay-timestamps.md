# ACP source timestamps

Optional vendor metadata carries Pi's source time for ordinary user/assistant
messages and tool results during `session/load` replay and live streaming.
These are source-event times, not notification receipt times. No timestamp is
added to every update, and unrelated replay behavior and session activity do
not change.

## Wire contract

Ordinary replayed and live user/assistant message chunks may carry:

```json
{
  "sessionUpdate": "agent_message_chunk",
  "content": { "type": "text", "text": "..." },
  "_meta": {
    "kimchi.dev": {
      "modelId": "kimchi-dev/glm-5.3",
      "requestedModelId": "kimchi-dev/auto",
      "sourceTimestamp": "2024-01-01T00:00:00.123Z"
    }
  }
}
```

A separate metadata-only `tool_call_update` carries `resultCreatedAt` under the
same `kimchi.dev` vendor object, after the terminal status:

```json
{
  "sessionUpdate": "tool_call_update",
  "toolCallId": "kt.bash.0",
  "_meta": {
    "piToolCallId": "tool-1",
    "kimchi.dev": { "resultCreatedAt": "2024-01-01T00:00:00.456Z" }
  }
}
```

Both values are ISO strings produced from the source message's numeric
epoch-millisecond `message.timestamp`. The epoch value `0` is valid and becomes
`1970-01-01T00:00:00.000Z`. The producer accepts only finite numbers accepted by
`Date`; missing values, other types, NaN, infinities, and out-of-range dates
leave the corresponding field absent. It never substitutes the JSONL entry's
append timestamp, replay/stream receipt time, a queue timestamp, or the current
time. Source times are composed by `kimchiDevMetaOf`, so model attribution,
`piToolCallId`, held-call state, and other metadata are preserved.

## Event semantics

- On a `user_message_chunk`, **`sourceTimestamp`** is the timestamp stored on
  the source user message.
- On an `agent_message_chunk`, **`sourceTimestamp`** is the assistant request
  start time stored on the source assistant message, including ordinary live
  deltas and final unstreamed text. Model attribution and the source timestamp
  occupy one `kimchi.dev` object; first-chunk attribution deduplication is
  unchanged, and late attribution corrections retain the source timestamp.
  Artifact chunks attached to a text block preserve that same timestamp and
  its model attribution together with their `type: "artifact"` marker.
- **`agent_thought_chunk` does not receive `sourceTimestamp`.** Neither an
  explicit thought block nor an ANSI-derived thought block has independent
  source-time evidence, so copying the enclosing assistant request start would
  invent a thought timestamp.
- On a live top-level call whose provider id identifies one active invocation,
  `tool_execution_end` immediately emits its one terminal completed/failed update
  without a result time. The matching source `ToolResultMessage` at `message_end`
  then emits one metadata-only patch carrying **`resultCreatedAt`**, its source
  `ToolResultMessage.timestamp`. Omission preserves the terminal content, status,
  raw input/output and ordinary fields.
- Overlapping invocations with the same provider id defer their terminal updates
  instead of guessing an ACP row. Pi publishes source results in assistant start
  order; Kimchi pairs the next source ordinal with a buffered raw execution result
  only when its tool name, content, and error outcome match, using details or full
  structural equality to disambiguate repeated content. Structurally cloned results
  match by value, and identical payloads are interchangeable. The correctly identified
  terminal and its actual source `ToolResultMessage.timestamp` are then emitted.
  A missing, mismatched, or conflicting association stays `in_progress` until the
  run boundary discards it; Kimchi does not invent an identity, status, or time.
- Progress with a repeated provider id is forwarded only for a sole active
  invocation or one unique prepared-args match. Indistinguishable partial output
  is suppressed rather than shown on another invocation's row. Background
  handoffs and late native-child links likewise wait for source correlation
  before using the correct ACP row; an already-exited deferred handoff settles
  from the process registry's retained snapshot. If no child identity is
  available, no sibling link is invented. Ordinary nested `ctx.executeTool()` calls have no
  standalone source result timestamp and remain immediate when their invocation
  is identifiable. A late native-child session link uses a separate content
  patch, never another status.
- A running call never gets a fabricated result time. A source-missing,
  incomplete, ambiguous, or interrupted live sequence has its source association drained at the applicable
  run, finalization, or failure boundary without another terminal status; closing clears
  pending associations. An unmatched result cannot satisfy a later call.
  Background handoffs and timeless custom settles do not supply or inherit a
  terminal result timestamp. Replay uses the selected stored result's timestamp,
  may coalesce it into the terminal update just as it already coalesces historical
  text rather than reproducing live updates byte-for-byte, and removes internal
  result-time bookkeeping before `rawOutput`.

Initial prompts have no synthetic live echo because the client already renders
them. Queued steering and follow-up projections wait for their corresponding
user source message and reuse its timestamp. Parent and native-child streams
pair with their own user, assistant, and result messages; generated directed
messages and updates without an actual source message still have no timestamp.

Compact-command entries and other synthesized replay notifications receive no
time unless an ordinary source message supplies one. There is no generic
per-session or per-update timestamp.


## Compatibility

`sourceTimestamp` and `resultCreatedAt` are Kimchi's own design, with no ACP
spec track. The [v2 Session Resume Replay
RFD](https://agentclientprotocol.com/rfds/v2/session-resume-replay) defines
resume cursors, replay ordering, and chunk reconstruction. The [v2 Metadata
Patches RFD](https://agentclientprotocol.com/rfds/v2/meta-patches) defines
metadata update semantics. Neither RFD nor the checked ACP schemas defines
standard per-message or per-tool-result source timestamp fields, so these
values are not interoperable standardized wire data.

Metadata Patches applies only to top-level `_meta` on the v2 upsert types it
lists: `tool_call_update`, `terminal_update`, `user_message`, `agent_message`,
`agent_thought`, `session_info_update`, `compaction_update`, `subagent_update`,
and `session_message`. It does not apply to arbitrary chunks, notification
params, content, or other nested objects. Under those upsert semantics, a
non-null `kimchi.dev` value replaces the previous value for that top-level key
as a whole; clients do not recursively merge its nested keys. Kimchi therefore
intentionally composes model attribution and `sourceTimestamp` into one
`kimchi.dev` object rather than dropping existing nested attribution keys.

These fields are not capability-gated. A client that ignores unknown `_meta`
sees the same typed updates, statuses, content, `rawInput` and `rawOutput`,
identifiers, ordering, and turn behavior as before. A willing client may read
these Kimchi-specific fields without an initialize capability. Ordinary live
user/assistant chunks, including final unstreamed text, attach `sourceTimestamp`
directly to their normal chunks. Only live tool-result delivery uses a later
metadata-only patch for `resultCreatedAt` after a terminal update; replay may
coalesce that metadata into its terminal update. Missing or invalid source times
skip the empty patch. Metadata-only patches add vendor fields without changing
ordinary terminal fields or adding another terminal status. There is no synthetic
echo for an initial prompt.

These are historical source-event times, not notification emission times and
not session activity times. There is no generic timestamp for each
notification or session update. The fields do not replace or alter ACP
`SessionInfo` `updatedAt` semantics, and their presence does not mean that work
occurred at replay time.
