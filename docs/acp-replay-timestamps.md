# ACP replay source timestamps

Historical message and tool-result times can be restored during `session/load`
through optional vendor metadata. This is replay decoration only: it does not
add a timestamp to every update or change session activity, turn lifecycle, or
ordinary live-turn delivery.

## Wire contract

Replayed ordinary user and assistant message chunks may carry:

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

A terminal completed or failed `tool_call_update` may instead carry
`resultCreatedAt` under the same `kimchi.dev` vendor object:

```json
{
  "sessionUpdate": "tool_call_update",
  "status": "completed",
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
append timestamp, replay receipt time, or the current time.

## Event semantics

- On a `user_message_chunk`, **`sourceTimestamp`** is the timestamp stored on
  the source user message.
- On an `agent_message_chunk`, **`sourceTimestamp`** is the assistant request
  start time stored on the source assistant message. Model attribution and the
  source timestamp occupy one `kimchi.dev` object; first-chunk attribution
  deduplication is unchanged.
- **`agent_thought_chunk` does not receive `sourceTimestamp`.** Neither an
  explicit thought block nor an ANSI-derived thought block has independent
  source-time evidence, so copying the enclosing assistant request start would
  invent a thought timestamp.
- On a terminal tool update, **`resultCreatedAt`** is the source
  `ToolResultMessage.timestamp`: result creation, not tool start and not an
  assertion about when the whole tool call completed. It is taken from the
  result selected for that update. A timeless background settle does not
  inherit the earlier handoff result's time, and an `in_progress` replay of a
  held call carries no result time. The internal source value is excluded from
  `rawOutput`, whose existing shape is unchanged.

Compact-command entries, directed messages, and other synthesized replay
notifications receive no time unless an ordinary source message supplies one.
There is no generic per-session or per-update timestamp.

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
identifiers, replay order, and turn behavior as before. A willing client may
read these Kimchi-specific fields without an initialize capability.

These are historical source-event times, not notification emission times and
not session activity times. There is no generic timestamp for each
notification or session update. The fields do not replace or alter ACP
`SessionInfo` `updatedAt` semantics, and their presence does not mean that work
occurred at replay time.
