# Remote workspace commands

Kimchi can connect to cloud sandboxes (workspaces) and run interactive PTY sessions inside them. You can open multiple sessions per workspace, sync files between your local machine and a sandbox, and switch between sessions with a tabbed terminal overlay.

## Availability

These slash commands are exposed in interactive sessions on macOS and Linux. They are automatically disabled when kimchi runs inside a sandbox worker (detected via the `KIMCHI_SANDBOX` environment variable), since they are meant to connect into sandbox workspaces from your local machine. They are not available on Windows.

## Prerequisites

- **A Kimchi sign-in.** Use an API key or SSO. Run `kimchi login` if you have not signed in yet.
- **rsync** — must be on your `PATH` for `/sync`. Install with `brew install rsync` (macOS) or `apt install rsync` (Linux).

### Environment variables

| Variable | Description |
|---|---|
| `KIMCHI_REMOTE_ENDPOINT` | Override the remote API endpoint (advanced/internal use). Defaults to the region's API origin (`https://api.cast.ai` for the US region). |
| `KIMCHI_API_KEY` | Provide an API key without running `kimchi login`. The SSH proxy helper also receives an SSO token in this variable. |
| `KIMCHI_ORGANIZATION_ID` | SSO organization for the SSH proxy helper. In-app SSH and saved SSH aliases set it from your SSO sign-in. You rarely need to set it yourself. |

---

## Core concepts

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

- **Eager** — actively connected via WebSocket.
- **Lazy** — present in the tab bar but disconnected. The WebSocket opens only when you switch to the tab. This keeps socket usage low.

---

## Commands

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

1. Authenticates the workspace and resumes or restores it if inactive.
2. Waits for `/api/startupcompletedz` to report that the sandbox is ready.
3. Propagates saved git credentials if available.
4. Hands off your TTY to an `ssh` process connected to the sandbox.

- Kimchi pauses its own screen while ssh runs. When you leave ssh, Kimchi restores its screen. In fullscreen mode you get the fullscreen view back. In regular mode the chat transcript stays in the scrollback.
- `/terminal` works only in the interactive TUI. In ACP, print, json and rpc modes it refuses with `/terminal needs the interactive terminal.`
- If this kimchi build cannot reach its own screen, `/terminal` refuses and lists what is missing. Update kimchi to fix it.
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

Opening the panel is read-only and does not resume hibernated workspaces or restore archived workspaces. Inactive workspaces remain visible with an unknown session count; selecting a hibernated workspace and pressing Enter opens a terminal and resumes it explicitly.

**Status:**

| Status | Meaning |
|---|---|
| **active** | Session is alive and has a client connected. |
| **disconnected** | Session is alive but no client is connected. |
| **idle** | Session exists on the server but is not alive (e.g. process exited). |
| **hibernated** | Workspace is suspended. Its sessions are not queried until you explicitly resume it. |
| **archived** | Workspace is archived and inactive. Its sessions are not queried while browsing. |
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

When you attach to a session with `/remote-sessions`, you enter the **tabbed PTY overlay**. This is a fullscreen TUI that hosts one or more terminal sessions as tabs.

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

The overlay uses a **Ctrl+B chord** system for switching tabs. Press `Ctrl+B`, release, then press the operand key:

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

## Common workflows

### Re-enter a workspace later

```
/remote-sessions             # find your session under its workspace, press Enter to attach
```

### Multiple sessions in one workspace

```
/remote-sessions             # attach to a session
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

### rsync not found

If `rsync` is not on your `PATH`, `/sync` will fail with an install hint. On macOS: `brew install rsync`. On Linux: use your package manager (e.g. `apt install rsync`).

### Session not found

If you reference a session that no longer exists, kimchi will suggest using `/remote-sessions` to browse available sessions. Sessions that have finished and been cleaned up server-side cannot be reattached.

### Workspace not found

If you reference a workspace that doesn't exist (or that you don't have access to), authentication will fail. Use `/remote-sessions` to list your available workspaces.

With SSO, kimchi looks for workspaces and remote runs in the organization you picked at sign-in. Remote runs and workspaces created by older versions were created in your default organization. If one of them is not found, sign in again, pick your default organization, and resume it there.

### Saved SSH alias says invalid credentials

A saved SSH alias runs `kimchi --ssh-proxy`. It uses your API key, or else the SSO sign-in that kimchi saved. It does not refresh an SSO token. If the saved token has expired, the proxy reports invalid credentials. Run `kimchi` once to refresh the token, then connect again. If no sign-in is saved at all, the proxy says so and exits.
