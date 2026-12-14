# ACP session titles

Kimchi exposes two ways to rename an ACP session. Both write the same
`session_info` entry to the session log, so the title shows up in the next
`session/list` refresh. Live renames also emit a `session_info_update`
notification; renaming a closed session emits no runtime notification and its
`session/set_title` response carries the stored title.

| Surface | Method | Client support |
| --- | --- | --- |
| Canonical ACP | `session/set_title` | Any client that reads `sessionCapabilities.title` at `initialize` |
| Kimchi extension | `_kimchi.dev/set_session_title` | Kimchi Studio and other clients that opt into `kimchi.dev` |

Spec: [ACP session titles](https://agentclientprotocol.com/protocol/v1/session-titles)

## The canonical method

`initialize` advertises the capability:

```json
{
  "agentCapabilities": {
    "sessionCapabilities": {
      "title": {}
    }
  }
}
```

An empty object means "supported". A client that does not see the capability
**MUST NOT** call the method.

The request takes the session id and the new title, and the response carries the
**stored** title — the value after Kimchi normalized it, which may differ from
what the client sent:

```json
{ "sessionId": "sess_abc123", "title": "Investigate OAuth timeout" }
```

```json
{ "title": "Investigate OAuth timeout" }
```

### Errors

| Situation | Code |
| --- | --- |
| Session does not exist | `-32002` (resource not found) |
| Title is not a string, is empty after normalization, or is over 256 characters | `-32602` (invalid params) |

### Renaming a session that is not running

The session does not have to be active on the connection — a client renames a
session it found through `session/list`. Kimchi handles both cases:

- **Live session** — the name is written through pi's `setSessionName`, which
  persists it and emits `session_info_changed`. The ACP server already surfaces
  that as a `session_info_update` notification, so every client showing the
  session sees the change.
- **Saved session** — there is no runtime, so a `session_info` entry is appended
  to the session's JSONL directly. The transcript is never rewritten: appending
  one line is the only write.

### Normalization

Titles are normalized before they are stored: newlines and runs of whitespace
collapse to single spaces, and the value is trimmed. The stored (normalized)
title is what the response carries and what clients should display.

### Generated titles

A title set through either method wins over an auto-generated one. Kimchi's
session-name extension skips captioning when a name already exists and
re-checks the stored name before applying a generated one, so a rename that
lands while a caption is in flight is not overwritten.

## The Kimchi extension

`_kimchi.dev/set_session_title` predates the canonical method and keeps its
original contract, so existing Kimchi clients see no change:

- Live sessions only — a saved session is not reachable through the extension.
- An empty response (`{}`), not `{ title }`.
- `-32602` (not `-32002`) for an unknown session.
- An empty title clears the name.

The canonical normalizer is not applied to the extension. The extension validates
the raw input length and passes the original title to Pi, preserving its legacy
whitespace and clearing behavior. The two contracts intentionally differ.

## Where the code lives

| Concern | File |
| --- | --- |
| Canonical normalization and the legacy extension handler | `src/modes/acp/set-title/extension.ts` |
| Appending a title to a saved session | `src/modes/acp/set-title/persisted.ts` |
| The canonical handler and capability advertisement | `src/modes/acp/server.ts` |
