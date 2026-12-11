# Queued input and foreground results

Foreground `Agent` calls and `get_subagent_result(wait: true)` yield their wait
when user input is queued, allowing the parent agent to handle the message
promptly. The child agent continues running and is not detached, aborted, or
marked complete; its result can still be retrieved with `get_subagent_result`.

On the TUI, completion of a yielded foreground child schedules a cancellable
follow-up that wakes the parent to retrieve its result. Retrieving the result
first cancels that follow-up.

ACP uses the existing `backgroundRuns` client capability to select the result
continuation. An opted-in client permits the original prompt to end with the
foreground child running, and receives its completion in an agent-initiated
follow-up bracketed by `background_run_start` / `background_run_end`. Without
that opt-in, an in-prompt reminder requests a join and completion delivers the
result directly to the parent. **A model's decision to join is not a lifecycle
guarantee.** The ACP server retains the original turn after the model chain
drains if the child is still running, and resolves `session/prompt` only after
the result-delivery turn has settled. A plain `session/cancel` can release this
retained turn without stopping or reclassifying the child; shutdown and session
close have their own cleanup paths. The child remains foreground and
non-background in both modes. This enforcement uses an internal
session-scoped gate: a re-enqueued join reminder is not sufficient by itself.

The join reminder is not requeued after every model stop. Result delivery
does not depend on a prior `stop` turn, and a retryable provider error does
not retire the continuation. Actual cancellation or terminal prompt failure
retires only automatic continuation; the child stays running and its result
remains manually retrievable.
