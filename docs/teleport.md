# Teleport

Teleport lets you spawn cloud sandboxes (workspaces) and run interactive PTY sessions inside them. You can open multiple sessions per workspace, sync files between your local machine and a sandbox, and switch between sessions with a tabbed terminal overlay.

## Availability

Teleport is available by default — its slash commands are exposed in every interactive session.

It is automatically disabled when kimchi runs inside a sandbox worker (detected via the `KIMCHI_SANDBOX` environment variable), since teleport is meant to spawn and connect into sandbox workspaces from your local machine.

## Prerequisites

- **A Kimchi sign-in.** Use an API key or SSO. Run `kimchi login` if you have not signed in yet.
- **rsync** — must be on your `PATH` for `/sync` and for `/teleport` when syncing a local workspace. Install with `brew install rsync` (macOS) or `apt install rsync` (Linux).

### Environment variables

| Variable | Description |
|---|---|
| `KIMCHI_REMOTE_ENDPOINT` | Override the remote API endpoint (advanced/internal use). Defaults to the region's API origin (`https://api.cast.ai` for the US region). |
| `KIMCHI_API_KEY` | Provide an API key without running `kimchi login`. The SSH proxy helper also receives an SSO token in this variable. |
| `KIMCHI_ORGANIZATION_ID` | SSO organization for the SSH proxy helper. In-app SSH and saved SSH aliases set it from your SSO sign-in. You rarely need to set it yourself. |

---

## Core concepts

Teleport introduces three concepts that every flow builds on.

### Workspace

A **workspace** is a provisioned cloud sandbox. It has a unique ID, a host nickname, and a status. Workspaces persist until you explicitly delete them. You can run multiple sessions inside a single workspace.

You reference a workspace by:
- Its full UUID (e.g. `ws-abc123…`)
- Its host nickname (the left-most label of its hostname, e.g. `mybox`)
- Its name (if you gave it one during provisioning)

### Session

A **session** is a named PTY terminal session running inside a workspace. Each session has its own shell, working directory, and message history. Sessions are long-lived — they keep running on the server after you disconnect.

### Tab

When you open a session through the PTY overlay, it appears as a **tab** in the tab bar at the top of the screen. Tabs can be:

- **Eager** — actively connected via WebSocket (the session you `/teleport`-ed into).
- **Lazy** — present in the tab bar but disconnected. The WebSocket opens only when you switch to the tab. This keeps socket usage low.

---

## Commands

### `/teleport`

Spawn a new workspace (or reuse an existing one), create a PTY session, and open the tabbed overlay.

```
/teleport [name] [flags]
```

**What it does:**

1. Checks pre-flight conditions (clean working tree, rsync available, workspace size under limit — unless overridden).
2. Prompts for a git token if a git remote is detected (see [Git credentials prompt](#git-credentials-prompt)).
3. Authenticates and provisions a cloud workspace.
4. If you are in a git repo and did not pass `--git-repo`, rsyncs your local workspace to the remote.
5. Sets your local git identity (`user.name`, `user.email`) on the sandbox.
6. Propagates git credentials to the sandbox.
7. Creates a new PTY session in the workspace.
8. Exports and uploads your current session history so the remote agent has full context (unless `--skip-session`).
9. Opens the **tabbed PTY overlay** wired to the new session.

If a workspace already exists for the given `--workspace` ref, it is reused; a new session is created inside it. If you pass `--git-repo`, rsync is skipped and the repo is cloned on the sandbox instead.

**Workspace setup dialog:**

Choosing **`+ new workspace`** in the workspace picker opens a single-page setup dialog before anything is provisioned. When your organization has workspace templates (curated presets fetched from the Kimchi API), the form leads with a searchable **Template** field: press enter to open the picker, type to filter by name or description, enter to apply (tab applies and moves on; picking `(none — manual configuration)` clears it). A selected template is expanded by the control plane at creation time — the manual fields below are ignored while one is selected (rendered dimmed, values kept so clearing the template restores them).

Without a template, the manual fields configure the workspace: resources (CPU, memory, PVC size as Kubernetes quantity strings such as `1500m` / `2Gi` / `20Gi`), dependencies (comma-separated tool references such as `jq, node@22`), and the egress policy (mode plus allowed/denied destination lists). Fields left empty inherit the organization defaults; validation errors are shown inside the dialog. A template and manual parameters are mutually exclusive on the wire — exactly one of the two rides the workspace-create request. While a template is selected, its preset values are shown read-only in the manual fields (fields it doesn't set show their placeholder); only the workspace name stays editable. Your own values reappear when the template is cleared.

Manual values are prefilled from a `kimchi_workspace.yaml` in your project (nearest file up to the git root) when present; the file remains the configuration source when teleport mints a workspace automatically (no picker — e.g. your first workspace). Cancelling the dialog (`esc`) cancels the teleport — nothing is provisioned. If the template catalog cannot be fetched, teleport warns and shows the manual form only.

**Arguments:**

| Argument | Description |
|---|---|
| `name` | Optional. Give the session a name. Allowed characters: letters, digits, `-`, `_`. Names must be unique within a workspace. If omitted, a random name is generated. |

**Flags:**

| Flag | Description |
|---|---|
| `--workspace <ref>` | Reuse an existing workspace instead of minting a new one. Accepts UUID, name, or host nickname. If omitted, a new workspace is minted automatically. |
| `--git-repo <url>` | Clone from a git repository URL instead of rsyncing the local workspace. Supports HTTPS and SSH URLs. |
| `--branch <branch>` | Branch to check out after cloning. Requires `--git-repo`. The clone uses `--single-branch` for speed. |
| `--fast` | Clone the repo on the sandbox (datacenter bandwidth), then rsync only the local working-tree diff on top — instead of uploading the whole repo from your machine. Requires a git repo with an origin remote, or `--git-repo <url>`. |
| `--allow-dirty` | Proceed even if the git working tree has uncommitted changes. |
| `--force` | Proceed even if the workspace exceeds the size limit. |
| `--no-git-token` | Skip the git token prompt entirely. The remote won't be able to access private repos. |
| `--skip-session` | Don't export or load the current session history on the remote. The remote agent starts fresh. |

**Examples:**

```
/teleport                              # spawn workspace + session with defaults
/teleport my-feature                   # spawn with a named session
/teleport --allow-dirty                # ship uncommitted changes
/teleport --git-repo https://github.com/org/repo.git --branch main
/teleport --workspace mybox task-2     # new session in existing workspace
```

After a successful teleport, the tabbed overlay opens and takes over the terminal.

#### `/teleport --fast` — clone + diff sync

`--fast` changes provisioning so the sandbox does the heavy lifting: it clones the repo server-side from its origin URL (fast datacenter bandwidth, full clone), then rsyncs only the local working-tree diff over the fresh clone.

**Requirements:**

- Your cwd must be a git repo. The clone URL comes from `--git-repo <url>` if given, else from `git remote get-url origin`. If both exist they must name the same repo (scheme, user, `.git` suffix, and host case are ignored when comparing) — a mismatch refuses before anything touches the sandbox. An explicit `--git-repo` with no origin remote is allowed.
- For private repos, the sandbox needs your git token for the clone (same token flow as `--git-repo`; use `--no-git-token` to skip for public repos).

**Behavior:**

- The clone branch is your current local branch (resolved via `git symbolic-ref`). The sandbox worker verifies branch existence against origin at clone time; if the branch doesn't exist there, the repo's default branch is cloned and, after the diff sync lands, your local branch is force-created on the sandbox at the synced HEAD (`git checkout -B`) so the remote session sits on the same branch name. Failure here only warns (content parity already holds).
- The diff rsync sends tracked-plus-safe-untracked files (no `.git` upload). On a fresh remote dir extra clone files missing locally are pruned (`--delete`); the clone's `.git` is always filter-protected and never touched.
- If the remote dir already exists (e.g. re-teleporting into a reused workspace), pruning is skipped and a warning is shown.
- Uncommitted changes are shipped by design — `--fast` skips the dirty-tree refusal; `--allow-dirty` is only relevant for plain `/teleport`.

**Consequences and fallbacks:**

- The remote `.git` is a fresh clone of origin — unpushed local commits land as file content only, not as history on the sandbox.
- If the server-side clone fails (bad URL, private repo without a token, …), teleport warns and falls back to today's behavior: a session without the clone step plus a full workspace rsync.
- If the clone succeeds but the diff rsync fails, the session is kept (the repo is there; some working-tree files may be stale) and a warning is shown.

---

### `/terminal`

Open a raw SSH shell into a workspace. This bypasses the PTY overlay and gives you a plain SSH session, useful for debugging or running one-off commands.

```
/terminal [workspace]
```

**Arguments:**

| Argument | Description |
|---|---|
| `workspace` | Optional. A workspace ref (UUID, name, or host nickname). If omitted and you have existing workspaces, an interactive picker is shown. If you have no workspaces, the command refuses. |

**What it does:**

1. Authenticates the workspace. This wakes a hibernated workspace.
2. Waits until the workspace is ready. While it wakes, a row above the editor shows `Waking the sandbox… Ns · Esc to cancel`. Press Esc or Ctrl-C to cancel `/terminal`. Kimchi shows `/terminal cancelled.` and does not start ssh.
3. Propagates saved git credentials if available.
4. Hands off your TTY to an `ssh` process connected to the sandbox.

- Kimchi pauses its own screen while ssh runs. When you leave ssh, Kimchi restores its screen. In fullscreen mode you get the fullscreen view back. In regular mode the chat transcript stays in the scrollback.
- `/terminal` works only in the interactive TUI. In ACP, print, json and rpc modes it refuses with `/terminal needs the interactive terminal.` In print and json modes the message goes to stderr.
- If ssh exits with code 255, Kimchi keeps ssh's screen open so you can read the error. ssh uses this code for its own failures, and also after `~.` or a dropped connection. Press any key to return to Kimchi.
- If this kimchi build cannot reach its own screen, `/terminal` refuses and lists what is missing. Update kimchi to fix it.
- The agent can keep working while ssh runs. When the agent's turn ends or is cancelled, `/terminal` keeps going. This holds while it waits for the workspace, and the ssh session stays open.
- While it waits for the workspace, Esc and Ctrl-C cancel `/terminal`, not the agent's turn.
- Kimchi's screen is paused while ssh runs. If the agent asks for permission or asks you a question in that time, the agent waits. You see the prompt when you leave ssh.
- Only one `/terminal` runs at a time. While the agent is idle, Kimchi runs commands one after another, so a second `/terminal` waits until the first one ends. During an agent turn, commands run at once, so a second `/terminal` refuses with `/terminal is already open or starting.`
- If Kimchi cannot pause its screen, it does not start ssh and shows `Failed to launch ssh: Could not pause the Kimchi screen: …`.

When you exit the SSH session (`exit` or Ctrl-D), you return to kimchi.

**Examples:**

```
/terminal mybox              # SSH into workspace mybox
/terminal ws-abc12345        # SSH by full workspace ID
```

---

### `/sync`

Rsync files or directories between your local machine and a remote sandbox workspace.

```
/sync up|down --workspace <ref> --source <path> --target <path> [flags]
```

**Directions:**

| Direction | `--source` | `--target` |
|---|---|---|
| `up` | local path | remote path |
| `down` | remote path | local path |

**Required flags:**

| Flag | Description |
|---|---|
| `--workspace <ref>` | The workspace to sync against. Accepts UUID, name, or host nickname. |
| `--source <path>` | What to copy. For `up`, a local path; for `down`, a remote path. |
| `--target <path>` | Where to copy it. For `up`, a remote path; for `down`, a local path. |

**Path conventions:**

- Absolute paths are used as-is.
- Relative local paths resolve against your current working directory.
- Relative remote paths resolve against the sandbox home (`/home/sandbox`). `~` on the remote expands to the same.
- For `down`, append a trailing `/` to `--source` if it's a directory. Without it, the source is treated as a single file.
- Rsync trailing-slash semantics apply: `--source foo/` copies the *contents* of foo into the target; `--source foo` copies the directory itself as a child of the target.

**Optional flags:**

| Flag | Description |
|---|---|
| `--exclude <glob>` | Skip files matching the glob. Repeatable. |
| `--include-ignored` | Include gitignored files in the transfer (default: skipped). |
| `--delete` | Delete extraneous files at the target that don't exist at the source. |
| `--no-delete` | Don't delete extraneous files (default). |
| `--dry-run` | Preview the transfer without writing anything. |

When `--source` is a directory, default excludes (`node_modules/`, `dist/`, `.next/`, `target/`, `__pycache__/`, `.venv/`, `.env*`, `*.log`, `.DS_Store`, `.kimchi/`, …) are applied, plus your repo's gitignored entries unless `--include-ignored` is set. When `--source` is a single file, only explicit `--exclude` patterns are applied.

On completion, a summary shows the number of files and bytes transferred.

**Examples:**

```
# Push a directory's contents to the sandbox
/sync up   --workspace mybox --source ./src/ --target /home/sandbox/project/src/

# Pull a directory back (note trailing slash on remote source)
/sync down --workspace mybox --source ~/project/dist/ --target ./dist/

# Push a single file
/sync up   --workspace mybox --source .env --target /home/sandbox/project/.env

# Dry run
/sync up   --workspace mybox --source ./ --target ~/project/ --dry-run --exclude "*.log"
```

---

### `/remote-sessions`

Browse and manage all workspaces and their sessions through a single interactive TUI panel. This replaces the former `/sessions` and `/workspaces` commands.

```
/remote-sessions
```

This opens a full-screen **tree** panel: each workspace is a top-level row, with its sessions nested beneath it (drawn with `├─` / `└─` connectors). Columns are `NAME / SESSION`, `STATUS`, and `LAST ACTIVITY`.

**Status:**

| Status | Meaning |
|---|---|
| **active** | Session is alive and has a client connected. |
| **disconnected** | Session is alive but no client is connected. |
| **idle** | Session exists on the server but is not alive (e.g. process exited). |
| **completed** | Session has finished and been cleaned up. |
| **unreachable** | Could not reach the workspace to list its sessions — shown on the workspace row, which then has no nested sessions. |

**Panel keybindings:**

The action keys are context-aware — they apply to whichever kind of row (workspace or session) is selected.

| Key | Action |
|---|---|
| `↑` / `↓` or `j` / `k` | Navigate across workspaces and sessions |
| `Enter` | On a workspace: open a raw SSH terminal (`/terminal`). On a session: attach to it (opens the PTY overlay) |
| `d` | Delete the selected workspace (and all its sessions) or the selected session — with confirmation |
| `r` | Rename the selected workspace (no-op on a session — session renaming isn't supported) |
| `Esc` or `q` or `x` | Close the panel |

---

## The PTY overlay

When you `/teleport` into a workspace, you enter the **tabbed PTY overlay**. This is a fullscreen TUI that hosts one or more terminal sessions as tabs.

### Tab bar

A tab bar appears at the top of the screen. Each tab shows its index and session name:

```
 1:my-task │ 2:shell │⚠3:logs │ 4:server
```

**Tab indicators:**

| Indicator | Meaning |
|---|---|
| **Inverted background** | Active tab |
| `•` (dot) | Dirty — the tab received new output while it was inactive |
| `○` (circle) | Disconnected — lazy tab, WebSocket not yet opened |
| `⚠` (warning) | Degraded — reconnecting or fatal error |
| `…` (ellipsis) | Tab bar is truncated; more tabs exist off-screen |

### Tab navigation

Teleport uses a **Ctrl+B chord** system for switching tabs. Press `Ctrl+B`, release, then press the operand key:

| Chord | Action |
|---|---|
| `Ctrl+B` `n` | Next tab |
| `Ctrl+B` `p` | Previous tab |
| `Ctrl+B` `1`–`9` | Jump directly to tab 1–9 |
| `Ctrl+B` `Esc` | Cancel the chord |
| `Ctrl+D` | Exit the overlay entirely and return to local kimchi |

The chord state resets after one operand. Unknown operands are silently consumed so they don't leak into the active shell.

When you switch to a lazy tab, the WebSocket connects on demand and the session becomes active.

### Scrollback and selection

- **Scrollback** is handled natively by the terminal emulator. Mouse scroll events are forwarded to the remote session.
- **Mouse selection**: Click and drag to select text. Holding `Shift` or `Option` while selecting copies the selection directly to your **local clipboard** (bypassing the terminal's mouse protocol and any remote clipboard). This is the recommended way to copy from the remote sandbox to your local machine.
- **OSC 52 clipboard sync**: Remote programs that emit OSC 52 escape sequences (e.g. tmux with `set -g set-clipboard on`) automatically sync their clipboard to your local machine.

### Reconnection

If the WebSocket connection drops, the overlay shows a status banner and attempts automatic reconnection:

| Banner | Meaning | User action |
|---|---|---|
| `connecting…` | Initial connection in progress | Wait |
| `reconnecting in Ns (attempt M)…` | Transient disconnect, auto-retrying | Wait |
| `connection lost — ctrl+r retry · ctrl+d exit` | Recoverable fatal error | Press `Ctrl+R` to force a manual retry, or `Ctrl+D` to exit |
| `fatal: <reason> (<code>) — ctrl+d exit` | Non-recoverable fatal error (session terminated) | Press `Ctrl+D` to exit |

The overlay automatically refreshes the authentication token when it nears expiry, so long-running sessions stay connected.

### Closing tabs

When a session terminates normally (e.g. you type `exit` in the shell), its tab closes. If that was the last tab, the overlay exits and you return to local kimchi. A tab closed by a fatal error stays in the tab bar so you can see the banner and decide whether to retry or exit.

---

## Git credentials prompt

When you run `/teleport` and kimchi detects a git remote (e.g. `github.com`), it shows an interactive prompt asking for a personal access token. This token is forwarded to the sandbox so the remote agent can push and pull from private repositories.

**The prompt offers:**

- **Token input** — paste or type your token. The display is masked for security.
- **Save for future sessions** — toggle with `Tab`. When enabled, the token is saved locally so you won't be prompted again for the same host.
- **Skip** — press `Esc` to continue without git credentials. The remote won't be able to access private repos.

**Keybindings:**

| Key | Action |
|---|---|
| `Enter` | Submit the token |
| `Tab` | Toggle "Save for future sessions" |
| `Esc` | Skip (no git credentials) |

If you previously saved a token for the detected host, kimchi uses it automatically. To skip the prompt entirely, use `/teleport --no-git-token`.

On subsequent `/terminal` calls or when reusing a workspace, kimchi automatically propagates saved credentials if they haven't been synced yet.

---

## Common workflows

### Spawn a workspace and work in the PTY overlay

```
/teleport my-task
# (tabbed overlay opens — work in the remote shell)
# Press Ctrl+D to exit; workspace and session keep running
```

### Re-enter a workspace later

```
/remote-sessions             # find your session under its workspace, press Enter to attach
# or
/teleport --workspace mybox  # create a new session in the existing workspace
```

### Multiple sessions in one workspace

```
/teleport --workspace mybox task-1
# (in overlay)
# Ctrl+B n  to cycle to other sessions in the same workspace
# Ctrl+B 2  to jump directly to tab 2
```

Sessions share the same workspace filesystem but have independent shells and histories.

### Raw SSH for debugging

```
/terminal mybox
# run commands, inspect files outside the PTY overlay
exit                         # return to kimchi
```

### Clone a repo on a remote sandbox

```
/teleport --git-repo https://github.com/org/repo.git --git-branch feature-x
# (work in the cloned repo inside the overlay)
/sync down --workspace mybox --source ~/repo/ --target ./repo/
```

### Sync specific files

```
# Push a single file
/sync up --workspace mybox --source src/config.ts --target ~/project/src/config.ts

# Pull an entire directory
/sync down --workspace mybox --source ~/project/dist/ --target ./dist/

# Preview before pushing
/sync up --workspace mybox --source ./ --target ~/project/ --dry-run
```

### Manage sessions and workspaces

```
/remote-sessions   # tree of all workspaces and their sessions:
                   #   Enter on a workspace → SSH terminal; on a session → attach
                   #   d → delete workspace or session; r → rename workspace
```

### Recover from a lost connection

```
# overlay shows: "connection lost — ctrl+r retry · ctrl+d exit"
Ctrl+R           # force reconnect with fresh token
# or
Ctrl+D           # exit overlay, then /remote-sessions to reattach later
```

---

## Limits and troubleshooting

### Workspace size

| Threshold | Behaviour |
|---|---|
| > 500 MB | Warning shown but teleport proceeds. Sync may take a while. |
| > 5 GB | Teleport refused. Use `--force` to override. |

**Tip:** Use `--exclude` to skip large directories you don't need on the remote (build artifacts, data files, etc.).

### Dirty working tree

By default, `/teleport` refuses if `git status --porcelain` shows uncommitted changes. This prevents accidentally shipping work-in-progress. Use `--allow-dirty` to override. `/teleport --fast` skips this refusal — shipping your uncommitted changes on top of the sandbox clone is the point of that mode.

### rsync not found

If `rsync` is not on your `PATH`, `/sync` and `/teleport` (in rsync mode) will fail with an install hint. On macOS: `brew install rsync`. On Linux: use your package manager (e.g. `apt install rsync`).

### Session not found

If you reference a session that no longer exists, kimchi will suggest using `/remote-sessions` to browse available sessions. Sessions that have finished and been cleaned up server-side cannot be reattached.

### Workspace not found

If you reference a workspace that doesn't exist (or that you don't have access to), authentication will fail. Use `/remote-sessions` to list your available workspaces.

With SSO, kimchi looks for workspaces and remote runs in the organization you picked at sign-in. Remote runs and workspaces created by older versions were created in your default organization. If one of them is not found, sign in again, pick your default organization, and resume it there.

### Saved SSH alias says invalid credentials

A saved SSH alias runs `kimchi --ssh-proxy`. It uses your API key, or else the SSO sign-in that kimchi saved. It does not refresh an SSO token. If the saved token has expired, the proxy reports invalid credentials. Run `kimchi` once to refresh the token, then connect again. If no sign-in is saved at all, the proxy says so and exits.
