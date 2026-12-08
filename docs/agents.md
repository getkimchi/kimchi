# Agents

Kimchi's `agents` extension brings Claude-Code-style subagents to the harness. The
LLM can spawn specialized agents via the `Agent` tool — each runs as a focused
child session with its own system prompt, model, and tool restrictions.

## Permission modes

Kimchi's permission modes (`default`, `plan`, `auto`, `yolo`) and agents work
together:

- **Permission modes** control what the session is allowed to do.
- **Agents** (this extension) handle delegation. Each persona declares its own
  tool set in its `tools` field.

A subagent's tool calls follow the main session's mode and rules. The persona
decides which tools the subagent has; the mode decides whether a call may run.
For example, a subagent started from a session in `plan` mode cannot edit
files, even when its persona lists `edit`. See [Permissions](#permissions).

## How it works

When the LLM calls `Agent({ subagent_type: "expert-coder", prompt: "...", description: "..." })`:

1. The persona named `expert-coder` is looked up across three locations
2. Its frontmatter resolves the model, tools, thinking level, etc.
3. Its body becomes the subagent's system prompt
4. The user's prompt is appended and the subagent runs in-process
5. Results stream into the conversation; press <kbd>ctrl+o</kbd> to expand

While agents run, a persistent widget above the editor shows live status, token
counts, and current activity. Open `/agents` to see the menu — select any
running or completed agent to view its full conversation in a live overlay.

### Waiting and user input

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

## Memory

With the `extensions.memory` resource enabled and the parent session's memory active,
extendable in-process workers have the full memory lifecycle: digest/retrieval and the
memory tools plus capture of their own transcript. A worker inherits the parent's live
memory toggle, so `/memory disable` or ACP `set_memory_enabled` cannot be bypassed by
creating a fresh worker session. Its capture ID and session attribution remain separate
from the parent's, its project scope follows its working directory, and capture locking
and deduplication protect concurrent workers.

`isolated: true` and other intentionally hermetic workers do not register memory. Standalone
internal harness subprocesses (curator review and background/statically-isolated workflow
steps) are distinct: their launchers set `KIMCHI_MEMORY=off`, disabling capture, recall and
tools irrespective of enabling settings.

## Permissions

Subagent tool calls go through the same permission gate as the main session and
follow its mode and rules. A subagent has no prompt of its own. When a call
needs a decision, the main session asks the user and names the subagent. When
nobody can be asked, the call is blocked. The details are in
[subagent-permissions.md](subagent-permissions.md).

### Branching

After `/branch`, a subagent that is still running keeps its original parent
session. It cannot ask the new session for approval, so a call that needs
approval is blocked. Start a new subagent from the new session when a call needs
the user's approval.

## Discovery hierarchy

Agents are discovered from three locations, in priority order (later wins):

| Priority | Location | Scope |
|---|---|---|
| 1 (highest) | `<cwd>/.kimchi/agents/<name>.md` | Project — per-repo agents |
| 2 | `~/.config/kimchi/harness/agents/<name>.md` | User — available everywhere |
| 3 (lowest) | `<extension-package>/agents/<name>.md` | Extension — bundled with installed packages |

The filename (without `.md`) is the canonical agent name and how the LLM refers
to it in `subagent_type`.

## Built-in agents

Four default agents are always available:

| Type | Display | Models | Tools | Purpose |
|---|---|---|---|---|
| `General-Purpose` | Agent | `nemotron-3-super-fp4` → `minimax-m2.7` → `kimi-k2.6` (LLM picks per call) | all | General multi-step tasks; inherits the parent's full system prompt |
| `Explore` | Explore | `kimchi-dev/nemotron-3-super-fp4` | read-only | Fast codebase exploration |
| `Plan` | Plan | `kimchi-dev/minimax-m2.7` | read-only | Architecture and implementation planning |
| `Researcher` | Researcher | `kimchi-dev/kimi-k2.6` | read-only + web | Web and docs research with cited sources |

Override any of them by creating a project or user agent file with the same name.

## Frontmatter reference

Every agent file is a Markdown document with a YAML frontmatter block followed
by the persona body. All fields are optional — sensible defaults apply.

```yaml
---
description: <string>            # One-line summary shown in /agents and in the Agent tool description
display_name: <string>           # Optional UI label (e.g. "Final Validator"); falls back to filename
models: ["<provider>/<id>", ...] # Optional: set of allowed models for this persona. List order has NO
                                 # semantics — it is not a tier ranking. The CALLING LLM picks per spawn
                                 # via the Agent tool's `model` parameter, using its knowledge of model
                                 # tier/strengths. If omitted at the call site, the runtime falls back to
                                 # the first entry (a stable default, not a complexity-aware pick). Omit
                                 # `models` entirely to inherit the parent's model.
thinking: <string>               # off | minimal | low | medium | high | xhigh
tools: <csv>                     # Comma-separated built-in tools, "none", or omit (= inherit all)
disallowed_tools: <csv>          # Comma-separated tools to deny even if otherwise inherited
extensions: <bool|csv>           # true (inherit MCP/extension tools) | false (disable) | comma-list
skills: <bool|csv>               # true (inherit) | false | comma-list of skill names to preload
max_turns: <int>                 # Cap conversation turns; omit for unlimited (pi's 30-min hard cap still applies)
inherit_context: <bool>          # If true, fork parent conversation into the subagent's history
isolated: <bool>                 # If true, agent gets no extension/MCP tools — only built-ins
run_in_background: <bool>        # Default to background mode for this agent type
prompt_mode: <string>            # "replace" (default — body is full prompt) | "append" (append to parent's)
enabled: <bool>                  # false to hide this agent without deleting the file
---

You are a senior X engineer who...
(persona body — markdown, becomes the subagent's system prompt)
```

Built-in host-spawned personas (currently the Ferment V2 `Verifier`) use the internal `hostOnly` flag. Unlike `enabled: false`, this hides them from user spawning and agent UIs without discarding their runtime configuration or falling back to General Purpose. `hostOnly` is not a supported custom-agent frontmatter field.

### Invalid frontmatter

The frontmatter must be valid YAML, with one exception: a single-line
`description` or `display_name` may be written unquoted even when it contains
`: ` or other YAML-special text. The whole line after the key is taken as the
value, so agent files written for other tools usually load as they are.

A file whose frontmatter still cannot be parsed is skipped. The other agents
load, and kimchi reports the file and the YAML error once per session — when
the session starts, when the `Agent` tool runs, and when `/agents` opens. In
the TUI that report is a one-line warning in the warning colour
(`Warning: Skipped N agent files with invalid frontmatter (not loaded)`) that
lists the files with ctrl+o and collapses again the same way; a `▸` / `▾`
marker after the sentence shows whether it is closed or open. In fullscreen mode a click
on the notice toggles it alone. A file that
breaks later in the same session adds a second notice for the new file, while
notices from earlier session starts stay hidden — resuming a session never
stacks them. ACP and headless sessions get the plain warning text. A skipped
file overrides nothing: a user, extension, or built-in agent with the same name
stays active.

### Built-in tool names

`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`

### Field details

- **`models`** — Set of models this persona may use, e.g. `["kimchi-dev/nemotron-3-super-fp4", "kimchi-dev/minimax-m2.7", "kimchi-dev/kimi-k2.6"]`. **List order has no semantics** — it is not a tier ranking. The set is shown to the calling LLM as part of the `Agent` tool description; the LLM picks per spawn using its knowledge of each model's tier/strengths (from the orchestration model registry). If the caller omits `model`, the runtime falls back to the first entry as a stable default — this is **not** a complexity-aware pick, so for non-trivial tasks always pass an explicit `model`. Omit `models` entirely to inherit the parent session's model. For default agents, kimchi resolves `models` from the strength registry at startup; see `default-agents.ts` for the strength-tag mapping.
- **`tools`** — Omit or set `none` to inherit/disable. Comma-separated lists
  restrict the agent to a subset.
- **`extensions`** — `true` (default) inherits the parent's MCP and extension
  tools. `false` disables them. A comma-list whitelists specific names. Any
  entry in the MCP namespace (`mcp`, or an `mcp…`-named server/tool) enables
  the MCP adapter; only matching MCP tools then surface.
- **`skills`** — `true` (default) inherits all parent skills. A comma-list
  preloads named skills from the project's skill paths into the system prompt
  (useful when the agent needs reference material). Project skills in the nearest
  `.kimchi/skills` directory are available automatically. With `true`, skills
  whose declared triggers match the task brief are additionally auto-loaded at
  spawn (see [skills-autoload.md](skills-autoload.md)); `false` and comma-list
  personas never get brief-triggered injections.
- **`prompt_mode: append`** — Treat body as an addendum to the parent's full
  system prompt. The default `replace` makes the persona fully self-contained.
- **`memory` (removed)** — The per-agent persistent-memory field no longer has
  any effect; frontmatter carrying it is silently ignored. Persistent memory
  now lives in the session-level `--memory` extension — see
  [docs/memory-extension.md](memory-extension.md). Legacy `MEMORY.md` content
  migrates automatically on the first session with memory enabled.
- **`disallowed_tools`** — Always-deny list. Wins over `extensions` and inherited
  tools. Useful for read-only agents that may inherit a write tool from MCP.

## Examples

### Read-only researcher

`~/.config/kimchi/harness/agents/researcher.md`:

```markdown
---
description: Researches codebases and writes summary reports — read-only
tools: read, grep, find, ls
models: ["kimchi-dev/kimi-k2.6"]
thinking: high
disallowed_tools: web_fetch
---

You are a senior research engineer. Investigate the codebase thoroughly,
prefer reading source over guessing, and write a focused report with
file:line citations.
```

Use it: *"Use researcher to figure out how authentication flows through this app."*

### Implementation worker

`.kimchi/agents/expert-coder.md`:

```markdown
---
description: Implements features, refactors, and bug fixes following codebase conventions
tools: read, write, edit, grep, find, bash
models: ["kimchi-dev/minimax-m2.7"]
thinking: medium
skills: code-style
---

You are a senior software engineer who treats consistency as a feature.
Read 3+ existing files in the area before writing new code, match
naming/style/error-handling patterns, and never introduce a new
abstraction without removing two duplications.
```

### Inherits parent context (planning second-opinion)

`~/.config/kimchi/harness/agents/critic.md`:

```markdown
---
description: Second opinion on plans — challenges assumptions, never edits
tools: read, grep, find
thinking: xhigh
inherit_context: true
prompt_mode: append
---

# Critic role

Before any non-trivial implementation, the parent agent should ask you to
review its plan. Look for:

- Hidden assumptions
- Missing edge cases
- Premature abstraction
- Incompatibility with established codebase patterns

You do not edit code. Output a written critique, not a corrected plan.
```

Omitting `models` ensures the critic inherits the same model the user picked,
and `inherit_context: true` forks the parent conversation in so the critic
sees what's been discussed.

### Background work with turn cap

`.kimchi/agents/auditor.md`:

```markdown
---
description: Security auditor for diffs — runs in background, reports findings
display_name: Security Auditor
tools: read, grep, find, bash
models: ["kimchi-dev/kimi-k2.6"]
thinking: high
max_turns: 30
run_in_background: true
---

You are a security auditor. Review the requested diff for:

- Injection (SQL, command, XSS, prototype pollution)
- Auth/authz bypasses
- Secret leakage
- Race conditions and TOCTOU

Report each finding with file:line, severity (high/med/low), and a
concrete fix. Cite OWASP or CWE where applicable.
```

Use it: *"Run an auditor in the background on this diff while I keep working."*

The widget shows it running concurrently; the result lands as a notification
when complete.

### Web tools for all extension-enabled agents

Every agent with `extensions: true` gets `web_search` and `web_fetch` in its
child session by default — inherited via extension registration, not by name:
the `tools:` list doesn't need to mention them. This covers read-only personas
too: **Explore** is documented as read-only and now has network access through
these first-class tools. (Its `bash` builtin could already `curl`; the change
is that browsing no longer needs shell plumbing.)

Remove web access for one agent with `disallowed_tools: web_search, web_fetch`,
or for the whole org via the `web` resource toggle (`/resources`). Both are
honored identically to any other extension-provided tool, and a tool dropped
this way never warns — deliberate opt-outs stay silent.

### Tool restrictions via `extensions: false`

`.kimchi/agents/file-mapper.md`:

```markdown
---
description: Locates files and patterns — minimal tool set, no MCP, fast
tools: read, grep, find, ls
models: ["kimchi-dev/nemotron-3-super-fp4"]
thinking: low
extensions: false
---

You are a fast file locator. Find paths matching the user's intent and
report grouped by relevance. No analysis, no suggestions.
```

`extensions: false` strips MCP-provided tools so this agent can't accidentally
call into a heavy database or browser tool.

For **custom agents**, the same flag is a hard contract: the runner registers
no extension-provided tools (bundled web tools included — off means off), and
spawning fails fast with an actionable error if the `tools:` list names
anything the child session can't honor (builtins, the native `Skill` tool,
and DAP debug tools via the `extensions.dap` resource are the only registerable
names on this path). Previously such names were silently dropped and the agent
ran without them; the fail-fast turns that latent misconfiguration into an
explicit error at spawn. Remedies: enable extensions for the agent, remove the
names from its `tools:` list, or — if every name is explicitly opted out via
`disallowed_tools` — nothing, that's respected. Two classes: names the runner
always excludes from subagent sessions (`Agent`, `resume_subagent`, ferment
tools) trigger the same spawn failure but with "subagents never receive these"
as the remedy — enabling extensions cannot register them either. Built-in personas are exempt
from this check and behave exactly as before.

### Adaptive model selection with `models`

`.kimchi/agents/adaptive-reader.md`:

```markdown
---
description: Adapts to task — simple lookups use a fast model, deep work escalates
tools: read, grep, find, ls
models:
  - kimchi-dev/nemotron-3-super-fp4   # default — fast, light
  - kimchi-dev/minimax-m2.7           # medium
  - kimchi-dev/kimi-k2.6              # heavy
thinking: medium
---

You are an adaptive code reader. Use the cheapest sufficient effort.
For simple file lookups, finish in one tool call. For multi-file traces,
escalate analysis depth.
```

The runtime picks the first model (`nemotron-3-super-fp4`) by default. Pass an
explicit `model` argument to the `Agent` tool to override for a specific call.

## Recovery

If a session is interrupted while an `Agent` call is in flight, kimchi will
emit a recovery message on the next session start showing what was captured
before the interruption. No manual cleanup is needed.

## Recursion

Subagents cannot spawn further subagents. The `Agent`, `get_subagent_result`,
and `steer_subagent` tools are filtered out of any spawned agent's tool set,
preventing fork-bombs and runaway delegation chains.

## Remote runs and session replacement

Forking the session (`/branch`, `/clone`) hands running local subagents over
to the replacement session instead of aborting them: the agents extension
extracts the running records at `session_shutdown` (reason `fork`) and adopts
them on the replacement's `session_start`, keyed by the outgoing session file
(per-session-keyed staging: a multi-session host never aborts one session's
handoff on another session's teardown). Agent ids stay stable —
`get_subagent_result` on a pre-fork id keeps working in the branch, and agents
that were still queued re-spawn under the replacement's concurrency cap.
Delivery semantics are preserved, not upgraded: background completions arrive
as notifications in the branch (including from a foreground agent detached
with Ctrl+B after the branch), while foreground and resumed agents keep their
usual surface — no completion notification, result reachable via
`get_subagent_result`. A Ferment worker's `submit_agent_report` is documented
against its record, so a report submitted after the branch is still accepted.

Starting a fresh session with `/new` behaves like switching to an unrelated
session (resume, the session picker): local subagents are stopped because a
clean-slate conversation never spawned them, with a notification naming how
many were stopped. The count names exactly what was aborted — queued and
running local background agents, never cloud agents that keep running on the
worker. Quitting the process aborts all local agents. In all cases remote
agents are only detached locally — their work on the worker continues and is
resumable; explicitly stopping a remote agent still cancels its remote turn.

In the TUI, Esc ends the turn but never stops a background agent by itself.
If local background agents (or background Bash commands) are still running,
Esc asks whether to stop them. **Keep running** is the default, and Esc in the
dialog keeps them running. **Stop all** (or `2`) aborts every local background
agent the dialog listed, queued or running, as a user stop: the completion notice is still
recorded, but it does not start a new parent turn. An agent counts as stopped
only once its run has ended. Stop all waits up to 5 seconds for all stopped
runs together, and shows `Stopping background work…` when the wait is longer
than half a second. An agent that has not ended by then is reported as
`1 agent is still stopping.`; its abort has already fired, so it is not offered
again. The stop applies to the attempt the dialog listed: if the agent is
resumed while the dialog is open, the new attempt keeps running, and its
completion wakes the model as usual. Cloud agents are not
listed and keep running. A queued cloud agent also stays queued and starts
later. Internal system agents (such as the Ferment grader) are not listed or
stopped either. Ctrl+X still stops the most recent background agent. It is not a user
stop, so its completion starts a new parent turn, as before.
See [bash-commands.md](bash-commands.md#stopping-background-commands).

Remote runs belong to their originating session. Resuming that session reattaches
to work still running on the worker, or restores a saved result and its completion
menu. Finished output is persisted as `remote_run:state` with `completionPending`
and `result` until the menu is handled. Plain remote sessions are retired after
the menu, or after returning a foreground result; PR-intent sessions follow their review, steer, and terminal-action lifecycle.

With SSO, kimchi looks for workspaces and remote runs in the organization you picked at sign-in. Remote runs and workspaces created by older versions were created in your default organization. If one of them is not found, sign in again, pick your default organization, and resume it there.
