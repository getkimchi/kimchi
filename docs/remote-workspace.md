# `/remote-workspace`

`/remote-workspace` is the one place in the terminal to see your remote workspaces, open a
shell in one, start a kimchi session in one, and reattach to a running session. A remote
workspace is an isolated virtual machine. The agent in it keeps working when you close your
laptop.

The command exists only in the interactive TUI, on macOS and Linux. It is not registered on
Windows or inside a workspace. ACP clients do not see it: ACP has a fixed command list, and
this command is not on it.

## What happens when you run it

1. Kimchi checks your credentials (`verifyKey`).
2. It lists your own workspaces. **Listing never wakes a workspace.** It asks only running
   workspaces for their sessions, with a read-only token. Hibernated, archived and starting
   workspaces are not contacted.
3. It refreshes `~/.config/kimchi/ssh_config`, so `ssh <alias>` keeps working.
4. It opens the browser panel, or the console if you have no workspaces yet.

## The browser panel

Each workspace is a row. Its sessions are nested under it (`├─` / `└─`).

| Key | Action |
|---|---|
| `↑` / `↓` (or `j` / `k`) | Move between workspaces and sessions |
| `Enter` on a workspace | Open a shell in it (same as `/terminal`). Wakes it if needed |
| `Enter` on a session | Reattach to the session in the PTY overlay. Wakes the workspace if needed |
| `n` | Start a new kimchi session in the selected workspace (or in the workspace of the selected session) |
| `c` | Create a workspace. For now this opens the Kimchi console |
| `d` | Delete the selected workspace (with all its sessions) or session, after a confirmation |
| `r` | Rename the selected workspace |
| `i` | Show details of the selected row |
| `Esc` / `q` / `x` | Close details, then the panel |

Rename and delete keep you in the panel and refresh it. Every other action closes it.
`/sync` is no longer a key in this panel. Use the `/sync` command.

## Statuses

Workspace rows use the same words as the web console. Session rows are not a console concept, so they keep kimchi's own words, with the same capital first letter.

| Status | Row | Meaning |
|---|---|---|
| **Active** | workspace | The workspace is running |
| **Starting** | workspace | The workspace is still starting. It is not contacted, and its session count is `?` |
| **Hibernated** | workspace | The workspace is suspended. Its session count is `?` until you wake it |
| **Archived** | workspace | The workspace is archived. Opening it restores it, which takes longer |
| **Idle**, **Completed** | workspace | Shown when the backend reports them for a workspace |
| **Active** | session | The session is alive and a client is connected |
| **Disconnected** | session | The session is alive, but no client is connected |
| **Idle** | session | The session exists but its process is not alive |
| **Completed** | session | The session finished, or the workspace is being deleted |

The SESSIONS column shows how many kimchi sessions a workspace has. It shows `?` when kimchi did not ask (Starting, Hibernated, Archived). When kimchi asked and could not reach a running workspace, the row keeps its console status and the `?` is red. The details view (`i`) then says `Could not reach this workspace.`

## States you can reach

| State | What you see |
|---|---|
| Not in the TUI (print, JSON, RPC mode) | `/remote-workspace needs the interactive terminal.` |
| No credentials | `Sign in first: run /login.` |
| Credentials rejected | `Could not verify your credentials: <reason>` |
| Listing fails | `Could not list workspaces: <reason>`. The panel does not open |
| No workspaces | `You have no remote workspaces yet.`, then the console opens (see below) |
| Last workspace deleted | The panel stays open and empty. Press `c` to create one |
| Workspace does not start in time (new session) | `The workspace did not start in time. Try again from /remote-workspace.` |

## Creating a workspace

For now, `c` and the "no workspaces" case open the Kimchi console at
`<console>/workspaces?org=<your org>`. The URL is always shown as text first, so you can open
it yourself when no browser starts (for example over SSH). Create the workspace there, then
run `/remote-workspace` again. The link and the next step come in one notice, because the TUI
shows only the latest notice.

## Starting a new session (`n`)

The progress overlay is titled "Remote workspace". It says "Resuming remote workspace" for a
hibernated workspace and "Restoring workspace" for an archived one.

What the session clones depends on your current folder. Nothing is uploaded with rsync.

| Your folder | The session |
|---|---|
| A git repo with an https or ssh `origin` | Clones that repo (shallow) into `/home/sandbox/<repo>` and starts there |
| Your branch exists on `origin` | Checks out your branch |
| Your branch is not on `origin` (checked offline) | Checks out the default branch (`origin/HEAD`) and tells you. If no default is known, the worker picks one |
| Detached HEAD | Checks out the default branch |
| Not a git repo, or no `origin` | Clones nothing and starts in the workspace home |
| The clone fails (for example, a private repo without a token) | Starts again without the clone, in the workspace home, and warns you |

Kimchi also copies your local git name and email, a git token you saved with kimchi for the
repo's host, and your harness config. A failure there only warns.

The session name is `<folder>-<6 random characters>`, at most 40 characters.

## Header and yolo warning

On macOS and Linux the startup header promotes `/remote-workspace`. Inside a workspace it says
that you are in one. On Windows the header keeps the Ferment tips.

The yolo status line says `Type /remote-workspace for sandbox use.` on macOS and Linux. Inside
a workspace it says `All permission checks disabled, good thing you're in an isolated remote
workspace.` ACP clients keep the old yolo text and the old permission mode description,
because they cannot run this command.

## Related

- [teleport.md](teleport.md): `/terminal`, `/sync`, `/ssh-config` and the PTY overlay.
