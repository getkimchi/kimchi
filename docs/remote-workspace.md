# `/remote-workspace`

`/remote-workspace` is the one place in the terminal to see your remote workspaces, open a
shell in one, start a kimchi session in one, and reattach to a running session. A remote
workspace is an isolated virtual machine. A session there is a normal kimchi running in tmux,
reached over ssh, so it keeps working when you close your laptop.

The command exists only in the interactive TUI, on macOS and Linux. It is not registered on
Windows or inside a workspace. ACP clients do not see it: ACP has a fixed command list, and
this command is not on it.

## What happens when you run it

1. Kimchi checks your credentials (`verifyKey`).
2. It lists your own workspaces, with the same statuses as the console's main list. Deleted
   workspaces are not listed. You restore them in the console, under "Recently deleted", for
   30 days. **Listing never wakes a workspace.** It asks only running workspaces for their
   tmux sessions, over ssh with a read-only token, with an 8 second limit for each workspace.
   Starting, hibernated, deleting, failed and terminated workspaces are not contacted.
3. It refreshes `~/.config/kimchi/ssh_config`, so `ssh <alias>` keeps working. The details
   view (`i`) shows each workspace's alias.
4. It opens the browser panel, or the create wizard if you have no workspaces yet.

While steps 1 to 3 run, the line `Loading remote workspaces…` shows above the editor. It goes
away when the panel or the wizard opens, or when an error is shown. The same line shows while
the panel refreshes after a rename or a delete.

## The browser panel

The panel has two levels: the workspace table, and the sessions of one workspace.

### Workspace level

```
╭───────────────────────────── Remote workspaces ──────────────────────────────╮
│ / search                                                                     │
│   WORKSPACE               RUNNING  STATUS      CREATED                       │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   + Create new workspace                                                     │
│ > storefront-redesign ›   3        Active      15m ago                       │
│   payments-api            ?        Hibernated  2d ago                        │
│                                                                              │
│   enter: open shell  →: sessions  n: new session  c: create                  │
│   /: search  i: details  d: delete  r: rename  esc: close                    │
╰──────────────────────────────────────────────────────────────────────────────╯
```

The `+ Create new workspace` row is always first. The selection starts on the workspace you
last opened, changed or created in this kimchi process, or on the first one. After a rename,
delete or stop, or when a session is no longer running, the panel opens again and shows the
result above the key hints until the next key. The same text stays in the chat.
The key hints name only the keys that work on the selected row.
Workspaces are sorted by creation date, newest first. The API does not report their last activity.
`›` after a name means that the workspace runs and was reached, so `→` can list its sessions.

Rows show the workspace name as you typed it, the same as the console (for example
`QA Test_1`). A workspace without a name shows its SSH alias, then the first 8 characters of
its ID. Search matches both the name and the SSH alias.

| Key | Action |
|---|---|
| `↑` / `↓` (or `k` / `j`) | Move between rows |
| `Enter` on a workspace | Open a shell in it (same as `/terminal`). Wakes it if needed. The progress overlay is titled "Remote workspace" |
| `Enter` on the create row, or `c` | Create a workspace in the wizard (see below) |
| `→` | Show the sessions of the selected workspace. Never wakes it |
| `n` | Start a new kimchi session in the selected workspace |
| `d` | Delete the selected workspace (with all its sessions), after a confirmation. The confirm lists `Cancel` first, then `Delete <name>`, and starts on `Cancel`. `Esc` cancels. It says: `Its sessions stop. You can restore it in the Kimchi console for 30 days.` |
| `r` | Rename the selected workspace. The prompt is titled `Rename <name>`. The input starts empty: the current name does not show as a placeholder (an upstream input issue) |
| `i` | Show details of the selected workspace: host, SSH alias (`kimchi-<alias>`, the `Host` that `/ssh-config` writes; `-` when the workspace has no host yet), CPU (in vCPU), RAM and disk, and at the bottom your quota and your organization's quota. The search line is hidden in details, because `/` does nothing there |
| `/` | Search (see below) |
| `Esc` / `Ctrl+C` / `q` / `x` | Close details, then the panel |

`→` on a hibernated or starting workspace opens its session level with only the resume row
(see below). It wakes nothing. `→` does not open other workspaces whose sessions kimchi did not list. It
shows a message instead, and the next key clears it. On a failed, terminated or deleting
workspace, `Enter` and `n` show the same message and wake nothing. `d` still deletes it.

| Workspace | Message |
|---|---|
| Failed, Terminated | `This workspace failed. Delete it, or open the console for details.` |
| Deleting | `This workspace is being deleted.` |
| Could not be reached | `Could not reach this workspace. Press Enter to wake it and open a shell.` |

### Session level

```
╭─────────────────── Remote workspace: storefront-redesign ────────────────────╮
│ / search                                                                     │
│   SESSION                   FOLDER      STATUS        LAST ACTIVE            │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│ > Fix flaky checkout test   storefront  Active        15m ago                │
│   Why is the bundle so big  storefront                1d ago                 │
│   Plan the landing page     ~                         3d ago                 │
│                                                                              │
│   ←: workspaces  enter: open  n: new session  /: search                      │
│   i: details  d: stop  esc: back                                             │
╰──────────────────────────────────────────────────────────────────────────────╯
```

The rows are the chats saved in the workspace, from all folders. These are the chats that
`/resume` shows there with `Tab`, without forked chats (see [Known limits](#known-limits)).
Running sessions come first, then saved chats, each with the newest activity first. All chats
are listed.

- **SESSION** is the title of the chat, or `(untitled)`. A running session shows its tmux name
  until kimchi knows its chat.
- **FOLDER** is the last part of the chat's folder, or `~` for the workspace home. The details
  (`i`) show the full path.
- **STATUS** is `Active` or `Disconnected` for a running session, and empty for a saved chat.

`→` asks the workspace's kimchi for the list over ssh. This takes a few seconds and wakes
nothing. The running sessions show at once, and all keys work during the load. Going back
cancels it. A loaded list stays until the panel closes. A failed load runs again on the next `→`.

| Workspace | What you see |
|---|---|
| The list loads | The running sessions and `Loading saved chats…` |
| No chats | `(no sessions in this workspace)` |
| The list fails, or takes more than 15 seconds | The running sessions, the `+ Resume a saved chat` row, and `Could not list saved chats: <reason>. Press ← then → to try again.` |
| Hibernated | The `+ Resume a saved chat` row and `Hibernated: no running sessions. Saved chats are kept.` |
| Starting | The `+ Resume a saved chat` row and `This workspace is still starting. Its sessions show when it is ready.` |

| Key | Action |
|---|---|
| `↑` / `↓` (or `k` / `j`) | Move between rows |
| `Enter` on a running session | Attach to it (see [Attached to a session](#attached-to-a-session)). Wakes the workspace if needed. If the session ended since the list was read, kimchi says `Session <name> is no longer running.` and shows the list again |
| `Enter` on a saved chat | Open it in a new tmux session, in the chat's folder, or in the workspace home when that folder is gone. Nothing is cloned. When the chat runs by now, kimchi attaches to it. If the chat was deleted, kimchi says `This chat no longer exists in <workspace>.` and shows the list again |
| `Enter` on `+ Resume a saved chat` | Start a new session that runs `kimchi --resume` in the workspace. It starts in `~/<repo>` when your current repo is already cloned there, otherwise in the workspace home. Nothing is cloned. The remote kimchi's own `/resume` picker then lists the chats saved in that folder: from this command, from Kimchi Studio and from plain ssh. `Tab` shows the chats of every folder |
| `n` | Start a new kimchi session in this workspace |
| `d` | Stop the selected session, after a confirmation (see below). Only for a running session |
| `i` | Show details of the selected session or chat, with its full folder. Does nothing on the resume row |
| `/` | Search (see below) |
| `←` / `Esc` / `Ctrl+C` / `q` / `x` | Back to the workspace level, with the same workspace selected |

Kimchi does not always know which chat a running session has open: for example with a remote
kimchi older than 1.43, or while it waits at a startup question. Then `Enter` on a saved chat
asks first: `A running session may already use this chat. Opening it twice can split it. Open
anyway?` It lists `Cancel` first, then `Open anyway`.

Stopping a session ends its tmux session, so the remote kimchi exits. Its chat stays saved in
the workspace, and `/resume` there finds it. The confirm is titled `Stop session` and asks
`Stop session <name> in <workspace>? kimchi exits. Saved chats stay in the workspace.` For a session with a title,
`<name>` is `<title> (<name>)`. It lists `Cancel` first, then `Stop <name>`, and starts on `Cancel`. `Esc` cancels. After a stop kimchi says
`Stopped <name>` and shows the list again. If the stop fails, it warns with tmux's reason.

### Search

`/` focuses the search line on either level. Typing filters the rows (case-insensitive
substring): workspaces by name, sessions by title, full folder and tmux name. While the search line has focus, letters are text,
not shortcuts.

| Key | Action |
|---|---|
| `↑` / `↓` | Move inside the results |
| `Backspace` | Edit the query |
| `Ctrl+U` | Clear the query and stay in search |
| `Enter` | Act on the selected row and leave search |
| `→` / `←` | Leave search and go into the selected workspace, or back to the workspaces |
| `Esc` / `Ctrl+C` | Clear the query and leave search |

The search hint names the arrow that works on the level: `→: open` on the workspace level,
`←: back` on the session level.

When the query is cleared (`Esc` or `Ctrl+U`), the selected row stays selected. When nothing
matched, the first row is selected.

The create row stays visible while you search. Without a match the panel says
`No workspaces match.` or `No sessions match.` The resume row, where it shows, stays too. A query you leave with `→` stays in place when you
come back with `←`. Then the first `Esc` clears it, and the next one closes the panel.

Rename and delete keep you in the panel and refresh it. The panel opens again at the workspace
level. Every other action closes it. `/sync` is no longer a key in this panel. Use the `/sync`
command.

In a narrow terminal the columns go away in this order: CREATED, STATUS, RUNNING. On the session
level: LAST ACTIVE, FOLDER, STATUS. Then the name is cut. The hint wraps onto more lines.

## Statuses

Workspace rows use the same words as the web console. Session rows are not a console concept, so they keep kimchi's own words, with the same capital first letter.

| Status | Row | Meaning |
|---|---|---|
| **Active** | workspace | The workspace is running |
| **Starting** | workspace | The workspace is still starting. It is not contacted, and its running session count is `?` |
| **Hibernated** | workspace | The workspace is suspended. Its running session count is `?` until you wake it |
| **Deleting** | workspace | The workspace is being deleted. Nothing can run in it |
| **Failed**, **Terminated** | workspace | The workspace stopped with an error. Delete it, or open the console for details |
| **Idle** | workspace | Shown when the backend reports an unknown status |
| **Active** | session | A client is attached to the tmux session (you, or another terminal). After a local terminal is killed while attached, the row can stay Active for a few minutes, until the workspace notices the lost connection |
| **Disconnected** | session | kimchi runs in the tmux session, and no client is attached |
| (empty) | session | A saved chat that does not run in tmux |

Deleted workspaces are not in the list. The console shows them under "Recently deleted", and
restores them for 30 days.

The RUNNING column shows how many tmux sessions run kimchi in a workspace. It shows `?` when
kimchi did not ask (Starting, Hibernated, Deleting, Failed, Terminated). When kimchi asked and
could not reach a running workspace (ssh failed or took longer than 8 seconds), the row keeps
its console status and the `?` is red. The details view (`i`) then says
`Could not reach this workspace.` It shows `-` when the workspace has no tmux 3.2 or newer: a
session there stops when you disconnect, so there is nothing to count.

## States you can reach

| State | What you see |
|---|---|
| Not in the TUI (print, JSON, RPC mode) | `/remote-workspace needs the interactive terminal.` |
| No credentials | `Sign in first: run /login.` |
| Credentials rejected | `Could not verify your credentials: <reason>` |
| Listing fails | `Could not list workspaces: <reason>`. The panel does not open |
| No workspaces | The create wizard opens, titled `Create your first workspace` |
| Last workspace deleted | The panel stays open with only the create row and `(no workspaces)`. Press `Enter` or `c` to create one |
| Workspace does not start in time (new session) | `The workspace did not start in time. Try again from /remote-workspace.` |
| kimchi is not installed in the workspace | `kimchi is not installed in <workspace>. Open a shell (Enter) to check.` Nothing starts |
| ssh fails before kimchi starts | `Could not prepare <workspace>: <reason>`, or `Could not start session <name>: <reason>` |
| The session's ssh exits with an error | `ssh exited with code <code>.` (not for 0, 130 or 143), then the after-leave notice |

## Create a workspace

`c` in the panel opens the wizard titled "Create a workspace". When you have no workspaces,
`/remote-workspace` opens it straight away, titled "Create your first workspace". The wizard
sits in place of the editor.

| Key | Action |
|---|---|
| `←` / `→`, `Tab` / `Shift+Tab` | Move between the tabs (they wrap around) |
| `↑` / `↓` | Move in a list |
| `Enter` | Go to the next tab, or pick the row |
| `Esc` | Cancel. On the Template tab, Esc first clears the filter |

The tabs show `■` when done and `□` when not. The last tab, `Create`, has no box.

1. **Name.** The current folder name is filled in. The name is trimmed and must not be empty
   (`Enter a name for the workspace.`).
2. **Template.** Type to filter by name or description. Each row shows the description and the
   size the template sets (for example `4 vCPU · 8Gi`). CPU is shown in vCPU, so `4000m` reads
   `4 vCPU` and `250m` reads `0.25 vCPU`. The last row, `+ Create new template…`,
   opens `<console>/workspace-templates/new?org=<your org>` and ends the wizard: create the
   template in the console, then run `/remote-workspace` again. An organization without templates
   gets one row, **Default**: the workspace is created without a template, and the server picks
   its own size. If the templates do not load, the wizard says `Could not load templates: <reason>`
   and still offers Default.
3. **Connections.** Optional. Connect your accounts (GitHub, GitLab and any other OAuth app your
   organization added) before the workspace is created. See [Connect accounts](#connect-accounts)
   below.
4. **Credentials.** Optional. A list of your credentials, all checked. Each row shows the name of
   the environment variable the workspace gets, with the credential's own name and host below it.
   `Space` unchecks or checks a row. `Enter` goes on. **The list is fixed when the workspace is
   created**, so you cannot add or remove a credential later. `Add more…` opens the console's
   Credentials page (`<console>/secrets?org=<your org>`) and keeps the wizard open. `r` refreshes
   the list. A new sign-in on the Connections tab also adds its credential to the list. Your
   unchecked rows stay unchecked. Without credentials, or while they load, a `Continue` row takes
   the place of the list. If the loaded list is empty, the workspace gets no credentials. If the
   list does not load, the wizard says
   `Could not load credentials: <reason>. All your credentials will be added.` If only a refresh
   fails, the older list and your choices stay. One thing is separate: starting a kimchi session
   or opening a shell still copies a git token you saved with kimchi for the repo's host, also when
   you uncheck that host's credential here.
5. **Create.** Shows the name, the template, the connections and the credentials. The credentials
   line says `all`, `none` or, for example, `2 of 3`. The connections are on one line (for
   example `Connections: GitHub connected, GitLab not connected, +2 more connected`).
   GitHub and GitLab show when the organization has apps for them. Other apps count only when
   connected. Without any app the line is `Connections: none`. `Enter` creates the workspace. If the
   name or the template is missing, the tab says so and `Enter` takes you to that tab.

Every link is shown as text first, so you can open it yourself when no browser starts (for
example over SSH).

After `Enter`, the "Remote workspace" progress overlay shows "Creating workspace", then
"Starting workspace". When the workspace is ready, kimchi asks what to do next:
`Start a new session here`, `Open a shell` or `Done`.

| State | What you see |
|---|---|
| You press `Esc` in the wizard | `No workspace was created. Run /remote-workspace when you're ready.` |
| Quota reached (HTTP 429) | `You've reached your workspace limit: <reason>.` on the Create tab. Your answers stay |
| Not allowed, or the org requires a template (HTTP 403/409) | `<server reason> Ask an admin, or pick another template.` on the Create tab. Your answers stay |
| A selected credential was deleted (HTTP 403) | `A selected credential is no longer available. Refresh the list on the Credentials step.` on the Create tab. Your answers stay |
| Any other create error | `Could not create the workspace: <reason>` on the Create tab. Your answers stay |
| The workspace does not start within 10 minutes | `The workspace did not start in time. Try again from /remote-workspace.` |
| The workspace was created, but kimchi cannot reach it | `The workspace was created, but kimchi could not reach it: <reason>. Try again from /remote-workspace.` |
| You press `Esc` on the progress overlay while it starts | `Workspace "<name>" was created and is still starting. Open it later from /remote-workspace.` |

### Connect accounts

The Connections tab lists every OAuth app that someone in your organization added in the
console, one row per app, as `<app name> · <host>`, with your own connection state. GitHub apps
come first, then GitLab apps, then all other apps by name. Kimchi treats an app as GitHub when
one of its host patterns is `github.com` or `*.github.com`, and as GitLab the same way with
`gitlab.com`. For any other app the host is its first host pattern, without a leading `*.`. An
app without host patterns is not listed. Apps created automatically for an MCP server (apps
with `discovery` set) are not listed either. The last row is `Continue`, which always moves on:
connections are optional. The cursor starts there, so `Enter` goes on without opening a
browser. `↑` goes to the apps. After a sign-in the cursor moves to the next app that needs one.

On an app row the help line says `←→ steps · ↑↓ select · enter connect · esc cancel`. On the
`Continue` row, and when no app is listed, it says `enter next` as on the other tabs.

| Row status | Meaning | `Enter` |
|---|---|---|
| `✓ connected` | You are signed in with this app | Says `<app name> is already connected.` A connected host is never asked again. The note goes away when you move the cursor |
| `not needed` | Another app for the same host is connected | Nothing |
| `reconnect` | The connection broke (the provider refused a token refresh) | Starts the sign-in |
| `not connected` | You never signed in with this app | Starts the sign-in |

**Why connect now.** The backend gives every connected OAuth token to a new workspace, not only
git ones, and only when the workspace is created. Known hosts get a fixed environment variable,
for example `GH_TOKEN` (github.com), `GITLAB_TOKEN` (gitlab.com), `BOT_API_TOKEN`
(atlassian.net) and `SENTRY_AUTH_TOKEN` (sentry.io). Other hosts get a variable named after the
secret. A connection made later reaches only workspaces created after it. So the Connections tab
comes before Create.

**The sign-in.** `Enter` on a row asks the backend for a sign-in link and opens it in your
browser. The tab shows `Opening <app name> in your browser…`, then
`Waiting for <app name> in the browser. Come back here when you're done. (Esc to cancel)` with the
link under it, so you can open it yourself when no browser starts (for example over SSH). The
browser finishes the sign-in on the Kimchi console's `/oauth/callback` page, so the browser
needs a console session. Kimchi checks the app every 1.5 seconds. While it waits, only `Esc`
works: it stops the wait and keeps you on the Connections tab. The help line then says only
`esc: cancel sign-in`.

| State | What you see |
|---|---|
| The sign-in finishes | The row turns `✓ connected` and kimchi says `<app name> connected.` |
| It does not finish within 10 minutes (the backend's sign-in lifetime) | `<app name> sign-in did not finish in time. Try again.` |
| You deny access in the browser | Kimchi cannot see this. Press `Esc`, or wait for the timeout |
| The sign-in cannot start | `Could not start the <app name> sign-in: <reason>` |
| The apps do not load | `Loading OAuth apps…` while they load, then `Could not load OAuth apps: <reason>` and `Continue` |
| The organization has no OAuth app | `Your organization has no OAuth apps yet. Ask an admin to add one in Kimchi Console → Connectors.` and `Continue` |

Closing the wizard also stops any wait. Disconnecting an app is done in the console.

Once the workspace exists, the wizard does not open again. Creating again would make a second
workspace. Find the new one in `/remote-workspace`.

Kimchi reads your credentials again before every request, so a long stay in the wizard does not
use an expired token.

## Starting a new session (`n`)

The progress overlay is titled "Remote workspace". Its activity line depends on the workspace
status: "Starting session" for a running workspace, "Resuming remote workspace" for a
hibernated one, and "Waiting for the workspace to start" for one that is still starting.
Reattaching to a session (`Enter` on the session level) and the resume row use the same lines.

The steps:

1. Wake the workspace and wait until it is ready.
2. Copy your local git name and email, a git token you saved with kimchi for the repo's host,
   and your harness config. A failure there only warns.
3. `Preparing the workspace`: one ssh call writes kimchi's tmux config, finds tmux and kimchi,
   and clones your repo when needed.
4. With tmux: one ssh call starts kimchi in a new detached tmux session. Then kimchi hands your
   terminal to `ssh -t … tmux attach`. Without tmux, see
   [Without tmux](#without-tmux).

What the session clones depends on your current folder. Nothing is uploaded with rsync.

| Your folder | The session |
|---|---|
| A git repo with an https or ssh `origin` | Clones that repo (shallow) into `~/<repo>` in the workspace and starts there |
| `~/<repo>` already exists in the workspace | Uses it as it is, without a pull or a reset, and says `Using the existing folder ~/<repo>.` |
| Your branch exists on `origin` | Checks out your branch |
| Your branch is not on `origin` (checked offline) | Checks out the default branch (`origin/HEAD`) and tells you. If no default is known, git picks one |
| Detached HEAD | Checks out the default branch |
| Not a git repo, or no `origin` | Clones nothing and starts in the workspace home |
| `~/<repo>` exists, is not empty and is not a git clone | Leaves the folder alone and starts in the workspace home, with the warning below |
| The clone takes more than 100 seconds | Stops it and starts in the workspace home, with the warning below. Nothing half-cloned is left |
| The clone fails (for example, a private repo without a token) | Starts in the workspace home and warns: `Could not clone <owner/repo>: <git's last error line>. The session started in the workspace home.` |

The session name is `<folder>-<6 random characters>`, at most 40 characters, where the folder
is the one kimchi starts in. A session from the resume row is named `resume-<6 random characters>`.

### Attached to a session

While you are attached, the screen belongs to the kimchi in the workspace. tmux shows one line
at the bottom:

```
Ctrl+\ leaves · kimchi keeps running              REMOTE WORKSPACE · <workspace>
```

A terminal narrower than 80 columns shows only the left part.

- `Ctrl+\` detaches. The session keeps running.
- Quitting kimchi (`/quit`, `Ctrl+C` twice) ends the session. Its chat stays saved.
- The terminal title is `<session> · <workspace> (remote)`. Local kimchi sets its own title again
  when you leave.
- Closing your terminal or losing the network is a detach too. Reattach from
  `/remote-workspace`. The session can still show **Active** for a few minutes after that,
  because the workspace only later notices that the connection is gone.

When ssh returns, local kimchi asks tmux whether the session still runs and shows one notice:

| Outcome | Notice |
|---|---|
| Still running | `Left <session> in <workspace>. It keeps running. Open /remote-workspace to return.` |
| Ended | `Session <session> in <workspace> ended. To continue a saved chat, open /remote-workspace.` |
| Unknown (ssh failed) | `Left <session> in <workspace>.` |

Kimchi cannot show notices while ssh owns the terminal. So information from before the
handover that is not a warning (`Using the existing folder ~/<repo>.`) is added to this notice.

What you need to know inside the session is also shown on the remote screen. With tmux, a
failed clone replaces the bottom line for 4 seconds, or until you press a key, with
`Could not clone <owner/repo>. Started in home. Leave to see why.` Without tmux, the full text
of the failed clone and the missing tmux is printed before kimchi starts.

A hibernated workspace stops every process, so its tmux sessions end too. The chats stay
saved. While the workspace hibernates, use `+ Resume a saved chat` to continue one. A workspace hibernates after a period
without activity that the platform measures. An agent that works in tmux while nobody is
connected may not count as activity.

### Without tmux

When the workspace has no tmux 3.2 or newer, kimchi runs over plain ssh
(`cd <folder> && exec kimchi`) and warns first:
`This workspace has no tmux 3.2+, so the session stops when you disconnect. Saved chats stay in the workspace.`
The same text is printed in the workspace before kimchi starts. The warning stays on screen
after you come back. The session ends when you leave, so the
notice after it is always the "ended" one. `Ctrl+\` goes to the remote kimchi in this mode;
leave with `/quit`. The session level lists the saved chats, and
`Enter` opens one the same way.

### The remote contract

Kimchi Studio and other clients can share these sessions. A client that follows this contract
gets sessions that `/remote-workspace` lists and attaches, and the other way around:

- tmux runs on the private socket `kimchi` (`tmux -L kimchi`) with the config file
  `~/.config/kimchi/tmux.conf`. The user's `~/.tmux.conf` is not read. A client may write its
  own copy of the config with the same content. The config includes the bottom line.
- Session names match `^[a-z0-9-]{1,64}$`. The session option `@kimchi_workspace` holds the
  workspace display name.
- The pane runs `bash -lc 'exec kimchi'`, `bash -lc 'exec kimchi --resume'`, or
  `bash -lc 'exec kimchi --session "$1"' kimchi <chat file>`, in the session's folder.
- A client can link a session to its chat: the pane's process holds the socket
  `~/.config/kimchi/live-sessions/<ref>.sock`, where `<ref>` is the last 6 characters of the
  chat ID. Without the socket the chat is unknown.
- The environment has `KIMCHI_TMUX=1`, `KIMCHI_WORKSPACE_NAME=<name>` and
  `COLORTERM=truecolor`.
- Listing uses `list-sessions -F` with the fields session name, created, last activity,
  attached clients and pane folder, separated by tab characters.
- Chats are in the remote kimchi's normal session store. No client writes there.

### Known limits

- A chat that is open in Kimchi Studio or in a manual ssh shell looks like a saved chat. Opening
  it again runs two kimchis on one chat, and the chat can split into two branches.
- Forked chats are not in the list. Use `/resume` in the workspace for them.
- Chats in a custom session folder (`--session-dir`) cannot be opened from the list.
- Listing starts kimchi in the workspace for a moment, so it can write its usual config and
  cache files there.

## Seeing that you are remote

Kimchi running inside a workspace shows a badge as the first part of its status line, in the
theme's accent color. In a session that `/remote-workspace` started, the badge names the
workspace (from `KIMCHI_WORKSPACE_NAME`), cut to 24 characters:

```
 REMOTE WORKSPACE · QA Fix 1  · ● default → shift+tab · kimi-k2 → ctrl+p · 12% ctx   / for commands
```

Without the name (plain `ssh` that kimchi did not start, or an older client) the badge is
`REMOTE WORKSPACE`. On a narrow terminal the badge shortens to `REMOTE` before any other
status part is dropped, and `REMOTE` itself is never dropped. When even the main parts do not
fit, the line is cut at the right edge, so the context percentage goes first. It needs a
kimchi release with this change in the workspace.

Kimchi inside kimchi's own tmux also skips the local "tmux needs extended-keys" startup
warning, because kimchi's tmux config already turns them on.

Local kimchi shows nothing new. No label means local.

## Header and yolo warning

On macOS and Linux the startup header promotes `/remote-workspace`. Inside a workspace it says
that you are in one. On Windows the header keeps the Ferment tips.

The yolo status line is short, so it fits small terminals:

| Where | Plain yolo | `--dangerously-skip-permissions` |
|---|---|---|
| macOS, Linux | `Warning: In YOLO Kimchi never asks for permissions. Use in /remote-workspace` | `Warning: Kimchi never asks for permissions and ignores your deny rules. Use in /remote-workspace` |
| Inside a workspace | `Warning: In YOLO Kimchi never asks for permissions.` | the same |
| Windows | `Warning: In YOLO Kimchi never asks for permissions.` | `Warning: Kimchi never asks for permissions and ignores your deny rules.` |

ACP clients keep the old yolo texts and the old permission mode description, because they
cannot run this command.

## Related

- [teleport.md](teleport.md): `/terminal`, `/sync` and `/ssh-config`.
