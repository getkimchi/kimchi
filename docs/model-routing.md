# Auto models

Auto models are virtual models the Kimchi backend routes itself: you select
one, every request goes out under the virtual id, and the backend picks and
serves a concrete model, reporting the pick in the OpenAI response `model`
field. `auto` and `auto-beta` are current examples. The convention is general:
a model is routed virtual when it is a `kimchi-dev` catalog model whose id
starts with `auto` (`isAutoRoutedModel`); concrete models never use that
namespace.

Auto models are useful when you want Kimchi to choose between the models
available to you without switching models manually for every task.

## Selecting an auto model

Auto models appear in the model picker, on the command line (`--model auto`),
and in ACP model lists exactly when the backend catalog advertises them to
your account. There is no client-side gate or flag — what you can see is what
the backend serves. The harness treats them as ordinary `kimchi-dev` catalog
entries: no special authentication, endpoint, or custom provider.

## How routing works

Every request goes to the backend as the virtual id; the backend selects the
concrete model, serves the request, and reports the pick in the response
`model` field. pi-ai surfaces that on the assistant message as
`responseModel` (upstream, since pi-ai 0.71.0), and the auto-model extension
(`src/extensions/auto-model/`) uses it to:

1. **Learn the pick per response** — maps `responseModel` to the catalog
   model and announces it as `<virtual id> picked <model>.` in the transcript
   (kept out of LLM context).
2. **Re-sync capabilities** — copies the routed model's real context window,
   max tokens, reasoning, and thinking map onto the session descriptor, so
   compaction thresholds and thinking controls match what actually served.
3. **Track reroutes** — the backend may route each request to a different
   model (for example, a vision-capable model for an image prompt), so a new
   notice is emitted and capabilities re-synced whenever the pick changes.

The interface keeps showing the auto model as your selection before and after
routing. Once a pick is known, surfaces that have room for it render
`auto (<routed model>)` — the prompt summary and ACP model lists included.
Surfaces resolve the pick through the shared per-session
routing state (`state.ts`), keyed by the requested id.

## ACP notification

ACP clients learn about pick changes through a `_kimchi.dev/routed_model`
ext notification, pushed exactly when the transcript entry above is
appended — once per change, silent when a later turn lands on the same
model. The payload is `{ sessionId, requestedId, routedId }`: both ids are
full `provider/modelId` refs — the same format as the per-message
attribution `_meta` (see [ACP model attribution](./acp-model-attribution.md))
and the session's model list, so `requestedId` compares directly against
`SessionModelState.currentModelId`. The requested ref is the virtual id
(`kimchi-dev/auto`); `routedId` is the served model's ref, or
`provider/raw-id` when the catalog doesn't know the pick. For a known pick
the routed ref carries the block that actually serves it — e.g.
`kimchi-dev/anthropic/claude-haiku-5-5` rather than the requested
`kimchi-dev/claude-haiku-5-5` — so it joins directly to the advertised model
list. The persisted entry records that block as `routedProvider` (omitted
when it equals the requested provider), and replay consumers fall back to
`provider` for older entries and unknown picks. Like all
kimchi.dev ext notifications it is
not advertised in `_meta`; clients that don't know it ignore it per JSON-RPC
rules.

The harness itself stays id-agnostic: it appends — and so notifies — whenever
a kimchi-dev response's served model differs from the requested id, even if
that request was a pinned concrete selection the backend redirected. Filtering
to Auto turns is therefore client-side: key the per-turn label on
`requestedId`. Today the backend only routes virtual ids (see
`isRoutableProvider` in the auto-model extension), so a redirected pin is not
expected; the harness just doesn't assume it away on the client's behalf.

A client that wants a label on every turn keeps the last pick per session
and applies it to subsequent messages, the same way it replays the persisted
entries on reload.

## Failures

There is no client-side routing step to fail. If the backend cannot serve a
request, the provider error surfaces like any model error; submit again or
select a concrete model with `/model`.

## Session lifecycle

The routing decision belongs to the backend, per request:

- A new session on an auto model starts unresolved; the first response
  reveals the pick.
- Each request may land on a different concrete model.
- Resuming a session restores the auto model as the selection (and the last
  persisted pick notice); the backend routes each new request fresh.
- Switching away and back re-syncs against the next response.
- A concrete model provided on the command line when resuming overrides the
  auto model and is persisted as the new default (it is an explicit user
  choice).

Each local subagent that inherits an auto model requests the virtual id too;
the backend routes every session independently.

## Main-session behavior

For the main session (not subagents), the auto-model extension additionally:

- **Rolls every fresh session into the default** — a fresh main session
  always comes up on `auto` when the backend catalog advertises it. A manual
  switch away is honoured for the session it happens in, but the next new
  session rolls back to Auto: for entitled accounts Auto IS the default, not
  a one-time install. The rollback is provider-agnostic — switching to
  another provider's model (e.g. Anthropic's Claude) rolls back too. An
  explicit launch-time `--model` still wins, for the whole process: `/new`
  and `/clear` start on that model too, even after a session-scoped switch.
  The start model of a new `/remote-workspaces` session is the second
  exemption (`KIMCHI_START_MODEL`, see [remote-workspace.md](remote-workspace.md)).
  It applies only to the first session of the process, and only when the
  workspace serves the model and has a sign-in for it. `--model` wins over it.
  Every other fresh session, including a `--models`-only launch, starts on Auto.
- **Fresh means no messages** — a startup session counts as resumed only
  when it has messages, the same rule upstream uses to restore a session's
  model. A session file without messages (for example one a launch wrapper
  pre-creates) gets the Auto default like any fresh session.
- **Persists explicit choices** — an explicit launch-time `--model` over an
  auto session is user-initiated and persists.

## Attribution

The persisted assistant message keeps `message.model` as the requested
virtual id and stores the concrete pick in `responseModel`. Requests are
always sent as the virtual id (never the concrete pick), while the transcript
records which concrete model served each response. This keeps attribution
honest and makes resume work without extra bookkeeping.

## Actual reasoning effort and output-length recovery

If a response carries `x-auto-reasoning-effort`, its canonical value is recorded on the final assistant message for this session. The header is evidence about the actual request; a preference for automatic model routing or automatic thinking never implies maximum effort. Virtual-routed cache warming is stopped because its auxiliary responses could otherwise be mistaken for the user's real request. Direct-model warming is unchanged.

Any model can produce a truncated response. At actual `high`, `xhigh`, or `max`, the harness may queue one continuation at the next lower supported effort on the same model. For a partial answer, only its visible text remains in future provider context so the continuation has the unfinished text without the failed reasoning. Blank responses are omitted entirely, and every raw journal entry is preserved. Tool-bearing truncation is never replayed. A successful continuation keeps the lower effort. Setup, enqueue, or execution failure and cancellation restore the original preference unless a deliberate user selection supersedes it. Repeated truncation, unknown or already-low effort, and models without a lower selectable level produce a warning instead of another retry.

ACP keeps native/manual continuation handling and its existing nudge; the harness deliberately does not run this lower-effort continuation there. Opting into nothing therefore changes no main-turn, between-turn, or replay behavior, and no capability or setting is needed.
