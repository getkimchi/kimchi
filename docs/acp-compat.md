# ACP wire compatibility for agent-side changes

Provenance: retro of the background-bash workstream (#1727/#1728/#1729). One failure class
recurred: **agent-side work whose side effects leak onto the ACP wire or into turn
lifecycle, visible to clients that opted into nothing**. Main-turn emissions,
before/after-turn work, replay, artifacts, permission cards, ext-methods, context
injection. Nothing malicious: Pi-side assumptions shipped without checking what the ACP
schema promises and without asking "what does a plain client see change?".

This doc is the rule of thumb for any future harness work that touches the ACP surface.
"Touches the ACP surface" is broader than it reads: feature work living entirely in
`src/extensions/` routinely has ACP side effects (wakes, message projections, idle
keys), because pi events are the same events the ACP server serializes. Not editing
`src/modes/acp/` does not mean "no wire impact".
Rules here derive from the spec, not from the incident list. Read the anchor each rule
cites before following the rule.

## The umbrella contract

**A client that opts into nothing must see nothing change.** Every ACP client we didn't
write implements a partial view of the protocol and assumes: agent runs exist only inside
`session/prompt`; the run ends when the response returns; `rawInput` is what the agent
wrote; unknown `_meta` is ignorable decoration. Break any of those and the failure
surfaces at the client, not in our logs. The class spans more than turns: payload shape,
turn timing, context content, replay, artifacts. Any agent-related work with a side
effect on any of these counts.

When a client cannot represent a behavior at all, degradation must be a decision the
agent makes — a fallback, an opt-in gate, or a deliberate no-op are valid answers — not
something that happens to the client by default. A client silently misrendering or
idling because nobody made that call is this failure class, even when the wire itself
technically carries the update.

## Spec anchors

Every rule below cites one of these. Quote the spec, not this doc, when arguing about a
change. (Verified against the v1 pages; the spec is versioned, so re-verify the wording
when v2 stabilizes.)

- **[Prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn).** A turn
  begins at `session/prompt` and ends when the Agent responds with a `StopReason`.
  Cancellation: on `session/cancel` the Client **MUST** answer pending permission
  requests with the `"cancelled"` outcome, and the Agent **MUST** respond to the original
  `session/prompt` with the `cancelled` stop reason. Explicitly: *"Session updates are
  not limited to active prompt turns."* And the spec's own capability-gating precedent:
  the Agent **MUST NOT** send `notice` updates unless the client advertised
  `clientCapabilities.session.notices: {}` at initialize; same for `compaction_update` /
  `compaction_summary_chunk` vs `session.compaction`.
- **[Tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls).**
  `rawInput`: *"The raw input sent to the tool"*, meaning the tool's input, not enriched
  display data. Patch semantics: on a `tool_call_update`, omission and `null` leave the
  previously reported value unchanged. The `name` field is the schema's slot for the
  programmatic tool name: *"`title` describes this invocation for users, while `kind`
  provides a coarse presentation category"*. Names that must survive client-side mapping
  go in `name`, never piggybacked inside the `title` string.
- **[Initialization](https://agentclientprotocol.com/protocol/v1/initialization).**
  Capability advertisement at `initialize` is the spec's mechanism for new surface:
  *"Clients and Agents **MUST** treat all capabilities omitted in the `initialize`
  request as **UNSUPPORTED**."* Version negotiation: the Agent **MUST** respond with the
  requested version if it supports it, otherwise with the latest version it supports.
- **[Session setup](https://agentclientprotocol.com/protocol/v1/session-setup).**
  `session/load`: the Agent **MUST** replay the entire conversation as `session/update`
  notifications; compactions replay with *"the same update, chunk, and patch semantics
  as live delivery"*. Generalize: **replay = fresh wire history**; live and replay
  follow the same semantics.
- **[Extensibility](https://agentclientprotocol.com/protocol/v1/extensibility).**
  `_meta` is the schema's reserved extensibility slot (`{ [key: string]: unknown }`).
  *"Implementations **MUST NOT** add any custom fields at the root of a type that's part
  of the specification."* Naming: reverse-DNS (`dev.kimchi/<name>`-style keys,
  `_`-prefixed custom methods). Unrecognized notifications are only a **SHOULD-ignore**,
  so bundling custom behavior into notifications without a capability gate is still a
  compat risk.
- **[RFDs](https://agentclientprotocol.com/rfds/about).** ACP's change process:
  Draft → Active → Preview → Completed, with a v2 subgroup. *"Experimental implementation
  may begin, properly feature-gated with the RFD name."*

## Supporting facts (learned the expensive way)

- **ACP sessions broadcast.** Multiple processes attach to one pi session, and a pi
  session also runs with no ACP head (TUI/headless/workers). Nothing on the wire is
  per-client — and that runs through the agent loop too: run chaining, abort order,
  steer queueing, and terminal stop reasons all reach clients as typed protocol
  events, whether anyone changed the loop or just mis-modeled what it already does
  (#730, #1125, #1161). Tunings made for the TUI's affordances (free text,
  tolerated markers, a stop button) do not transfer.
- **ACP is all-or-nothing.** A client can't implement half the protocol; an old client
  must get the old protocol, complete and unchanged.
- **Replay is wire-visible.** Whatever replay attaches to historical blocks reaches the
  client on load; "just recording" is not wire-neutral.
- **Artifacts, follow-ups, idle-key work are wire-visible.** Same contract applies.
- **E2e proves serialization, not survival.** The reference client accepts any `_meta`
  and follows empty-chunk turns; real clients do neither.
- **Protocol-version drift** surfaces at real clients as "client out of date", not in CI.

## Rules

1. **Default-invisible.** *(Anchor: prompt-turn §notices/§compaction gating precedent.)*
   Before shipping anything agent-side touching the ACP wire, turn lifecycle, context, or
   replay, answer: *what does a client that opts into nothing see change?* If the answer
   is not "nothing", the change gets an explicit opt-in gate: a
   `clientCapabilities._meta` key echoed at initialize, following the process-scoped flag
   pattern in `src/extensions/bash-background/session-policy.ts`
   (`setBackgroundRunsPermitted` / `getBackgroundRunsPermitted`, mapped from the
   `backgroundRuns` client capability).
   For MCP browser OAuth, `_meta["kimchi.dev"].mcpOAuthTurn: true` at
   initialize opts into holding the originating prompt through watcher-backed
   authorization and its resumed model/tool work. The agent advertises the same
   key for feature detection. Omission or `false` preserves the legacy early
   prompt completion and ordinary adapter follow-up run. The capability is
   independent from `backgroundRuns`; the [v2 RFD list](https://agentclientprotocol.com/rfds/v2/overview)
   has no MCP-specific OAuth authorization surface, and Background Work is
   about work outliving a foreground run, not this ownership change.
   Remote HTTPS redirects without loopback capture are the deliberate
   exception even for opted-in clients: there is no watcher to hold, so the
   first prompt returns paste instructions and a later prompt performs
   `auth-complete`. The `details.handoff: "manual"` marker is gated by
   `mcpOAuthTurn` on live results and replay: other clients retain the previous
   details shape, while host-side detection retains the original result.
   See `mcp-oauth-turn-lifecycle.test.ts` for both negotiated
   and default-client coverage. Studio's adoption is tracked by #798.
   Expensive todo check-in deferrals stay disabled for ACP clients. They
   retain the legacy synthetic gate block and re-issue flow on both live
   turns and replay, so no new client capability or session policy is needed.
   The behavior applies only to TUI and native RPC sessions.
2. **Schema-first.** *(Anchor: tool-calls §rawInput + patch semantics.)* New wire content
   names its field in the spec/SDK first; if it is not in the schema, it goes in `_meta`.
   Never invent top-level fields (the spec reserves them). `rawInput` is the agent's
   verbatim input on **every** emission path (args-complete, pending, in_progress,
   permission), and computed or live state never merges into it. Tool names that clients
   must map belong in the spec'd `name` field (or registered `_meta`), never encoded
   into `title`.
3. **Scope checklist for any agent-side feature.** Walk before implementing: main-turn
   emissions? work outside turns (wakes, idle keys, completion logic)? run-loop
   semantics (chained runs, abort order, terminal stop reasons)? artifacts?
   replay/time-travel? context injection (`sendMessage`/`sendCustomMessage`)? permission
   prompts? ext-methods? ext-notifications? Each "yes" is another surface where rules 1
   and 2 must hold.
4. **Facts of the past → transcript entries; live context → `_meta`.** Record with
   `sessionManager.appendCustomEntry` (pi `CustomEntry`: never model context, no trigger
   semantics). `sendCustomMessage` projects everything to a user-role message; use it to
   message, not to record. "Display-only" comments don't change that.
5. **Per-session, never per-client.** Broadcast sessions and headless sessions both
   exist: wire content must be identical for every attached client and correct with none.
6. **Replay = fresh wire history.** Replay never resolves live state on behalf of
   historical entries; it emits only what the transcript recorded. Corollaries:
   - **Identity is session-scoped, not turn-scoped.** Clearing an upstream→ACP id map at
     `agent_start` makes replay of the interrupted turn's tail re-announce already-seen
     calls under fresh ACP ids, and id-keyed clients render duplicate rows. Reuse the id
     the session already allocated, or explain in the diff why not.
   - **Persist before emit.** Any wire-visible terminal fact (outcome, settle, boundary)
     must land in the transcript BEFORE the wire emission; a crash between the two leaves
     replay contradicting what a live client saw. (`src/modes/acp/tool-calls/background.ts`
     settle persistence is the precedent.)
7. **No-dead-window rule.** *(Anchor: prompt-turn §lifecycle.)* "No turn active" is a
   state where the client believes nothing is running; any effect there (a wake that
   grows model turns, a context edit, a new ext-method request the client never declared)
   is the unsolicited-turn failure in miniature. The spec *permits* ordinary
   `session/update`s outside turns; the risk is any effect a partial-view client has no
   surface for.
8. **Protocol version is a compat surface.** *(Anchor: initialization §version
   negotiation.)* The negotiated `protocolVersion` is pinned against the SDK's
   `PROTOCOL_VERSION` in CI (`npm run check:acp-wire` / the acp structural e2e), so an
   upstream bump fails with a name on it instead of drifting to clients.
9. **Ground v1 extensions in v2 RFDs.** *(Anchor: RFDs.)* When a feature ACP v2 is known
   to be addressing gets a custom v1 surface from us (a capability, an ext method, a
   `_meta` shape), design that surface after the relevant v2 RFD: names, semantics,
   gating. Migration to v2 should then be a rename rather than a semantic wedge. Check
   the v2 RFD subgroup before designing any new extension; cite the RFD in the constant's
   comment. Where no RFD exists, note that explicitly. "Own design, no spec track" is a
   decision to make on purpose.
10. **`ctx.ui.mode === "rpc"` is not "ACP".** The harness sets `mode: "rpc"` for ACP at
    the UI-context construction site in `src/modes/acp/server.ts` (the inline comment
    admits the borrowed meaning), but Pi's own native RPC mode reports the same string.
    For ACP-strict gating use `IS_ACP_MODE` / `isAcpSessionHost()` in
    `src/modes/acp/state.ts`, never a `ctx.mode` string compare. Treat any need for that
    check as a smell: ideally Pi-side code shouldn't know whether it runs under ACP at
    all; mode branches are an escape hatch. Cite the reason in the diff when you add one.

## Session prompts and resources

Clients can supply a literal system prompt on `session/new`, `session/load`, `session/resume`, and `session/fork` when `initialize` advertises `sessionCapabilities.systemPrompt`. The native `append` mode adds text after the CLI and legacy metadata appends. The `override` mode replaces Kimchi's identity and default instructions. Tools, permissions, environment, context files and explicit skills keep their configured behavior. [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup#system-prompt)

```json
{
  "cwd": "/work/project",
  "mcpServers": [],
  "systemPrompt": {
    "mode": "override",
    "content": [{ "type": "text", "text": "Review changes for correctness." }]
  },
  "_meta": {
    "kimchi.dev": {
      "noSkills": true,
      "noContextFiles": true,
      "additionalSkillPaths": ["review-skills"]
    }
  }
}
```

The two opt-outs apply to this session. A CLI opt-out applies to every session in the process. Additional paths resolve against the session's cwd, follow explicit CLI roots in discovery order and remain available with `noSkills`. Changes in these directories refresh the session's skill palette.

An idle live session accepts a replacement prompt on reattach. Omitting it keeps the live prompt, and `null` restores the launch default. To change the skill roots or context opt-out of a live session, close it and supply the new metadata on load or resume. Send the desired options again on a fresh attachment or fork.

## Not covered here (and why)

- **Client-side fixes.** Clients are outside this repo; their breakage taught the rule.
- **TS-side schema lint for ToolCall extras.** SDK types already constrain shape; the
  failures were semantic placement.
- **Real-client smoke matrix.** See the verification stance in `AGENTS.md`.

## Evidence lineage

The workstream that produced this doc:

- **Unsolicited-turn gating** (#1728, `session-policy.ts`).
- **Replay id re-allocation on wake.** `toolCallIdMap.clear()` in the `agent_start`
  branch of `src/modes/acp/server.ts`.
- **Title-as-name fragility.** `describeToolCall` kind-`"other"` tools had no schema
  slot for the tool name (the spec's `name` field is now the fix target).
- **Placement rework** (#1727).
- **CustomEntry vs `sendCustomMessage`** (#1729, commit `cb2985e5c`).

Earlier instances of the same class, all fixed after the fact:

- **Tool-call ids reused upstream leaked onto the wire** (#964). Pi recycles tool-call
  ids after compaction, so clients keyed on them collided; the ACP surface began
  allocating session-unique ids (keeping the Pi id in `_meta.piToolCallId`) and
  seeding the map on loadSession so replay re-emits the same ids. The direct
  ancestor of rule 6's identity machinery, and of the replay re-allocation
  incident above.
- **Premature `end_turn`** (#730). pi-mono chains several `agent.prompt()` calls per
  client turn (retries, compaction, follow-ups), each with its own `agent_start` /
  `agent_end` pair; finalizing on the first `agent_end` ended the client's turn
  mid-stream and its next prompt hit "Agent is already processing". The
  prompt-turn lifecycle anchor, in miniature.
- **Steers leaked into history on cancel** (#1125). pi-mono chains queued steering
  messages into the running prompt, so abort-before-drain delivered every queued
  steer into session history with full replies, replayed on load.
- **Silently failed credentials** (#1161). Pi resolves an expired-key turn normally
  with a terminal `stopReason` error and zero chunks, so a client showed "send
  succeeded, nothing came back" with no error to act on. The fix maps it to a
  visible wire error; the degrade-by-design exemplar for the umbrella contract.

- **Subagents backgrounded by default** (#1388; follow-up #1509). A TUI-side
  background-by-default change swept rpc-mode sessions into the interactive bucket,
  so backgrounded subagents outlived their turn with no client surface. The fix
  made backgrounding TUI-only, allowlisting the surface that actually watches
  run lifecycles, and its review notes the general pattern: the surface that
  cannot represent the behavior gets the safe default, not the feature. Rule 1 and
  rule 10 precedent.
- **`<done>` recovery token leaked to clients** (#1311). The continuation-nudge
  machinery blanked the recovery reply only for consumers that render message
  content; the ACP server forwards raw text deltas, so clients watched the control
  token stream past. Effect reached clients by a path nobody had walked.
- **`rawInput` empty during the whole permission window** (#1304). Pending tool calls
  carried partial (usually empty) arguments until post-approval re-send; clients
  rendered edit cards with no path while the user was being asked to approve them.
  Rule 2's "every emission path" wording exists because of this.
- **`session/cancel` lost in pi-mono's pre-run window** (#1630). A cancel landing
  before the run's AbortController existed was silently dropped; the turn streamed
  to completion (~60 s) and the client's prompt request timed out instead of
  resolving `cancelled`. Exactly the spec's cancellation anchor.

## Remote memory capability

Hosted memory is gated twice: the `extensions.memory-remote` resource (persistent, restart-required) and, per ACP connection, `clientCapabilities._meta["kimchi.dev"].remoteMemory = true` at initialize. Agents advertise `remoteMemory: true` in their `_meta` alongside the other capability flags.

What a client that opts into nothing sees change: **nothing**. It does not discover the Remote resource in `list_resources`, no Remote extension loads (and therefore no Remote tools, commands, capture, lookups or status notifications exist), and its `memory_status` keeps the legacy shape. If Local is also off, the session runs with no memory runtime; it never falls back to Local. An incapable attachment to a session whose Remote backend is active is unsupported rather than silently served a different backend.

`remoteMemory` is own design with no spec track: the official ACP RFD list has session-status and v2 idempotency-keys material but no persistent-memory capability. Naming follows the existing `_meta["kimchi.dev"]` capability pattern; omission (`false`/absent) is the legacy path.

Remote recall adds no new wire method or notification name. Memory recall continues to ride the existing hidden-steer custom message and status keys, so replay emits only what the transcript recorded: no re-lookup, no fabricated enablement, and no ingestion of replayed entries. Remote status fields are additive and nullable; legacy `stores`/`pendingJobs` accounting is never faked as zero for a Remote backend whose totals are unknown.
