# ACP side chat (`/btw`)

ACP clients render their own side-chat surface. The harness owns the child
session, the main-session context snapshot, read-only tools, transcript
persistence, and wrap/send-to-main. The main session continues independently.

Side chat is always available; no resource override is required. A client
that never calls a side-chat method receives no `side_chat_update`
notifications and no new main-turn or replay behavior.

## Capability advertisement

These methods are advertised as `true` under
`agentCapabilities._meta["kimchi.dev"]` at initialize:

```
side_chat_open, side_chat_prompt, side_chat_wrap, side_chat_send_to_main,
side_chat_close, side_chat_history, side_chat_resume
```

`side_chat_update` is an extension notification, not an advertised method.
Its envelope carries `{ sessionId, sideChatId, update }`.

## Inbound methods

All methods are session-scoped. `sessionId` must identify a live root ACP
session owned by this connection.

### `_kimchi.dev/side_chat_open`

```jsonc
// params
{ "sessionId": "…", "question?": "…", "quote?": "…" }
// result
{
  "id": "…",
  "title": "New side chat",
  "contextLength": 7,
  "thread": [],
  "mode": "chat",
  "working": false,
  "closed": false,
  "outcome": null
}
```

Branches from the main session's current leaf. `contextLength` is the number
of inherited main-session messages. `question` prompts immediately; `quote`
seeds quoted input for clients that support selections. Calling open for an
active chat returns its current snapshot. While reviewing a wrap, `mode` is
`"review"` and the settled `draft` is included.

### `_kimchi.dev/side_chat_prompt`

```jsonc
// params: text is a question, not a slash command
{ "sessionId": "…", "text": "question" }
// result
{ "status": "started" }
```

Returns `{ "status": "queued" }` when the previous answer is still streaming.
The answer arrives through `side_chat_update`. Calling prompt without an open
chat fails with `-32600`.

### `_kimchi.dev/side_chat_wrap`

```jsonc
{ "sessionId": "…", "extra?": "keep it short" }
// result
{ "draft": "…" }
```

Drafts a steering message in a separate tool-less session that sees only the
side thread. An empty draft means there was nothing to wrap or the draft was
aborted. A non-empty draft enters `review` mode; the client can edit it before
calling send-to-main.

### `_kimchi.dev/side_chat_send_to_main`

```jsonc
{ "sessionId": "…", "text": "final draft" }
// result {}
```

Steers the main session while it runs or injects a user message while idle.
The side chat closes with outcome `"sent"`. The main user message and answer
arrive through the ordinary ACP session updates, not the side-chat stream.

### `_kimchi.dev/side_chat_close`

```jsonc
{ "sessionId": "…" }
// result {}
```

Persists and closes the active chat with outcome `"closed"`.

### `_kimchi.dev/side_chat_history`

```jsonc
{ "sessionId": "…" }
// result
{
  "chats": [{
    "id": "…",
    "title": "…",
    "label": "…",
    "questions": 2,
    "outcome": "sent",
    "startedAt": 0,
    "updatedAt": 0
  }]
}
```

Returns this session's records newest first. `outcome` is `null` while a chat
is unfinished. `label` matches the TUI history text.

### `_kimchi.dev/side_chat_resume`

```jsonc
{ "sessionId": "…", "sideChatId": "…" }
// result: the same snapshot shape as side_chat_open
```

Reopens a recorded chat and replays its stored side thread. An unknown ID
fails with `-32602`. Resuming a just-closed chat returns `closed: false` and
accepts prompts again.

## `_kimchi.dev/side_chat_update`

| `update.type` | Payload | Meaning |
|---|---|---|
| `opened` | `{ snapshot }` | A chat opened, or a subscriber received the current snapshot. |
| `user_message` | `{ text }` | A question landed in the side thread. |
| `assistant_delta` | `{ text }` | Cumulative assistant text; replace the current draft. |
| `assistant_message` | `{ text, stopReason? }` | The assistant answer settled. |
| `notice` | `{ text, transient? }` | Origin, resume, status, or informational text. |
| `error` | `{ text }` | The side turn failed or was aborted. |
| `working` | `{ working }` | Side agent or wrap activity changed. |
| `titled` | `{ title }` | The first question named the chat. |
| `wrap_draft` | `{ text, final }` | A wrap draft streamed; `final: true` marks the reviewable result. |
| `closed` | `{ outcome? }` | The chat closed with `"sent"` or `"closed"`. |

Late subscribers receive one `opened` snapshot with the thread so far. A
review snapshot also replays its final wrap draft. Subscribers joining after
close receive `closed`.

## `/btw` in ACP sessions

`/btw <question>`, `/btw close`, and `/btw history` work in ACP. Open and
close use the same bridge as the methods. History emits a plain-text notice;
resume and wrap review use the explicit methods.

## Implementation map

- `src/extensions/side-chat/controller.ts`: shared TUI/ACP lifecycle and
  persistence behind `SideChatSink`.
- `src/extensions/side-chat/acp-bridge.ts`: snapshots and update fan-out.
- `src/extensions/side-chat/registry.ts`: session-ID to bridge registration.
- `src/modes/acp/ext-methods/side-chat.ts`: validation and method adapters.
- `src/modes/acp/server.ts`: connection-checked forwarding through
  `emitExtNotification`.
