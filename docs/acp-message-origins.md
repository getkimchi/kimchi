# ACP harness-message origins

ACP v1 has no native field that distinguishes harness-injected transcript
messages from human input. Kimchi exposes that distinction through namespaced
message metadata so clients such as Studio can hide or specially render
automatic reminders without parsing their text.

This is an own-design v1 extension with no corresponding ACP RFD. It follows
the protocol's `_meta` extension mechanism and Kimchi's capability-gating
rules in [ACP wire compatibility](./acp-compat.md).

## Negotiation

The agent advertises `messageOrigins: true` under
`agentCapabilities._meta["kimchi.dev"]`. A client opts in by echoing the same
boolean during initialization:

```json
{
  "clientCapabilities": {
    "_meta": {
      "kimchi.dev": {
        "messageOrigins": true
      }
    }
  }
}
```

A client that omits the flag, sets it to `false`, or supplies a non-boolean
value receives the legacy updates unchanged: no origin metadata is added.

## Message metadata

When enabled, a fully wrapped `<system-reminder>...</system-reminder>` message
carries:

```json
{
  "_meta": {
    "kimchi.dev": {
      "messageSource": "harness"
    }
  }
}
```

The content remains unchanged, including its reminder wrapper. Clients that
want a clean presentation can use the marker to suppress the entire message
or unwrap and restyle it.

`messageSource` is an enum rather than a negative `userInjected: false` flag.
Its absence means unknown or unannotated, **not** affirmative human
authorship. Currently the only emitted value is `"harness"`; other origins may
be added without redefining that meaning.

## Surfaces and replay

The marker applies consistently to:

- live and recovered subagent `session_message` upserts;
- their `session_message_chunk` content updates, including child-only queue
  steers and parent/child initial or resumed tasks;
- ordinary live `user_message_chunk` queue echoes; and
- replayed `user_message_chunk` entries in either parent or child histories.

Directed-message upserts and chunks are all marked. In particular, the empty
child upsert carries the same provenance as its following chunks, so a client
does not need to wait for content before classifying the message.

Replay preserves the same classification as live delivery. The underlying
newline-delimited transcript is unchanged: provenance is computed when the
recorded message is projected onto ACP. Currently that classification uses
the existing `isHarnessSteer` full-wrapper convention, since Pi's
`session.steer(string)` does not persist a separate structured origin field.
