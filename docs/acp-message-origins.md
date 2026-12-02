# ACP harness-message origins

`messageSource` lets clients distinguish harness-injected reminders from other
transcript messages. ACP v1 has no native field or RFD for message provenance,
so Kimchi uses its `_meta["kimchi.dev"]` namespace.

See [ACP wire compatibility](./acp-compat.md) for the opt-in rules.

## Negotiation

The agent advertises `messageOrigins: true` in
`agentCapabilities._meta["kimchi.dev"]`. The client opts in during
initialization:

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

Without this exact boolean value, updates are unchanged and carry no origin
metadata.

## Message metadata

For opted-in clients, a fully wrapped
`<system-reminder>...</system-reminder>` message carries:

```json
{
  "_meta": {
    "kimchi.dev": {
      "messageSource": "harness"
    }
  }
}
```

Message content is unchanged. Absence of `messageSource` means unannotated; it
does not prove human authorship. `"harness"` is currently the only value.

## Projection paths

The marker covers:

- subagent `session_message` upserts and `session_message_chunk` updates;
- initial, resumed, and queued subagent messages;
- live root `user_message_chunk` queue echoes; and
- parent and child replayed `user_message_chunk` entries.

Directed-message upserts and chunks all carry the marker, including empty
child upserts. Live and replay paths use the same `isHarnessSteer` wrapper
check. The stored transcript is unchanged.
