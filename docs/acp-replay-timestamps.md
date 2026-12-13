# ACP source timestamps

ACP updates can carry the time a message or tool result was originally
created in Pi. The main target is `session/load` replay: without it, replayed
history collapses to load time. Live streaming adds a time only where the
client can't know it on its own.

## Wire contract

Two optional ISO 8601 fields under `_meta["kimchi.dev"]`:

- **`sourceTimestamp`** on `user_message_chunk` and `agent_message_chunk`.
  It is sent together with model attribution, in the same `kimchi.dev` object,
  on a message's first chunk (and again if attribution is corrected):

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

- **`resultCreatedAt`** on replayed completed or failed top-level tool calls,
  on the terminal update itself:

  ```json
  {
    "sessionUpdate": "tool_call_update",
    "toolCallId": "kt.bash.0",
    "status": "completed",
    "_meta": {
      "piToolCallId": "tool-1",
      "kimchi.dev": { "resultCreatedAt": "2024-01-01T00:00:00.456Z" }
    }
  }
  ```

Both come from the source message's `timestamp` (epoch milliseconds). `0` is
valid. A missing or invalid value leaves the field out; Kimchi never substitutes
receipt time, load time, or the current time.

## What gets a time

| Update | Field | Meaning | Live | Replay |
|---|---|---|---|---|
| Assistant message, first chunk | `sourceTimestamp` | When the assistant request started | yes | yes |
| Artifact chunk on a text block | `sourceTimestamp` | Same as its text block | yes | yes |
| User message | `sourceTimestamp` | When the user message was created | no | yes |
| Completed/failed top-level tool call | `resultCreatedAt` | When the tool result was created | no | yes |

No time is added to thought chunks, running or in-progress tools, background
handoffs and their later settles, nested `ctx.executeTool()` calls, compaction
entries, or any other synthesized update.

## Why some times are replay-only

A live client already knows these times, because it saw the event happen:

- **User messages:** the client sent them. Pi stamps a queued steer or
  follow-up when it is submitted, so its live echo would carry the client's own
  submit time. Echoes are sent as soon as Pi consumes the queue entry.
- **Tool results:** the client received the completed/failed update when the
  tool finished. Pi also creates the `ToolResultMessage` timestamp only after
  that update goes out, so it could only be sent in a second update.

An assistant's request start time is different: the first chunk arrives only
after the model starts responding, so the client can't infer it.

On replay, the stored result time is kept out of `rawOutput`. For tools that ran
in parallel, Pi creates every result only after the whole batch finishes, so a
replayed `resultCreatedAt` is the batch's end time.

## Compatibility

These fields need no capability opt-in. A client that ignores
`_meta["kimchi.dev"]` sees the same content, ids, statuses, raw input/output,
ordering and turn lifecycle as before; no new updates are sent.

Kimchi keeps model attribution and `sourceTimestamp` in one `kimchi.dev` object.
Under ACP v2 [Metadata Patches](https://agentclientprotocol.com/rfds/v2/meta-patches),
a `kimchi.dev` value replaces the previous one as a whole, so splitting them
would drop attribution.

These are Kimchi-specific fields. No ACP spec or RFD standardizes source
timestamps; [Session Resume
Replay](https://agentclientprotocol.com/rfds/v2/session-resume-replay) covers
replay ordering but not per-message times. The open proposal
[agentclientprotocol#2364](https://github.com/orgs/agentclientprotocol/discussions/2364)
suggests the same shape: a time on replayed messages, and live only on a
message's first update. They don't change `SessionInfo` `updatedAt`.
