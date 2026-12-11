# ACP source timestamps

ACP updates can carry the time a message or tool result was originally
created in Pi, both while streaming live and on `session/load` replay. Without
this, a client only knows when it received an update, and replayed history
collapses to load time.

## Wire contract

Two optional ISO 8601 fields under `_meta["kimchi.dev"]`:

- **`sourceTimestamp`** on `user_message_chunk` and `agent_message_chunk`.
  It shares the `kimchi.dev` object with model attribution:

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

| Update | Field | Meaning |
|---|---|---|
| User message chunk | `sourceTimestamp` | When the user message was created |
| Assistant message chunk | `sourceTimestamp` | When the assistant request started |
| Artifact chunk on a text block | `sourceTimestamp` | Same as its text block |
| Replayed completed/failed top-level tool call | `resultCreatedAt` | When the tool result was created |

No time is added to thought chunks, running or in-progress tools, background
handoffs and their later settles, nested `ctx.executeTool()` calls, initial
prompt echoes, compaction entries, or any other synthesized update.

Queued steer and follow-up echoes are held until their user message arrives,
then sent with its time. Pi emits both back to back, so the order a client sees
does not change.

## Why tool times are replay-only

Live, Kimchi sends a tool's completed/failed update at `tool_execution_end`,
but Pi creates the `ToolResultMessage` and its timestamp only afterwards. A
live client already knows when the tool finished, because that is when it
received the update. Replay is where that time is otherwise lost, so replay
reads the stored result's time and keeps it out of `rawOutput`.

For tools that ran in parallel, Pi creates every result only after the whole
batch finishes, so a replayed `resultCreatedAt` is the batch's end time.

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
replay ordering but not per-message times. They don't change `SessionInfo`
`updatedAt`.
