<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/kimchi-logo-dark.svg">
    <img alt="kimchi" src=".github/assets/kimchi-logo.svg" width="320">
  </picture>
</p>

<p align="center">
  <a href="https://discord.gg/UxdTZzxTKM"><img alt="Discord" src="https://dcbadge.limes.pink/api/server/UxdTZzxTKM?style=for-the-badge"></a>
  <a href="https://github.com/getkimchi/kimchi/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/getkimchi/kimchi?style=for-the-badge&color=FF521D"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/getkimchi/kimchi?style=for-the-badge"></a>
</p>

A coding agent CLI powered by [kimchi](https://kimchi.dev/). Built on the [pi-mono](https://github.com/badlogic/pi-mono) coding agent SDK, kimchi gives you an AI-powered development assistant in your terminal that connects to kimchi's LLM infrastructure.

![kimchi](./kimchi.png)

## Quick start

Install the latest release:

**Homebrew (macOS / Linux):**

```bash
brew install getkimchi/tap/kimchi
```

**Install script (macOS / Linux):**

```bash
curl -fsSL https://github.com/getkimchi/kimchi/releases/latest/download/install.sh | bash
```

The install script also adds Kimchi's work-reporting plugins to the official Claude Code and Codex CLIs it finds. They show what those sessions cost per pull request in the Kimchi console, using your Kimchi sign-in, and leave your inference settings unchanged. Kimchi's updates keep them current. To remove them, run `kimchi-bridge uninstall both`.

**PowerShell (Windows):**

```powershell
irm https://github.com/getkimchi/kimchi/releases/latest/download/install.ps1 | iex
```

The one-liner runs the installer in memory, so the PowerShell execution policy does not apply to it. If you instead downloaded `install.ps1` and want to run it as a file (blocked by the default `Restricted` policy), use:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

The bypass applies only to this invocation and does not change your system-wide execution policy. Then configure your API key and launch:

```bash
kimchi setup   # one-time interactive setup
kimchi         # launch the coding agent
```

Run `kimchi --help` to see all available subcommands and flags.

## Models

### Model selection

The supported model list is fetched at startup from the kimchi metadata service. Use `/model` or `ctrl+p` in the interactive CLI to switch between available models.

All work runs on the selected model, and the status line shows it. The subagent tool remains available if you explicitly ask the agent to delegate.

## Tags

Kimchi supports tagging LLM requests for usage tracking and cost attribution. Tags are included with every request and displayed in the status line, grouped by key with color coding.

### Commands

| Command | Description |
|---------|-------------|
| `/tags` | List all active tags |
| `/tags add key:value ...` | Add one or more tags (e.g., `/tags add project:myapp team:backend`) |
| `/tags remove tag ...` | Remove one or more user-defined tags |
| `/tags clear` | Remove all user-defined tags |

### Tag format

Tags use `key:value` format. Key and value must start and end with alphanumeric characters (middle characters may include `-`, `_`, `.`), each 64 characters max, 10 tags total.

### Tag defaults hierarchy

Default tags are resolved from three sources, strongest first:

1. `KIMCHI_TAGS` environment variable (comma-separated)
2. Project config — the nearest `.kimchi/tags.json` found walking up from the working directory (so monorepo subdirectories pick up the repo-level file)
3. Global config — `~/.config/kimchi/tags.json`

```bash
export KIMCHI_TAGS="team:backend,project:api"
```

Sources are unioned; when two sources define the same tag key, the stronger source's value wins. Default tags are shown with an `[env]`, `[project]`, or `[global]` marker in the `/tags` list; user-added tags show as `[user]`.

### Auto-tags

Two tags are added automatically to every request and do not count toward the 10 tag limit:

- `model:{model_id}` -- the model handling the request
- `phase:plan` in plan mode, `phase:build` in every other permission mode

### Persistence

User-defined tags (added via `/tags add`) are persisted with the session: once a session has its own tag set (created by any `/tags add`, `/tags remove`, or `/tags clear`), it fully overrides the defaults above and is restored when the session resumes. `KIMCHI_TAGS` must be set per session; it is the strongest source while present.

## Ferment

Ferment (formerly Ferment V2) is the branch-scoped objective controller behind `/ferment`. It keeps one objective active across turns, uses the normal Todo tools for tactical work, and does not create legacy Ferment phases, workers, or worktrees. See the [Ferment runtime guide](docs/ferment-v2.md) for the lifecycle and persistence contract.

Ferment is on by default. Its resource is `extensions.ferment`; turn it off under `/resources` if you do not want it. The previous Ferment (V1) is now the legacy Ferment under `/ferment-legacy` (see below).

If you turned Ferment V2 on and the old Ferment off (`extensions.ferment-v2: true` and `extensions.ferment: false`), Ferment is now off for you, because `extensions.ferment` now names the new Ferment. Turn it back on with: `kimchi resources enable extensions.ferment`.

An organization policy that locks `extensions.ferment-v2` off still locks Ferment off. Only a lock (on or off) that the organization sets on `extensions.ferment` itself replaces it. A plain on or off default there does not, because before the rename that entry was about the legacy Ferment. Other old settings for `extensions.ferment-v2` no longer apply.

> **Old V1 commands.** `/ferment` no longer runs V1 subcommands. A bare V1 word such as `/ferment list` or `/ferment exit` shows a hint and starts nothing. Any other text, including V1 forms with arguments such as `/ferment delete <name>`, is a new objective and starts an autonomous run. To use V1, enable `extensions.ferment-legacy`, restart, and use `/ferment-legacy`.

| Command | Description |
|---------|-------------|
| `/ferment <objective>` | Create an objective, or confirm replacement of an unfinished Ferment run |
| `/ferment --tokens <n\|k\|m> <objective>` | Create an objective with a token budget, such as `--tokens 50k` |
| `/ferment` | Show the current objective, status, revision, and latest completion evaluation |
| `/ferment edit [objective]` | Edit in place and redirect work to the new revision |
| `/ferment pause` | Stop automatic continuation without aborting a running tool |
| `/ferment resume` | Reactivate the current run |
| `/ferment clear` | Clear the run from the current session branch |

Ferment state is stored in the native session journal, so restart, resume, rewind, and fork follow the selected branch. An old turn cannot update an edited or replaced run because model updates must match both its ID and revision.

At `turn_end`, Ferment checkpoints the current session's assistant usage and active time. Reaching a token budget stops continuation before evaluation and changes the run to `budget_limited`. At the later settled checkpoint, an executing verifier subagent (read/bash/grep/find/ls, unlimited turns and duration) returns `met`, `impossible`, or `continue` only while the pending-input, tool-availability, identity, and stop-condition gates permit. The `fermenting time` counter counts active agent turns; cancellation, repeated errors, unchanged continuation, or evaluator unavailability pause the run. Runtime accounting is for the current session; the Terminal-Bench adapter separately aggregates valid usage from all discovered session files, including nested or child files.

Ferment directs the agent to track tactical progress in the normal Todos widget. `update_ferment_v2 complete` records an optional runtime completion claim and ends the working turn; it never completes the run by itself. The claim response stays hidden while evaluation runs. In interactive mode, a `met` verdict still requires a visible, fully completed Todo list for the current revision; headless mode has no visible widget and may proceed directly from evidenced `met`. Both start one buffered final-answer turn. `update_ferment_v2 blocked` remains immediate. Regular work tools remain available while the list is created or reconciled.

Evaluation details stay out of the visible transcript. `/ferment` shows the evaluation count, latest verdict/reason, and the verifier usage breakdown; the executing verifier runs on the first usable model from `evaluatorModels` that is not the implementer's session model, in a hidden child session that executes checks in the working tree. Todo observations are valid only for the current session, Ferment ID, and revision. User objective and Todo mutations wait for active work to settle before changing that state.

### Settings

Ferment's policy numbers are adjustable. Edit `~/.config/kimchi/harness/settings.json` directly, under a single `fermentV2` key (the stored name is unchanged):

```json
{
  "fermentV2": {
    "autoResume": true,
    "maxUnchangedContinuations": 3,
    "maxConsecutiveErrors": 3,
    "defaultTokenBudget": 200000,
    "evaluatorModels": ["kimchi-dev/glm-5.3", "kimchi-dev/kimi-k3"]
  }
}
```

| Key | Default | Description |
|-----|---------|-------------|
| `autoResume` | `true` | Whether to automatically queue a continuation turn for a resumed active Ferment run on session start. |
| `maxUnchangedContinuations` | `3` | Consecutive continuation turns without recorded progress before the Ferment run pauses itself. |
| `maxConsecutiveErrors` | `3` | Consecutive agent-error turns before the Ferment run pauses itself. |
| `defaultTokenBudget` | unset | Token budget applied to `/ferment <objective>` when `--tokens` isn't given. An explicit `--tokens` always overrides this. |
| `evaluationTimeoutMs` | unset | Optional wall-clock cap on one executing-verifier run, in milliseconds. Default: no cap. A timed-out verifier run is not retried. |
| `evaluatorModels` | `["kimchi-dev/glm-5.3", "kimchi-dev/kimi-k3"]` | Ordered model refs for the executing verifier. The first usable entry that is not the implementer's session model wins; the session model is the fallback. |

Only non-default values need to be specified; missing or invalid keys fall back to their default rather than failing the extension. The full verifier evidence, integrity-guard, and failure-handling rules are in the [runtime guide](docs/ferment-v2.md).

## Legacy Ferment (V1) -- cross-session project management

> **Legacy.** This section describes Ferment V1, now the legacy Ferment under `/ferment-legacy` and the experimental resource `extensions.ferment-legacy`. It is off by default and will be removed in a later release. Turn it on with `kimchi resources enable extensions.ferment-legacy` (or under `/resources` → **Experimental**), then restart Kimchi. `/ferment` runs the new Ferment described above. If your organization locks `extensions.ferment` off, the legacy Ferment is locked off too, unless the organization sets its own policy for `extensions.ferment-legacy`.

Legacy Ferment is Kimchi's progressive-refinement project mode for multi-session work. Instead of starting from scratch each chat, Ferment persists a structured plan (goal, phases, steps) as a JSON state file.

### Quick start

With `extensions.ferment-legacy` enabled, inside an active session:

```
/ferment-legacy new "Build Tetris"    # create a ferment
/ferment-legacy auto                   # keep going until done or blocked
```

### Concepts

- **Ferment** -- the top-level project (e.g. "Build Tetris", "Auth rewrite")
- **Phase** -- a milestone within the project (e.g. "Canvas & Grid", "Movement")
- **Step** -- a single executable task within a phase (e.g. "Create index.html")
- **Decision** -- an architectural choice recorded for posterity
- **Memory** -- a gotcha, convention, or pattern encountered during work

### State machine

All lifecycle transitions are validated by a deterministic finite state machine that enforces valid state changes and prevents illegal operations (e.g. completing a step before it starts, skipping an already-completed phase).

```
draft -> planned -> running -> [paused] -> complete
```

1. **draft** -- created via `/ferment-legacy new`, agent collects goal and phases conversationally
2. **planned** -- `scope_ferment` sets goal, criteria, constraints, phase breakdown
3. **running** -- `activate_ferment_phase` starts a phase, agent executes steps
4. **paused** -- user intervention required, or paused with `/ferment-legacy pause`
5. **complete** -- all phases terminal

### Continuation policy

Controls whether the active ferment advances across phase boundaries.

| Policy | Behavior | Command |
|--------|----------|---------|
| **manual** | Ask before moving to the next phase | `/ferment-legacy manual` |
| **automated** | Keep going until complete, blocked, paused, or user input is needed | `/ferment-legacy auto` |

Pause/resume is separate: `/ferment-legacy pause` stops the ferment, `/ferment-legacy resume` continues it using the current policy. `/ferment-legacy exit` leaves Ferment mode without deleting or abandoning the ferment; planned/running work is paused first, active Ferment UI/tools are cleared, and you can later select it from `/ferment-legacy list` or `/ferment-legacy switch`.

### Commands

| Command | Description |
|---------|-------------|
| `/ferment-legacy` | Start a new ferment via prompt |
| `/ferment-legacy new "Name"` | Create new ferment |
| `/ferment-legacy switch <id>` | Resume by ID prefix or name |
| `/ferment-legacy delete <id>` | Delete permanently |
| `/ferment-legacy export` | Export stats to JSON |
| `/ferment-legacy progress` | Open phase/step navigator overlay |
| `/ferment-legacy manual` | Set manual continuation policy |
| `/ferment-legacy auto` | Set automated continuation policy |
| `/ferment-legacy pause` | Pause the active ferment lifecycle |
| `/ferment-legacy resume` | Resume the active ferment lifecycle |
| `/ferment-legacy exit` | Leave Ferment mode without deleting the ferment |

### Recovery

Every session writes a `ferment_reference` entry in the session log. On next start, the harness reads this entry and resumes from the exact state.

```
# Day 1
/ferment-legacy new "Build Tetris"
# ... agent works, crashes, terminal closes ...

# Day 2: start kimchi in the same project
/ferment-legacy switch "Build Tetris"
# -> Rehydrates state, continues Phase 2 exactly where it left off
```

### Where state lives

```
.kimchi/
  ferments/
    <uuid>.json          -- snapshot (machine-readable plan state)
    <uuid>.events.jsonl  -- append-only audit log of every transition
  sessions/
    <timestamp>.jsonl    -- chat history + tool calls
```

Every mutation is persisted as an append-only event with pre/post state hashes, enabling full auditability. Stats (phase/step counts, timing, model usage, grade distributions) are computed on demand from the snapshot and exported via `/ferment-legacy export`.

For full documentation see `docs/ferment.md` and `docs/ferment-storage-schema.md`.

## LSP Integration

kimchi ships with built-in Language Server Protocol (LSP) support, giving the agent type-aware code intelligence. The extension loads by default — no configuration required.

### Supported languages

| Language | Server | Install |
|---|---|---|
| TypeScript / JavaScript | `typescript-language-server` | `npm i -g typescript-language-server typescript` |
| Go | `gopls` | `go install golang.org/x/tools/gopls@latest` |

Servers are auto-detected via `which` on `PATH`. If a server binary is not found, the corresponding tools are silently unavailable.

### Tools

| Tool | Description |
|---|---|
| `lsp_diagnostics` | Get type errors, warnings, and linter diagnostics for a file |
| `lsp_hover` | Get type information and documentation for a symbol at a position |
| `lsp_definition` | Navigate to the definition of a symbol (supports `typeDefinition` and `implementation` variants) |
| `lsp_references` | Find all references to a symbol across the codebase |
| `lsp_rename` | Atomically rename a symbol across all files |

The agent is prompted to prefer LSP tools over text-based alternatives (e.g., `lsp_definition` over `grep` for navigating to definitions). File changes made via `edit`, `write`, or `read` are automatically synced to the language server.

### Status bar

When LSP servers are active, the status bar shows the server name(s) and current diagnostic error count (e.g., `LSP: typescript-language-server (3 diags)`).

## Remote Sessions

Hand off an in-progress session to a cloud sandbox with `/teleport` — the agent keeps running when you close your laptop, switch machines, or hand off to a teammate. Resume from the CLI, the Kimchi console, or VS Code.

> **Requires Kimchi CLI v0.1.52+.** Check with `kimchi --version`, update with `kimchi update`. Not available on Windows.

```bash
/teleport
```
### Commands

| Command | Description |
|---------|-------------|
| `/teleport [name] [flags]` | Rsync working tree to a cloud sandbox and foreground it |
| `/remote-sessions` | Browse all workspaces and sessions; reattach with Enter |
| `/sync up\|down --workspace <name> --source <path> --target <path>` | Push or pull files without restarting the session |
| `/terminal [name-or-id]` | Open a raw SSH shell on the sandbox |


### `/teleport` flags

| Flag | Description |
|------|-------------|
| `--workspace <id\|name>` | Reuse an existing workspace instead of creating a new one |
| `--git-repo <url>` | Clone from a git URL instead of rsyncing local files |
| `--branch <branch>` | Branch to check out after cloning (requires `--git-repo`) |
| `--allow-dirty` | Proceed with uncommitted changes |
| `--force` | Override the 5 GB workspace size limit |
| `--no-git-token` | Skip git credentials prompt |
| `--skip-session` | Start remote agent fresh (don't upload current session history) |

### Workspace templates (`kimchi_workspace.yaml`)

Declare how the sandboxes your project creates should be shaped — workspaces minted by `/teleport` and headless cloud agents alike — in a `kimchi_workspace.yaml` at the **root of your project**:

```yaml
# kimchi_workspace.yaml — safe to commit; no secrets belong here
resources:
  cpu: "250m"
  memory: "1Gi"
  pvcSize: "20Gi"
dependencies:
  - jq
  - node@22
egressPolicy:
  denyByDefault: true
  allowed:
    - github.com:443
    - registry.npmjs.org
  denied:
    - 10.0.0.0/8
```

- **`resources`** — CPU, memory, and disk requests as Kubernetes quantity strings (`500m`, `1Gi`, `20Gi`) — quote them: unquoted plain numbers (`cpu: 2`) are read as numbers by YAML and refused, naming the field. Omit a field to inherit the org default.
- **`dependencies`** — CLI tools installed in the sandbox at boot, in the form `[registry:]tool[@version]` (e.g. `"jq"`, `"node@22"`, `"prettier@latest"`). Up to 50 unique entries.
- **`egressPolicy`** — outbound network policy enforced by the in-pod sidekick proxy. `allowed`/`denied` entries are lowercase domains (optionally a leading `*.` wildcard) or IPv4/IPv6 CIDRs, each optionally suffixed with `:<port>`; `denied` always wins. **`denyByDefault` omitted means fail-closed**: only `allowed` destinations pass. Set `denyByDefault: false` explicitly for the default-allow posture (everything passes except `denied`).

Unknown fields inside a section are refused rather than silently ignored, and invalid values stop the command before anything is sent, naming the offending field. When you run kimchi from a subdirectory, the file is looked up walking toward the repository root.

Templates apply **only when a workspace is created** — resources are immutable once provisioned, and dependencies/egress policy are applied at boot of the first pod. Editing the file later won't change an existing workspace: delete it (`/remote-sessions`) and re-teleport to pick up new values.

Once teleported, you're in the **PTY overlay** — a fullscreen tabbed terminal. Use `Ctrl+B c` / `n` / `p` to open and switch tabs. Press `Ctrl+D` to drop back to local kimchi; the sandbox and agent keep running.

For full documentation see [docs.kimchi.dev/docs/coding-remote-sessions](https://docs.kimchi.dev/docs/coding-remote-sessions).

## Configuration

### Authentication

The API key is resolved in this order:

1. `KIMCHI_API_KEY` environment variable (takes precedence)
2. `~/.config/kimchi/config.json` field `api_key`

Run `kimchi setup` for an interactive first-time configuration.

### CAST AI SSO login

`kimchi login` offers **Sign in with SSO** as the recommended login option: a standard OAuth 2.0 Authorization Code + PKCE (S256) browser login against the CAST AI Auth0 tenant of the selected region. The resulting credential (with a refresh token) is stored in the harness `auth.json`, and expired access tokens are refreshed automatically — including in remote/ACP sessions — with no re-login.

After sign-in, Kimchi lists the organizations available to your CAST AI account and asks you to pick one (a single-organization account is selected automatically; long lists are paged ten at a time). The selected organization is stored with the credential and sent as the `X-CastAi-Organization-Id` header on every gateway request; organization-scoped credentials are refreshed non-interactively, so long-running sessions keep working without re-login.

On SSH/headless machines, complete the login by pasting the final redirect URL into the prompt shown in the terminal instead of relying on the loopback callback.

The sign-in flow uses a fixed loopback callback at `http://localhost:8765/callback` (the redirect URI registered with the Auth0 application); only one CAST AI sign-in can run at a time per machine.

The SSO flow can be pointed at any authorization server (e.g. a dev tenant) through environment overrides:

| Variable | Purpose |
| --- | --- |
| `KIMCHI_OAUTH_CLIENT_ID` / `KIMCHI_OAUTH_CLIENT_ID_<REGION>` | OAuth client id (per-region value wins) |
| `KIMCHI_OAUTH_AUTHORIZE_URL` | Override the authorize endpoint |
| `KIMCHI_OAUTH_TOKEN_URL` | Override the token endpoint |
| `KIMCHI_ORGANIZATIONS_URL` | Override the user-organizations listing |
| `KIMCHI_OAUTH_AUDIENCE` | Optional `audience` parameter for both endpoints |
| `KIMCHI_OAUTH_USE_ID_TOKEN` | `1` (default) sends the ID token to the gateway, `0` sends the access token |

### Agent config

Kimchi stores its configuration (settings, sessions, models) under:

```
~/.config/kimchi/harness/
```

### TUI wheel-scroll speed

Mouse-wheel scroll speed in fullscreen mode is configurable via `tui.wheelScrollLines` (synced to pi's `fullscreenWheelScrollLines` setting) — see [docs/tui-wheel-scroll.md](docs/tui-wheel-scroll.md).

### TUI transcript timestamps

Optional datetime labels for prompts, responses, completed tools, and other transcript events are disabled by default. Enable them with `/timestamps on` for an immediate in-session redraw, or `kimchi config set tui.timestamps on` for the next TUI start. Timestamps use the system timezone unless `tui.timezone` is set to `UTC` or an IANA zone — see [docs/tui-timestamps.md](docs/tui-timestamps.md).

### Reply language

Kimchi answers in the language you write in. To pin it instead (useful when a model drifts in mixed-language sessions), run `kimchi config set language ko` or `/language ko` in a session; `auto` unpins — see [docs/response-language.md](docs/response-language.md).

### Context files

You can provide custom instructions that are injected into the system prompt on every session. Kimchi discovers two kinds of context files:

**Global** — applied to every session, regardless of project:

```
~/.claude/CLAUDE.md
~/.config/kimchi/harness/AGENTS.md
```

Place rules that apply everywhere (e.g., your name, code style preferences, or global tool defaults) in these files. They are loaded in the order shown, before any project-level files.

- `~/.claude/CLAUDE.md` is your Claude Code global file (`$CLAUDE_CONFIG_DIR/CLAUDE.md` if that is set). Turn it off with `kimchi resources disable extensions.claude-code-instructions`.
- An `AGENTS.local.md` next to `AGENTS.md` is appended to it.

**Project-level** — applied when working in a specific directory tree. Kimchi walks from the working directory up to the filesystem root and collects one context file per directory:

```
AGENTS.md
CLAUDE.md
```

Per directory, `AGENTS.md` takes priority over `CLAUDE.md`. A `.local.md` variant (e.g. `AGENTS.local.md`) is appended to its primary file for user-specific, gitignored overrides.

When both global and project files exist, global instructions appear first in the prompt, followed by ancestor directories, and finally the working directory. This means project-level rules can refine or override global ones.

### Packages

Kimchi supports native Pi packages. `kimchi install npm:<package>` installs a package only for Kimchi, while `pi install npm:<package>` keeps the package owned by the original Pi harness. Kimchi can also load original Pi packages through the **Pi package lookup** resource, so both CLIs can use Pi packages without sharing Kimchi's install scope.

If the same package is installed in both places, the Kimchi install wins. Disable original Pi package lookup with:

```bash
kimchi resources disable extensions.pi-package-lookup
```

Update packages with:

```bash
kimchi update                       # update installed packages, then Kimchi itself
kimchi update --extensions          # update installed packages only
kimchi update context-mode          # update one package by source or display name
kimchi update self                  # update Kimchi itself only
kimchi update v1.2.3                # install a specific Kimchi release (downgrades work too)
kimchi update v1.2.3-rc.1           # install a release candidate
kimchi update --canary              # install the latest canary build from master
```

Self-update checks call the GitHub API, which allows only 60 unauthenticated
requests per hour per IP. When a token is available — from `GITHUB_TOKEN` or
`GH_TOKEN`, or the gh CLI's stored credential — kimchi sends it along and
gets GitHub's 5,000/hour budget instead. A bad token is detected (401) and
retried unauthenticated, so a stale token never blocks an update.


### HTTP proxy

Kimchi respects `HTTP_PROXY` / `HTTPS_PROXY` environment variables for network requests.

### Hooks

Users can add custom Bash hooks to rewrite or block shell commands before they run. Global hooks live in `~/.config/kimchi/harness/hooks/bash/`; project hooks live in `.kimchi/hooks/bash/` and default to disabled until enabled from `/resources` or `kimchi resources enable ...`.

See `docs/hooks.md` for the hook protocol and examples.

### Migrating from another coding agent

On first run, kimchi looks for an existing **Claude Code**, **OpenCode**, or **Cursor** installation and offers to migrate its MCP servers. If anything is migratable you will see a one-shot prompt:

```
+  Claude Code + OpenCode + Cursor configuration found
|
|  MCP servers: filesystem, github, ripgrep
|  Claude Code skills: 4 in ~/.claude/skills
|  OpenCode skills: 2 in ~/.config/opencode/skills
|  Cursor skills: 3 in ~/.cursor/skills
|
*  Migrate MCP servers to Kimchi?
|  * Migrate now
|  * Skip this time
|  * Never ask again
```

Discovered MCP servers are merged into `~/.config/kimchi/harness/mcp.json`. Existing Kimchi entries always win on name collisions, so re-running the migration is safe.

The prompt is only shown when something is actually worth migrating. If neither agent is installed or both are empty, the wizard skips silently.

#### Sources scanned

| Agent | Config files (read in order, results merged) | Skills directory |
|---|---|---|
| Claude Code | `~/.claude.json` (top-level `mcpServers` + per-project `projects[*].mcpServers`) | `~/.claude/skills/` |
| OpenCode | `$OPENCODE_CONFIG`, then `~/.config/opencode/opencode.json`, `opencode.jsonc`, `config.json`, `~/.opencode.json` | `~/.config/opencode/skills/` |
| Cursor | `~/.cursor/mcp.json`, then `~/.config/cursor/mcp.json` | `.cursor/skills/`, then `~/.cursor/skills/` |

For OpenCode, both the modern (`mcp` block) and legacy Go-binary (`mcpServers` block) schemas are supported. Servers with `enabled: false` are skipped. For Cursor, servers with `disabled: true` are skipped.

#### Conflict resolution

When the same MCP server name appears in multiple sources:

1. **Within one agent**: earlier files win; project-level entries win over top-level (Claude Code); modern `mcp` block wins over legacy `mcpServers` (OpenCode); `~/.cursor/mcp.json` wins over `~/.config/cursor/mcp.json` (Cursor).
2. **Across agents**: Claude Code wins over OpenCode, which wins over Cursor.
3. **Against existing Kimchi config**: your entries in `~/.config/kimchi/harness/mcp.json` always win.

#### "Never ask again"

Stored in `~/.config/kimchi/config.json` (`migrationState: "skip-forever"`). Delete that field to re-trigger the prompt. Adding support for another agent is a small change -- drop a new definition into `src/agent-discovery/agents/` and append it to the registry.

### Extensions

#### Plannotator (interactive plan review)

[Plannotator](https://github.com/backnotprop/plannotator) is a third-party Pi extension that opens a browser-based UI for reviewing and annotating a plan whenever the agent submits one, as an alternative to the native terminal plan-review menu.

Install it like any other package:

```bash
kimchi install npm:@plannotator/pi-extension
```

Plannotator pops up automatically whenever the agent calls the plan-mode `submit_plan` tool in an interactive session — no extra configuration needed. It races against Kimchi's native terminal plan-review menu; whichever you respond to first wins, and the other is cancelled. It stays silent (does not pop up) for:

- non-interactive sessions (`--print`/`-p`, `--mode json|rpc`)
- subagent sessions (delegated work spawned via `extensions.agents`)

If it never shows up, confirm it's installed with `kimchi list` and check `packages` in `~/.config/kimchi/harness/settings.json`.


## Development

### Prerequisites

- Node.js 22 (LTS)
- [Bun](https://bun.sh/) (dev server and binary compilation)
- [corepack](https://nodejs.org/api/corepack.html) enabled (`corepack enable`)
- pnpm (installed automatically via corepack)

### Quick setup

```bash
./scripts/dev-startup.sh
```

This script checks and installs node, pnpm, and bun if missing, initializes git submodules, runs `pnpm install`, copies resources, and starts the harness with `pnpm run dev`.

### Manual setup

```bash
git clone git@github.com:getkimchi/kimchi.git
cd kimchi
# Currently a no-op (no submodules after superpowers removal); kept for future use
git submodule update --init --recursive
corepack enable
pnpm install
```

### Commands

| Command | Description |
|---------|-------------|
| `pnpm run build` | Compile TypeScript to `dist/` and copy theme assets |
| `pnpm run dev` | Run the CLI locally via Bun |
| `pnpm run check` | Biome lint + TypeScript type check |
| `pnpm run lint` | Biome lint only |
| `pnpm run lint:fix` | Biome lint with auto-fix |
| `pnpm run test` | Run tests with vitest |
| `pnpm run test:smoke` | End-to-end smoke tests |

### Running locally

Propagate resources before first run:

```bash
node ./scripts/copy-resources.js --dev
```

Run the CLI directly via Bun:

```bash
pnpm run dev
```

Or build a standalone binary:

```bash
pnpm run build:binary
./dist/bin/kimchi
```

### Project structure

```
src/
  entry.ts              -- Entry point
  cli.ts                -- CLI logic & harness initialization
  cli-args.ts           -- Argument parsing
  config.ts             -- Auth & config loading
  models.ts             -- Model metadata fetching & registration
  setup-wizard.ts       -- First-run wizard
  commands/             -- CLI subcommands (setup, login, config, update, ...)
  extensions/           -- Agent extensions
    agents/             -- Subagent system (personas, manager, memory)
    orchestration/      -- Task classification, model registry, delegation
    ferment/            -- Ferment lifecycle tools & UI
    mcp-adapter/        -- MCP server integration
    permissions/        -- Tool auth flows
    behaviours/         -- Contextual prompt behaviours
    web-fetch/          -- Web content fetching
    web-search/         -- Web search
    lsp/                -- Language Server Protocol
    login/              -- OAuth flows
    onboarding/         -- Session mode startup wizard
  ferment/              -- Ferment state machine, event store, stats
  modes/
    interactive/        -- TUI harness
    acp/                -- JSON-RPC over stdio (IDE integration)
    teleport/           -- Remote session multiplexing
  agent-discovery/      -- Detection & migration of other coding agents
  config/               -- Config loading & merging
  auth/                 -- API key management
  utils/                -- Shared helpers
```

## Benchmarking

The `benchmark/` directory contains tools for smoke-testing kimchi sessions and auditing their quality.

- **Manual benchmarks** (`benchmark/manual/`) -- run predefined tasks against different models and compare results. See `benchmark/manual/README.md`.
- **Terminal-bench-2** (`benchmark/terminal-bench-2/`) -- run the [terminal-bench](https://www.harborframework.com/) suite (89 tasks) against kimchi inside Docker containers. See `benchmark/terminal-bench-2/README.md`.
- **Session audit** (`benchmark/audit-session/`) -- audit a completed session for phase discipline, code quality, architecture, testing, model alignment, and cost efficiency. See `benchmark/audit-session/README.md`.

## Release

Standalone binaries are built automatically by GitHub Actions when a version tag is pushed (`v*`). Binaries are compiled with `bun build --compile` and require no runtime on the user's machine.

Supported platforms:

- macOS (amd64, arm64)
- Linux (amd64, arm64)
- Windows (amd64)

Release assets follow the naming convention `kimchi_{os}_{arch}.tar.gz` for macOS/Linux and `kimchi_windows_amd64.zip` for Windows, with a `checksums.txt` (SHA256) for verification.

Windows build and local VM testing notes live in [`docs/windows/README.md`](docs/windows/README.md).

## License

[Apache License 2.0](LICENSE) -- see [CONTRIBUTING.md](CONTRIBUTING.md) for the CLA and contributor guidelines.
