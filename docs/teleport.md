# Remote workspace commands

Kimchi can connect to cloud sandboxes (workspaces). This page covers three commands: `/terminal` opens a shell in a workspace, `/sync` copies files between your machine and a workspace, and `/ssh-config` writes ssh aliases for your workspaces. To browse workspaces and run kimchi sessions in them, use `/remote-workspaces` (see [remote-workspace.md](remote-workspace.md)).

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

A **session** is kimchi running in tmux inside a workspace. It keeps running after you leave. Without tmux 3.2 or newer in the workspace, the session stops when you disconnect. `/remote-workspaces` lists, starts, attaches and stops sessions. See [remote-workspace.md](remote-workspace.md).

---

## Commands

### `/terminal`

Open a raw SSH shell into a workspace. It is useful for debugging or running one-off commands.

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

When you exit the SSH session normally (`exit` or Ctrl-D), ssh returns and Kimchi restores its screen before printing `Left <label>.`. Both this line and `Connecting to <label>…` use the workspace display name when it is known, or the first 8 characters of the workspace ID when `/terminal` cannot resolve a name. A failed ssh exit keeps the `ssh exited with code <code>.` warning and does not print the success closing line.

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

`/sync up` also copies your harness config to the workspace. This copy leaves out local package sources from `settings.json` (paths and `file:` URLs). It lists them in one warning after the sync summary. Your local `settings.json` is not changed. Kimchi does not check the remote paths. To use a package in the workspace, use an `npm:` or `git:` source, or install and configure it there.

`/sync down` and `--dry-run` do not copy harness config, so they show no package warning.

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

### `/ssh-config`

Write an ssh alias for each of your workspaces, so plain `ssh` and other tools can reach them.

```
/ssh-config
```

It writes one `Host kimchi-<alias>` entry per workspace that has a host (deleted workspaces are left out) to `~/.config/kimchi/ssh_config`. It also adds an `Include` line for that file to `~/.ssh/config`, between marker comments, once. Each alias connects through `kimchi --ssh-proxy`. `/remote-workspaces` refreshes the same file each time it lists your workspaces, so you need `/ssh-config` only when you do not use `/remote-workspaces`.

---

### `/remote-workspaces`

`/remote-workspaces` replaces `/remote-sessions`. It lists your workspaces and their sessions without waking any of them. It lets you open a shell, attach to a running session, start a new session, stop a session, rename and delete. See [remote-workspace.md](remote-workspace.md).

---

## Common workflows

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

### Use your own ssh client

```
/ssh-config
# then, in any terminal:
ssh kimchi-mybox
```

---

## Limits and troubleshooting

### rsync not found

If `rsync` is not on your `PATH`, `/sync` will fail with an install hint. On macOS: `brew install rsync`. On Linux: use your package manager (e.g. `apt install rsync`).

### Workspace not found

If you reference a workspace that doesn't exist (or that you don't have access to), authentication will fail. Use `/remote-workspaces` to list your available workspaces.

With SSO, kimchi looks for workspaces and remote runs in the organization you picked at sign-in. Remote runs and workspaces created by older versions were created in your default organization. If one of them is not found, sign in again, pick your default organization, and resume it there.

### Saved SSH alias says invalid credentials

A saved SSH alias runs `kimchi --ssh-proxy`. It uses your API key, or else the SSO sign-in that kimchi saved. It does not refresh an SSO token. If the saved token has expired, the proxy reports invalid credentials. Run `kimchi` once to refresh the token, then connect again. If no sign-in is saved at all, the proxy says so and exits.
