<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/kimchi-banner-dark.svg">
    <img alt="Kimchi — terminal coding agent" src=".github/assets/kimchi-banner-light.svg" width="472">
  </picture>
</p>

<p align="center">
  <a href="https://discord.gg/UxdTZzxTKM"><img alt="Discord" src="https://dcbadge.limes.pink/api/server/UxdTZzxTKM?style=for-the-badge"></a>
  <a href="https://github.com/getkimchi/kimchi/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/getkimchi/kimchi?style=for-the-badge&color=FF521D"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/getkimchi/kimchi?style=for-the-badge"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#models">Models</a> ·
  <a href="#ferment--from-objective-to-watched-pr">Ferment</a> ·
  <a href="#lsp-integration">LSP</a> ·
  <a href="#remote-execution">Remote workspaces</a> ·
  <a href="docs/extensions/factories.md">Factories</a> ·
  <a href="#configuration">Configuration</a>
</p>

**[Kimchi](https://kimchi.dev/) is an AI coding agent in your terminal**, built on [pi-mono](https://github.com/badlogic/pi-mono). Run interactive or headless sessions with Kimchi's `auto` model — picking the best model for each prompt — plus built-in LSP intelligence, objective-to-PR `/ferment` runs, subagents, MCP tools, remote workspaces, and per-PR cost attribution.

<p align="center">
  <img alt="Kimchi terminal session" src=".github/assets/kimchi-demo.svg" width="880">
</p>

| Capability | What it does | Entry point |
| --- | --- | --- |
| **Interactive & headless CLI** | Terminal UI, IDE ACP client support, `auto` model routing (or manual override), and scripted runs | `kimchi`, `/model`, [headless guide](docs/non-interactive-runs.md) |
| **Ferment** | Research, implement, self-review, open a PR/MR, and auto-repair CI & review threads | `/ferment`, `/ferment-v2`, [guide](docs/ferment.md) |
| **Built-in LSP & tools** | Zero-config type-aware navigation plus shell, subagents, skills, hooks, and MCP | Loaded by default, [MCP connectors](docs/mcp-gateway-connectors.md) |
| **Remote workspaces & factories** | Spin up cloud workspaces (`kimchi_workspace.yaml`) and manage organization factories | `/remote-workspaces`, [factories panel](docs/extensions/factories.md) |
| **Tags & PR cost tracking** | Tag requests and attribute agent cost per pull request across Kimchi, Claude Code, Codex, and OMP | `/tags`, [cost reporting](docs/pr-cost-reporting.md) |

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

The install script also adds Kimchi's work-reporting plugins to the official Claude Code, Codex and OMP CLIs it finds. They show what those sessions cost per pull request in the Kimchi console, using your Kimchi sign-in, and leave your inference settings unchanged. Kimchi's updates keep them current. To remove them, run `kimchi-bridge uninstall all`.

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

By default, Kimchi uses the `auto` model, which picks the best model based on each prompt. The supported model list is fetched at startup from the kimchi metadata service — use `/model` or `ctrl+p` in the interactive CLI to switch to a specific model.

All work runs on the active model (`auto` or a manual selection), and the status line shows it. The subagent tool remains available if you explicitly ask the agent to delegate.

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

## Ferment V2

Ferment V2 is an experimental, branch-scoped objective controller. It keeps one objective active across turns, uses the normal Todo tools for tactical work, and does not create Ferment phases, workers, or worktrees. See the [Ferment V2 runtime guide](docs/ferment-v2.md) for the lifecycle and persistence contract.

Enable **Ferment V2** under `/resources` → **Experimental**, then restart Kimchi. It is disabled by default.

| Command | Description |
|---------|-------------|
| `/ferment-v2 <objective>` | Create an objective, or confirm replacement of an unfinished Ferment V2 run |
| `/ferment-v2 --tokens <n\|k\|m> <objective>` | Create an objective with a token budget, such as `--tokens 50k` |
| `/ferment-v2` | Show the current objective, status, revision, and latest completion evaluation |
| `/ferment-v2 edit [objective]` | Edit in place and redirect work to the new revision |
| `/ferment-v2 pause` | Stop automatic continuation without aborting a running tool |
| `/ferment-v2 resume` | Reactivate the current run |
| `/ferment-v2 clear` | Clear the run from the current session branch |

Ferment V2 state is stored in the native session journal, so restart, resume, rewind, and fork follow the selected branch. An old turn cannot update an edited or replaced run because model updates must match both its ID and revision.

At `turn_end`, Ferment V2 checkpoints the current session's assistant usage and active time. Reaching a token budget stops continuation before evaluation and changes the run to `budget_limited`. At the later settled checkpoint, an executing verifier subagent (read/bash/grep/find/ls, unlimited turns and duration) returns `met`, `impossible`, or `continue` only while the pending-input, tool-availability, identity, and stop-condition gates permit. The `fermenting time` counter counts active agent turns; cancellation, repeated errors, unchanged continuation, or evaluator unavailability pause the run. Runtime accounting is for the current session; the Terminal-Bench adapter separately aggregates valid usage from all discovered session files, including nested or child files.

Ferment V2 directs the agent to track tactical progress in the normal Todos widget. `update_ferment_v2 complete` records an optional runtime completion claim and ends the working turn; it never completes the run by itself. The claim response stays hidden while evaluation runs. In interactive mode, a `met` verdict still requires a visible, fully completed Todo list for the current revision; headless mode has no visible widget and may proceed directly from evidenced `met`. Both start one buffered final-answer turn. `update_ferment_v2 blocked` remains immediate. Regular work tools remain available while the list is created or reconciled.

Evaluation details stay out of the visible transcript. `/ferment-v2` shows the evaluation count, latest verdict/reason, and the verifier usage breakdown; the executing verifier runs on the first usable model from `evaluatorModels` that is not the implementer's session model, in a hidden child session that executes checks in the working tree. Todo observations are valid only for the current session, Ferment V2 ID, and revision. User objective and Todo mutations wait for active work to settle before changing that state.

### Settings

Ferment V2's policy numbers are adjustable. Edit `~/.config/kimchi/harness/settings.json` directly, under a single `fermentV2` key:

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
| `autoResume` | `true` | Whether to automatically queue a continuation turn for a resumed active Ferment V2 run on session start. |
| `maxUnchangedContinuations` | `3` | Consecutive continuation turns without recorded progress before the Ferment V2 run pauses itself. |
| `maxConsecutiveErrors` | `3` | Consecutive agent-error turns before the Ferment V2 run pauses itself. |
| `defaultTokenBudget` | unset | Token budget applied to `/ferment-v2 <objective>` when `--tokens` isn't given. An explicit `--tokens` always overrides this. |
| `evaluationTimeoutMs` | unset | Optional wall-clock cap on one executing-verifier run, in milliseconds. Default: no cap. A timed-out verifier run is not retried. |
| `evaluatorModels` | `["kimchi-dev/glm-5.3", "kimchi-dev/kimi-k3"]` | Ordered model refs for the executing verifier. The first usable entry that is not the implementer's session model wins; the session model is the fallback. |

Only non-default values need to be specified; missing or invalid keys fall back to their default rather than failing the extension. The full verifier evidence, integrity-guard, and failure-handling rules are in the [runtime guide](docs/ferment-v2.md).

## Ferment — from objective to watched PR

Start an ordinary coding run with a researched scope, automatic PR creation, and follow-up repairs:

```text
/ferment add passwordless login and cover its callback flow
```

Ferment works in the terminal UI and IDE clients. The agent performs a short research gate, states the scope, implements the objective on a feature branch, reviews its own diff once, and opens a ready-for-review GitHub PR or GitLab MR. An existing PR keeps its title and body and receives one summary comment.

The verified PR is watched with `autoFix: true` and `mode: "all"`, covering CI failures and trusted review comments under the shared three-repair limit. ACP clients need the `prMonitoring` and `backgroundRuns` capabilities for the watch; the ordinary `/ferment` command and PR creation work without them.

Starting from default permission mode switches the session to auto without replacing the saved preference, and stays there after the run. Only organization policy and Plan mode refuse a new run; the model handles non-git directories and missing provider access during the task. If the agent is already processing, `/ferment` stores its objective and starts it at the next non-aborted settle; an aborted turn cancels the pending objective. A second run starts only after replacement is confirmed.

After a turn with `git push`, `gh pr create`, or `glab mr create`, Kimchi checks once for an open PR whose head is the local HEAD of the checkout the model published from (or the session directory) and is past the run's starting head. If nothing is found, the plain pending flag remains set and Kimchi tries once again at the next settle. Lookup failures and a model that stops without a PR stay silent and leave the run active until the session ends; ordinary resume requires a new `/ferment`, while `/reload` preserves continuity. Use a git worktree when unrelated uncommitted changes should remain isolated or when you want to continue other work while the PR is watched. New worktrees need their own dependency and ignored-file setup.

PR Watch does not repair merge conflicts and does not reply on review threads. After a restart, automatic repairs need a new grant unless automatic watching is enabled globally. Legacy V1 Ferment runs cannot be resumed or migrated.

See [docs/ferment.md](docs/ferment.md) for command guards, PR verification, ACP behavior, branch guidance, and known gaps.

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

## Remote execution

Use `/remote-workspaces` to browse cloud workspaces, open a shell, start a session, or reattach to one. Use `/sync` to copy files between your machine and a workspace.

You can also ask kimchi to run a task in the cloud, or choose to run a plan there. That remote agent works in the background and notifies you when it completes; you can then review its results or pull its changes back to your machine.

### Commands

| Command | Description |
|---------|-------------|
| `/remote-workspaces` | Browse your workspaces without waking them: open a shell, reattach, or start a new session |
| `/sync up\|down --workspace <name> --source <path> --target <path>` | Push or pull files without restarting the session |
| `/terminal [name-or-id]` | Open a raw SSH shell on the sandbox |

### Workspace templates (`kimchi_workspace.yaml`)

Declare how the sandboxes your project creates should be shaped in a `kimchi_workspace.yaml` at the **root of your project**:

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

Templates apply **only when a workspace is created** — resources are immutable once provisioned, and dependencies/egress policy are applied at boot of the first pod. Editing the file later won't change an existing workspace: delete it (`/remote-workspaces`) and create a new workspace to pick up new values.

Kimchi uses the file when it creates a workspace for a remote agent. The create wizard in `/remote-workspaces` uses it only when you pick **Default**, which it offers when your org has no templates. The row then reads "Default  from kimchi_workspace.yaml". A template replaces the file: a workspace gets either a template or the file's values, never both. If the file has errors, the wizard shows them and does not let you pick Default.

When you attach to a remote session, you're in the **PTY overlay** — a fullscreen tabbed terminal. Use `Ctrl+B c` / `n` / `p` to open and switch tabs. Press `Ctrl+D` to drop back to local kimchi; the sandbox and agent keep running.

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

If you accidentally install with npm or Yarn, remove the generated dependency tree and any ignored npm/Yarn lockfiles, then reinstall with Corepack's pnpm:

```bash
rm -rf node_modules package-lock.json yarn.lock
corepack pnpm install --frozen-lockfile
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
    teleport/           -- /terminal, /sync and /ssh-config for remote workspaces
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
