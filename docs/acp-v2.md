# ACP v2 (draft) alongside v1

`kimchi --mode acp` serves ACP v1 and the draft ACP v2 on the same stdio
transport. There is no flag: the client's `initialize.protocolVersion` picks the
version for the connection.

| Client requests | Connection speaks | Implementation |
|---|---|---|
| `1` | v1, unchanged | `KimchiAcpAgent` (`src/modes/acp/server.ts`) |
| `2` or newer | v2 | `KimchiAcpV2Agent` (`src/modes/acp/v2/agent.ts`) over the same core |

Negotiation, repeated `initialize`, and `-32022` handling are the SDK's
`agentProtocolRouter`, wired in `connectAcpProtocols`. The v2 adapter imports from
`@agentclientprotocol/sdk/experimental/v2/unstable` (the stable entry has no fork or
subagent schema). v2 is a draft (schema `v2.0.0-beta.6` in SDK 2.14.0); expect churn when
the SDK is bumped.

Spec: [Migrating from v1](https://agentclientprotocol.com/protocol/v2/migration).

## Shape

The v2 adapter owns everything whose semantics changed and delegates the work
itself to a per-connection `KimchiAcpAgent`. The core keeps speaking v1 to a
context shim:

- **Outbound updates** go through `V2UpdateTranslator` (`v2/translate.ts`), a
  per-variant projection: chunks get a required `messageId`, `tool_call` becomes a
  creating `tool_call_update`, whole-file v1 diffs become `changes[]` plus a
  `git_patch`, `plan` becomes `plan_update` (`planId: "km.plan"`), commands and
  config options gain their discriminators and id renames, v1-only variants
  (`current_mode_update`, …) are dropped.
- **Outbound requests**: `session/request_permission` gets a `title` and a
  `tool_call` subject; elicitation drops string `pattern`.
- **Turn lifecycle is not translated.** The adapter implements it (below), fed by
  an `AcpCoreObserver` hook the core calls when pi inserts a user message. v1
  connections install no observer.

## Prompt lifecycle

1. `session/prompt` is queued per session (FIFO). v2 never rejects a prompt
   because work is active; it is held until the previous one finishes.
2. Starting it reports `state_update: running`.
3. When pi inserts the user message, the adapter sends `user_message` (the
   client's original content) and answers the request with `{ messageId }`.
4. When the core's v1 prompt settles, the adapter reports
   `state_update: idle` with the stop reason. A failure after insertion is
   `idle` + `stopReason: "error"` + `error`; a failure before insertion is the
   prompt's error response.
5. `session/cancel` and `session/close` answer held (never inserted) prompts with
   `-32800`. `session/close` waits for the cancelled work's final `idle` first.

`idempotencyKey`: the adapter remembers up to 1024 keys per session. A retry with the same key
and prompt gets the original outcome (the same `messageId`) without a second insertion; the
same key with a different prompt is `-32602`. A prompt that fails before insertion leaves its
key unrecorded.

A pending permission or elicitation request reports `requires_action`, then
`running` once answered. Agent-initiated runs (the v1 `_kimchi.dev/background_run_*`
bridge, still gated on the client's `backgroundRuns` opt-in) become
`running`/`idle` state updates instead of ext notifications.

### Message ids

A user message's id is `km.user.<pi message timestamp ms>`. Live insertion and
replay (which reads `_meta["kimchi.dev"].sourceTimestamp`, see
[acp-replay-timestamps.md](acp-replay-timestamps.md)) derive the same id, so the
id returned by `session/prompt` survives restarts without a persisted map.
Agent message ids are the core's `km.<n>`; chunks the core sends without an id
get a synthetic `km.v2.<n>` per run of same-kind chunks.

## Session setup

- `session/new` and `session/resume` responses carry `configOptions` and
  `availableCommands`.
- `session/resume` with `replayFrom: { type: "start" }` runs the v1 load replay,
  priming each chunked entity with an emptying update first, then sends
  `replay_complete`. Every resume then sends a current `state_update`. Other
  cursor types get `-32602`.
- `session/list` returns one page; any `cursor` is `-32602`.
- MCP servers are checked with the SDK's `assertSupportedMcpServers`
  (advertised: `stdio`, and `http` when the core supports it).

## Methods

| v2 method | Behavior |
|---|---|
| `initialize` | v1 core initialize, response reshaped (`info`, `capabilities.session`, `authMethods` with `methodId`/`type`) |
| `auth/login`, `auth/logout` | core `authenticate` / `logout` |
| `session/new`, `list`, `resume`, `close`, `prompt`, `cancel`, `set_config_option` | as above |
| `session/fork` | core `forkSession`; advertised as `capabilities.session.fork`. Cursor forks and initial `configOptions` are `-32602` (neither `session.options` nor fork cursors is advertised) |
| `_`-prefixed (`_kimchi.dev/*`) | core ext methods, unchanged |
| anything else (`session/load`, `session/set_model`, `session/fork`, …) | `-32601` |

Session-scoped requests for an unknown session get `-32002` with
`data.sessionId`. Kimchi's `_meta["kimchi.dev"]` client opt-ins keep their
meaning when sent in v2 `capabilities._meta`.

## Subagents

v2 needs no capability for subagents (every v2 client must understand `subagent_update`),
so a v2 connection always opts the core into them. The core already reports them in the
v2 shapes; the adapter adds the parts v1 has no concept of:

- A child reports its own state with `state_update` on its `sessionId`, derived from the
  mirrored `subagent_update.state` (announcement first). History never replays a state.
- Parent messages to a child arrive as `session_message` (never `user_message`), and
  tool calls link the child with a `session` content item.
- A resume with replay gives each child it replayed its own `replay_complete`.
- Requests naming a child (`session/prompt`, `resume`, `close`, `fork`,
  `set_config_option`) are `-32602`; `session/cancel` is honored only where the child's
  `capabilities.cancel` is advertised (the core ignores it otherwise). Closing the parent
  forgets its children.
- Known gap: on a replaying resume the core sends each background child's current
  `subagent_update` inside the replay window, not after the parent's `replay_complete`, so
  a client treats that child's capabilities as unconfirmed (the safe direction).

## Extension names

v2 asks for reverse-DNS extension names. The core keeps its v1 names; the adapter renames at
its boundary (`v2/meta.ts`), and inbound accepts both spellings:

| v1 / core | v2 wire |
|---|---|
| `_meta["kimchi.dev"].<field>` | `_meta["dev.kimchi/<field>"]` (one key per field: upsert `_meta` is patched per top-level key) |
| `_meta["kimchi/lifetimeUsage"]` | `_meta["dev.kimchi/lifetimeUsage"]` |
| `_kimchi.dev/<method>` | `_dev.kimchi/<method>` |

## Not yet on v2

Agent-owned display terminals, `tool_call/cancel`, `terminal/cancel`, `auth/status`,
`session/delete`/`archive`/`set_title`, a `background` list on state snapshots, holding
prompts during compaction (the core rejects them; on v2 that is the prompt's error response),
and Kimchi-as-client v2 (`src/sandbox/worker/acp-client.ts`).
Locally handled prompts (`/compact`, PR watch, vision refusal) get a live-only
`km.user.local.<uuid>` id; a retained `/compact` replays under a different id.

## Tests

- `src/modes/acp/v2/translate.test.ts`: update projection, subagent state fan-out.
- `src/modes/acp/v2/meta.test.ts`: reverse-DNS `_meta` and method names.
- `src/modes/acp/v2/agent.test.ts`: v1/v2/newer negotiation, prompt lifecycle,
  error and cancel paths, resume replay, over real SDK clients.
- `tests/e2e/acp/protocol-v2.test.ts`: the built binary with a v2 client
  (`startAcpV2Fixture`): prompt lifecycle, fork, a delegated subagent.
- Conformance: `acp-tck --protocol-version 2` against the built binary (not run in CI).
