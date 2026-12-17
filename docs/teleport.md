# Remote workspace commands

Kimchi can connect to cloud sandboxes (workspaces). You can open a shell in a workspace, run kimchi sessions there, and sync files between your local machine and a workspace.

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

A **session** is a kimchi that runs in tmux inside a workspace. It keeps running after you disconnect. Without tmux 3.2 or newer in the workspace, the session stops when you disconnect.

---

## Commands

### `/terminal`

Open a raw SSH shell into a workspace. This gives you a plain SSH session, useful for debugging or running one-off commands.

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

### Harness settings copied to workspaces

Workspace provisioning copies the harness `settings.json` without package entries that use
local paths, because those paths do not exist there. One warning names every omitted path:
`Local packages are not available in a remote workspace and were not copied: <paths>.`
The package `npm:@kimchi-dev/kimchictl`, with or without a version, is also left out silently.
All other packages and settings transfer unchanged, and the local `settings.json` stays
byte-for-byte unchanged. Package folders are not uploaded. Other path-based settings, including
`extensions`, `skills`, `prompts` and `themes`, are not filtered.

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

### `/remote-workspaces`

`/remote-workspaces` replaces `/remote-sessions`. It lists your workspaces and their sessions
without waking any of them, and lets you open a shell, reattach, start a new session, rename
and delete. See [remote-workspace.md](remote-workspace.md).

---

## Attached to a session

When you attach to a session with `/remote-workspaces`, kimchi gives your terminal to `ssh`. The
screen then belongs to the kimchi in the workspace. `Ctrl+\` leaves and the session keeps
running. See [remote-workspace.md](remote-workspace.md#attached-to-a-session).

---

## Common workflows

### Re-enter a workspace later

```
/remote-workspaces # → shows the sessions of a workspace, Enter attaches
```

### Multiple sessions in one workspace

```
/remote-workspaces # n on a workspace starts another session
# in the session
Ctrl+\             # leave it running, then open /remote-workspaces to pick another
```

Sessions share the same workspace filesystem but have independent chats.

### Raw SSH for debugging

```
/terminal mybox
# run commands, inspect files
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
/remote-workspaces # two levels: workspaces, then the sessions of one workspace
                   #   → shows the sessions of a workspace; ← goes back
                   #   Enter on a workspace → shell; on a session → attach
                   #   n → new session; d → delete workspace or stop session; r → rename workspace
```

### Recover from a lost connection

With tmux in the workspace, the session keeps running. Reattach to it:

```
/remote-workspaces # → on the workspace, then Enter on the session
```

---

## Limits and troubleshooting

### rsync not found

If `rsync` is not on your `PATH`, `/sync` will fail with an install hint. On macOS: `brew install rsync`. On Linux: use your package manager (e.g. `apt install rsync`).

### Session not found

If you reference a session that no longer exists, kimchi will suggest using `/remote-workspaces` to browse available sessions. Sessions that have finished and been cleaned up server-side cannot be reattached.

### Workspace not found

If you reference a workspace that doesn't exist (or that you don't have access to), authentication will fail. Use `/remote-workspaces` to list your available workspaces.

With SSO, kimchi looks for workspaces and remote runs in the organization you picked at sign-in. Remote runs and workspaces created by older versions were created in your default organization. If one of them is not found, sign in again, pick your default organization, and resume it there.

### Saved SSH alias says invalid credentials

A saved SSH alias runs `kimchi --ssh-proxy`. It uses your API key, or else the SSO sign-in that kimchi saved. It does not refresh an SSO token. If the saved token has expired, the proxy reports invalid credentials. Run `kimchi` once to refresh the token, then connect again. If no sign-in is saved at all, the proxy says so and exits.
