# `/remote-workspaces`

`/remote-workspaces` is the one place in the terminal to see your remote workspaces, open a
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
   30 days.
3. It opens the browser panel as soon as the list answers, or the create wizard if you have
   no workspaces yet.
4. Behind the panel, it asks each running workspace for its tmux sessions, over ssh with a
   read-only token, with an 8 second limit for each workspace. Until a workspace answers, its
   RUNNING SESSIONS cell shows a dim `…`. Each count fills in on its own. **Listing never
   wakes a workspace.** Starting, hibernated, deleting, failed and terminated workspaces are
   not contacted.
5. When a running workspace has answered, kimchi also loads its sessions and saved chats in
   the background, so `→` usually shows them at once. At most 3 of these ssh jobs (step 4 and
   step 5 together) run at the same time. All of them stop when the panel closes.
6. It refreshes `~/.config/kimchi/ssh_config` in the background, so `ssh <alias>` keeps
   working. The details view (`i`) shows each workspace's alias.

Kimchi keeps the last list and the loaded sessions in memory, also after `/new` and
`/resume`. The next open shows them at once and refreshes them behind: a workspace keeps its
last count until its new count arrives, and a new list replaces the shown one. If the
refresh fails, the kept list stays and the panel says
`Could not refresh the list: <reason>. It may be out of date.` If the workspace you look at
is gone from the new list, the panel goes back to the workspace table and says
`This workspace no longer exists.` The same text shows when the workspace selected in the
table is gone. After a delete, the deleted workspace is not shown again.
After you open, start or stop a session, the kept sessions of that workspace are dropped, and
the next `→` loads them fresh. A stopped session also leaves the kept count at once. Kimchi
keeps the chat titles it saw: if the next chat list fails, or while it loads, a running
session still shows its title. A session kimchi never saw with a title shows its tmux name.

Only the first open, with nothing kept, shows the line `Loading remote workspaces…` above the
editor while steps 1 and 2 run. It goes away when the panel or the wizard opens, or when an
error is shown. Only a fresh list opens the first-workspace wizard: when a kept list was shown
and the fresh list is empty, the panel shows `(no workspaces)`, and `c` still creates one.

## The browser panel

The panel has two levels: the workspace table, and the sessions of one workspace.

### Workspace level

```
╭───────────────────────────── Remote workspaces ──────────────────────────────╮
│ / Search workspaces…                                                         │
├──────────────────────────────────────────────────────────────────────────────┤
│   WORKSPACE               RUNNING SESSIONS  STATUS      CREATED              │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   + Create new workspace                                                     │
│ > storefront-redesign ›   3                 Active      15m ago              │
│   payments-api ›                            Hibernated  2d ago               │
│                                                                              │
│   enter: open shell  →: sessions  n: new session  c: create                  │
│   /: search  i: details  d: delete  r: rename  esc: close                    │
╰──────────────────────────────────────────────────────────────────────────────╯
```

The `+ Create new workspace` row is always first. The selection starts on the workspace you
last opened, changed or created in this kimchi process, or on the first one. After a rename,
delete or stop, or when a session is no longer running, the panel opens again and shows the
result above the key hints until the next key. After a stop it opens on the sessions of that
workspace, also when the stop failed or you cancelled it. The same text stays in the chat.
The key hints name only the keys that work on the selected row. On a Failed, Deleting or
Terminated workspace, `Enter`, `→` and `n` only explain why nothing runs there, so the hint is
`c: create  /: search  i: details` and `d: delete  r: rename  esc: close`.
Workspaces are sorted by creation date, newest first. The API does not report their last activity.
`›` after a name means that `→` opens the workspace: its sessions, or the row that resumes it.
Failed, Deleting, Terminated and unreachable workspaces have no `›`. It also shows while the
count is still `…`.

Rows show the workspace name as you typed it, the same as the console (for example
`QA Test_1`). A workspace without a name shows its SSH alias, then the first 8 characters of
its ID. Kimchi gives such a workspace the name of your local folder when you start or open a
session in it, stop a session, or resume it from the panel. Search matches the name a
row shows, and the SSH alias of a named workspace. An alias query must start with `kimchi-`
and continue past the prefix, for example `kimchi-pay` or the full alias. `kimchi` and
`kimchi-` alone do not match through the alias, but still match names and the displayed
aliases of unnamed workspaces as before.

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

Opening a raw shell with `Enter` uses the same connecting and closing lines as `/terminal`: after a normal `exit` or Ctrl-D, local Kimchi prints `Left <workspace-name>.`.

`→` on a hibernated or starting workspace opens its session level with only the
`Resume and load sessions` (or `Load sessions when ready`) and `+ Start new session` rows
(see [Hibernated and starting workspaces](#hibernated-and-starting-workspaces)). `→` itself
wakes nothing. `→` does not open other workspaces whose sessions kimchi did not list. It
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
│ / Search sessions…                                                           │
├──────────────────────────────────────────────────────────────────────────────┤
│   SESSION                   FOLDER      STATUS   LAST ACTIVE                 │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│   + Start new session                                                        │
│ > Fix flaky checkout test   storefront  Running  15m ago                     │
│   Why is the bundle so big  storefront  Saved    1d ago                      │
│   Plan the landing page     ~           Saved    3d ago                      │
│                                                                              │
│   ←: workspaces  enter: open  n: new session  /: search                      │
│   i: details  d: stop  esc: back                                             │
╰──────────────────────────────────────────────────────────────────────────────╯
```

The `+ Start new session` row is always first. It does what `n` does. The selection starts on
the first session or chat below it, or on `+ Start new session` when there is none.

The rows are the chats saved in the workspace, from all folders. These are the chats that
`/resume` shows there with `Tab`, without forked chats (see [Known limits](#known-limits)).
Running sessions come first, then saved chats, each with the newest activity first. All chats
are listed.

- **SESSION** is the title of the chat, or `(untitled)`. A running session shows its tmux name
  until kimchi knows its chat.
- **FOLDER** is the last part of the chat's folder, or `~` for the workspace home. The details
  (`i`) show the full path.
- **STATUS** is `Running` for a running session, whether a terminal is attached or not, and
  `Saved` (dim) for a saved chat. The details (`i`) of a running session show
  `Client connected: yes` or `no`.

`→` asks the workspace's kimchi for the list over ssh. This takes a few seconds and wakes
nothing. When the background load (see [What happens when you run it](#what-happens-when-you-run-it))
already runs, `→` waits for it instead of asking again. The running sessions show at once,
and all keys work during the load. Going back cancels it. A loaded list stays until the
panel closes. A failed load runs again on the next `→`.

When kimchi already has the list in memory, `→` shows it at once and refreshes it with no
note, the same way the workspace list refreshes. `Loading sessions…` shows only while no
session or chat row is shown. If the refresh fails, the rows stay and the failure note shows.

| Workspace | What you see |
|---|---|
| The list loads | `+ Start new session`, the running sessions and `Loading sessions…` |
| The list from memory refreshes | `+ Start new session` and the rows from memory, no note (`Loading sessions…` when the list from memory has no rows) |
| The refresh fails | `+ Start new session`, the rows from memory, and `Could not list saved chats: <reason>. Press ← then → to try again.` |
| No chats | `+ Start new session` and `(no sessions in this workspace)` |
| The list fails, or takes more than 15 seconds | `+ Start new session`, then `+ Resume a saved chat`, the running sessions, and `Could not list saved chats: <reason>. Press ← then → to try again.` |
| Hibernated | `Resume and load sessions`, then `+ Start new session`, and `Workspace is hibernated, no running sessions. Resume workspace to load sessions.` |
| Starting | `Load sessions when ready`, then `+ Start new session`, and `This workspace is still starting. Load its sessions when it is ready.` |
| The wake runs | The same rows, and `Resuming the workspace… This can take a minute.` (hibernated) or `Waiting for the workspace to start…` (starting) |
| The wake fails | The same rows, and `Could not resume the workspace: <reason>. Press Enter to try again.` |

| Key | Action |
|---|---|
| `↑` / `↓` (or `k` / `j`) | Move between rows |
| `Enter` on a running session | Attach to it (see [Attached to a session](#attached-to-a-session)). Wakes the workspace if needed. If the session ended since the list was read, kimchi says `Session <name> is no longer running.` and shows the list again |
| `Enter` on a saved chat | Open it in a new tmux session, in the chat's folder, or in the workspace home when that folder is gone. Nothing is cloned. When the chat runs by now, kimchi attaches to it. If the chat was deleted, kimchi says `This chat no longer exists in <workspace>.` and shows the list again |
| `Enter` on `Resume and load sessions` or `Load sessions when ready` | Resume the workspace and stay in the panel. When it is ready, its sessions and saved chats load into the list (see [Hibernated and starting workspaces](#hibernated-and-starting-workspaces)). The hint on this row is `←: workspaces  enter: resume  n: new session  /: search` and `esc: back`. While the wake runs, `Enter` does nothing, so the hint is `←: workspaces  n: new session  /: search` and `esc: back` |
| `Enter` on `+ Start new session`, or `n` | Start a new kimchi session in this workspace. The hint on this row is `←: workspaces  enter: start  /: search` and `esc: back` |
| `Enter` on `+ Resume a saved chat` | Start a new session that runs `kimchi --resume` in the workspace. It starts in `~/<repo>` when your current repo is already cloned there, otherwise in the workspace home. Nothing is cloned. The remote kimchi's own `/resume` picker then lists the chats saved in that folder: from this command, from Kimchi Studio and from plain ssh. `Tab` shows the chats of every folder |
| `d` | Stop the selected session, after a confirmation (see below). Only for a running session |
| `i` | Show details of the selected session or chat, with its full folder. In a short terminal the last line is `…` when the fields do not fit. Does nothing on the action rows (`Resume and load sessions`, `+ Start new session`, `+ Resume a saved chat`) |
| `/` | Search (see below) |
| `←` / `Esc` / `Ctrl+C` / `q` / `x` | Back to the workspace level, with the same workspace selected |

### Hibernated and starting workspaces

```
│ > Resume and load sessions                                                   │
│   + Start new session                                                        │
│   Workspace is hibernated, no running sessions. Resume workspace to load     │
│   sessions.                                                                  │
```

kimchi cannot list the sessions of a hibernated or starting workspace without waking it, so
their session level shows an action row instead of the list. The row is selected when the
level opens. It reads `Resume and load sessions` for a hibernated workspace and
`Load sessions when ready` for a starting one. Only `Enter` on this row wakes the workspace.
`→`, search and the other keys wake nothing.

`Enter` on the row resumes the workspace (the same wake as before a new session) and waits
until it takes traffic. This can take a minute or more for a cold workspace. The panel stays
open, and every key keeps working. A second `Enter` while it runs does nothing, and the hint
leaves out `enter: resume` until the wake ends. If a fresh list calls the workspace active
first, the row and the waking note stay until the wake ends. When the
workspace is ready, kimchi asks it for its tmux sessions, and the list fills in: the running
sessions at once, then the saved chats. The workspace row reads `Active` with its session
count. Nothing opens: pick a session or chat as on a running workspace. The next
`/remote-workspaces` shows the woken workspace as `Active` at once.

If the wake fails, the note shows the reason and the row stays, so `Enter` tries again. When
the workspace did not start in time, the note reads `Could not resume the workspace: The
workspace did not start in time. Press Enter to try again.` When
the workspace woke but kimchi could not reach it after, the reason is
`Could not reach the workspace after it resumed`.

`←`, `Esc` or closing the panel during the wake stops waiting. The wake itself goes on in the
backend, so the workspace usually becomes active anyway. When you come back, the row shows
again, and `Enter` loads the sessions quickly once the workspace runs. The next
`/remote-workspaces` shows the new status.

`n` and `+ Start new session` still wake the workspace and open a new session, as before. On a
running workspace whose chat list failed, `+ Resume a saved chat` stays below
`+ Start new session`.

Kimchi does not always know which chat a running session has open: for example with a remote
kimchi older than 1.43, or while it waits at a startup question. Then `Enter` on a saved chat
asks first: `A running session may already use this chat. Opening it twice can split it. Open
anyway?` It lists `Cancel` first, then `Open anyway`.

Stopping a session ends its tmux session, so the remote kimchi exits. Its chat stays saved in
the workspace, and `/resume` there finds it. The confirm is titled `Stop session` and asks
`Stop session <name> in <workspace>? kimchi exits. Saved chats stay in the workspace.` For a session with a title,
`<name>` is `<title> (<name>)`. It lists `Cancel` first, then `Stop <name>`, and starts on `Cancel`. `Esc` cancels. After a stop kimchi says
`Stopped <name>` above the hints and opens the sessions of that workspace again, without the
stopped session. If the stop fails, it warns with tmux's reason, on the same sessions. After a
cancel the sessions show again with no message. `←` goes to the workspace list.

### Search

The search line is the first line under the title, with a divider under it. When it is empty
it reads `/ Search workspaces…` or `/ Search sessions…`. `/` focuses it on either level. Typing filters the rows (case-insensitive
substring): workspaces by name and SSH alias, sessions by title, full folder and tmux name. For a named workspace, an alias query
must go past the `kimchi-` prefix, as described above. While the search line has focus, letters are text, not shortcuts.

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
matched, the first workspace or session is selected.

The create row stays visible while you search. Without a match the panel says
`No workspaces match.` or `No sessions match.` `+ Start new session` and the resume row, where it shows, stay too. A query you leave with `→` stays in place when you
come back with `←`. Then the first `Esc` clears it, and the next one closes the panel.

Rename, delete and stop keep you in the panel and refresh it. After a rename or delete the
panel opens again at the workspace level. After a stop it opens again on the sessions of that
workspace. Every other action closes it. `/sync` is no longer a key in this panel. Use the `/sync`
command.

In a narrow terminal the columns go away in this order: CREATED, STATUS, RUNNING SESSIONS. On the session
level: LAST ACTIVE, FOLDER, STATUS. Then the name is cut. The hint wraps onto more lines.

## Statuses

Workspace rows use the same words as the web console. Session rows are not a console concept, so they use kimchi's own words, with the same capital first letter.

| Status | Row | Meaning |
|---|---|---|
| **Active** | workspace | The workspace is running |
| **Starting** | workspace | The workspace is still starting. It is not contacted, and its running session count is empty |
| **Hibernated** | workspace | The workspace is suspended. Its running session count is empty until you wake it |
| **Deleting** | workspace | The workspace is being deleted. Nothing can run in it |
| **Failed**, **Terminated** | workspace | The workspace stopped with an error. Delete it, or open the console for details |
| **Idle** | workspace | Shown when the backend reports an unknown status |
| **Running** | session | kimchi runs in the tmux session. A terminal may be attached or not. The details (`i`) say which in `Client connected` |
| **Saved** | session | A saved chat that does not run in tmux |

Deleted workspaces are not in the list. The console shows them under "Recently deleted", and
restores them for 30 days.

The RUNNING SESSIONS column shows how many tmux sessions run kimchi in a workspace. It is empty
when kimchi did not ask (Starting, Hibernated, Deleting, Failed, Terminated), and the details
view (`i`) shows `Running sessions  -`. When kimchi asked and could not reach a running
workspace (ssh failed or took longer than 8 seconds), the row keeps its console status and the
column shows a red `?`. The details view then says `? Could not reach this workspace.` While
kimchi still asks a running workspace, the column and the details show a dim `…`. The
column shows `-` when the workspace has no tmux 3.2 or newer: a
session there stops when you disconnect, so there is nothing to count.

## States you can reach

| State | What you see |
|---|---|
| Not in the TUI (print, JSON, RPC mode) | `/remote-workspaces needs the interactive terminal.` |
| No credentials | `Sign in first: run /login.` |
| Credentials rejected | `Could not verify your credentials: <reason>` |
| Listing fails | `Could not list workspaces: <reason>`. The panel does not open |
| Listing fails, with a kept list | The panel shows the kept list and `Could not refresh the list: <reason>. It may be out of date.` |
| The shown workspace is gone from a fresh list | The panel goes back to the workspace table and says `This workspace no longer exists.` |
| The selected workspace is gone from a fresh list | The panel says `This workspace no longer exists.`, and the selection moves to the first workspace. It says nothing when you were deleting that workspace, or when another message already shows |
| No workspaces | The create wizard opens, titled `Create your first workspace` |
| Last workspace deleted | The panel stays open with only the create row and `(no workspaces)`. Press `Enter` or `c` to create one |
| Workspace does not start in time (new session) | `The workspace did not start in time. Try again from /remote-workspaces.` |
| Resume from the session level runs | The panel stays open with `Resuming the workspace… This can take a minute.` or `Waiting for the workspace to start…` |
| Resume from the session level fails | `Could not resume the workspace: <reason>. Press Enter to try again.` The row stays |
| `←` or `Esc` during that resume | The panel stops waiting. The wake goes on in the backend |
| kimchi is not installed in the workspace | `kimchi is not installed in <workspace>. Open a shell (Enter) to check.` Nothing starts |
| ssh fails before kimchi starts | `Could not prepare <workspace>: <reason>`, or `Could not start session <name>: <reason>` |
| The session's ssh exits with an error | `ssh exited with code <code>.` (not for 0, 130 or 143), then the after-leave notice |

## Create a workspace

`c` in the panel opens the wizard titled "Create a workspace". When you have no workspaces,
`/remote-workspaces` opens it straight away, titled "Create your first workspace". The wizard
sits in place of the editor.

| Key | Action |
|---|---|
| `←` / `→`, `Tab` / `Shift+Tab` | Move between the tabs (they wrap around) |
| `↑` / `↓` | Move in a list |
| `Enter` | Go to the next tab, or pick the row |
| `Esc` | Cancel. On the Template tab, Esc first clears the filter |

The tabs show `■` when done and `□` when not. The last tab, `Create`, has no box.

1. **Name.** A random name is filled in, the same kind as the console suggests: an adjective,
   a noun and 4 hex characters (for example `noble-willow-281e`). The name is trimmed and must
   not be empty (`Enter a name for the workspace.`).
2. **Template.** Type to filter by name or description. Each row shows the description and the
   size the template sets (for example `4 vCPU · 8Gi`). CPU is shown in vCPU, so `4000m` reads
   `4 vCPU` and `250m` reads `0.25 vCPU`. The last row, `+ Create new template…`,
   opens `<console>/workspace-templates/new?org=<your org>` and ends the wizard: create the
   template in the console, then run `/remote-workspaces` again. An organization without templates
   gets one row, **Default**: the workspace is created without a template, and the server picks
   its own size. If the templates do not load, the wizard says `Could not load templates: <reason>`
   and still offers Default.
3. **Connections.** Optional. Connect your accounts (GitHub, GitLab and any other OAuth app your
   organization added) before the workspace is created. See [Connect accounts](#connect-accounts)
   below.
4. **Credentials.** Optional. A list of your credentials, all checked, sorted by the title each
   row shows. The prompt `Choose which credentials to add to this workspace.` has the dim note
   `This list is fixed when the workspace is created.` under it. Each row shows the credential's
   own name, with `<ENV> · <host>` dim below it (the environment variable the workspace gets, and
   the host). A credential without a name shows the environment variable as the title and only
   the host below it. Five rows show at a time, with a `1-5 of N` line under a longer list. `N`
   counts only the credentials, not the `Add more…` row.
   `Space` unchecks or checks a row. `Enter` goes on. **The list is fixed when the workspace is
   created**, so you cannot add or remove a credential later. When every row is checked, the workspace
   gets every credential you have at that moment, also one you added after the list loaded. When you
   uncheck a row, it gets only the checked ones. `Add more…` opens the console's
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
   line says `none` or, for example, `all (3)` or `2 of 3`. It says `all` without a number when the
   list did not load. The connections are on one line (for
   example `Connections: GitHub connected, GitLab not connected, +2 more connected`).
   GitHub and GitLab show when the organization has apps for them. Other apps count only when
   connected. Without any app the line is `Connections: none`. `Enter` creates the workspace. If the
   name or the template is missing, the tab says so and `Enter` takes you to that tab.

Every link is shown as text first, so you can open it yourself when no browser starts (for
example over SSH).

After `Enter`, the "Remote workspace" progress overlay shows the header `Creating <name>`
and the steps "Creating workspace", then "Starting workspace". The line below the steps says
`Esc stops waiting. The workspace is still created.` `Esc` during the create call waits for that
call to finish and does not undo it. When the workspace is ready, kimchi asks what to do next:
`Start a new session here`, `Open a shell` or `Done`.

| State | What you see |
|---|---|
| You press `Esc` in the wizard | `No workspace was created. Run /remote-workspaces when you're ready.` |
| You press `Esc` in the wizard after a create failed | `The workspace may have been created. Check /remote-workspaces before you create another one.` A failed call may still have made it |
| Quota reached (HTTP 429) | `You've reached your workspace limit: <reason>.` on the Create tab. Your answers stay |
| Not allowed, or the org requires a template (HTTP 403/409) | `<server reason> Ask an admin, or pick another template.` on the Create tab. Your answers stay |
| A selected credential was deleted (HTTP 403) | `A selected credential is no longer available. Refresh the list on the Credentials step.` on the Create tab. Your answers stay |
| Any other create error | `Could not create the workspace: <reason>` on the Create tab. Your answers stay |
| The workspace does not start within 10 minutes | `The workspace did not start in time. Try again from /remote-workspaces.` |
| The workspace was created, but kimchi cannot reach it | `The workspace was created, but kimchi could not reach it: <reason>. Try again from /remote-workspaces.` |
| You press `Esc` on the progress overlay while it starts | `Workspace "<name>" was created and is still starting. Open it later from /remote-workspaces.` |

### Connect accounts

The Connections tab starts with the prompt `Connect your accounts before you create the
workspace.` and the dim note `A workspace only gets the tokens that exist when it is created.`
It lists every OAuth app that someone in your organization added in the console, one row per
app. A row shows `<app name>  <status>`, with the host dim below it:

```
Connect your accounts before you create the workspace.
A workspace only gets the tokens that exist when it is created.

  Github  ✓ connected
      github.com
  Github-kimchi  not connected
      github.com
> Continue
```

Five rows show at a time, with a `1-5 of N` line under a longer list. `N` counts only the apps,
not the `Continue` row. While a sign-in runs, three
rows show, so the sign-in text and its link still fit on a 24-line screen. GitHub apps
come first, then GitLab apps, then all other apps by name. Kimchi treats an app as GitHub when
one of its host patterns is `github.com` or `*.github.com`, and as GitLab the same way with
`gitlab.com`. For any other app the host is its first host pattern, without a leading `*.`. An
app without host patterns is not listed. Apps created automatically for an MCP server (apps
with `discovery` set) are not listed either. The last row is `Continue`, which always moves on:
connections are optional. The cursor starts there, so `Enter` goes on without opening a
browser. `↑` goes to the apps. After a sign-in the cursor moves to the next app whose host has no connected
app yet, or to `Continue` when every host has one.

On an app row the help line says `←→ steps · ↑↓ select · enter connect · esc cancel`. On a
`✓ connected` row it says `←→ steps · ↑↓ select · esc cancel`, because `Enter` does nothing
there. On the `Continue` row, and when no app is listed, it says `enter next` as on the other
tabs. The selected `Continue` row has the accent color. On a narrow terminal a row keeps the
first characters of the app name and cuts the status first.

| Row status | Meaning | `Enter` |
|---|---|---|
| `✓ connected` | You are signed in with this app | Nothing. While the cursor is on the row, a dim line under the list says `To use a different account, disconnect the app in the Kimchi console first.` |
| `reconnect` | The connection broke (the provider refused a token refresh) | Starts the sign-in |
| `not connected` | You never signed in with this app | Starts the sign-in |

Each row shows only the state of its own app. A host can have several apps (for example two
GitHub apps), and you can connect each of them, also when another app for the same host is
already connected. When two apps for one host are connected, the backend decides which token the
workspace gets for that host's environment variable (for example `GH_TOKEN`). Kimchi does not
choose. The tab counts as done when at least one app is connected.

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
workspace. Find the new one in `/remote-workspaces`.

Kimchi reads your credentials again before every request, so a long stay in the wizard does not
use an expired token.

## Starting a new session (`n`)

The progress overlay is titled "Remote workspace". Its header says what runs and where:

| Workspace status | New session or resume row | Open a saved chat | Reattach to a session |
|---|---|---|---|
| Running or idle | `Starting a session in <name>` | `Opening a chat in <name>` | `Connecting to <name>` |
| Hibernated | `Resuming <name> to start a session` | `Resuming <name> to open the chat` | `Resuming <name> to connect` |
| Starting | `Waiting for <name> to start` | `Waiting for <name> to start` | `Waiting for <name> to start` |

The line below the steps says `Keys are paused until this finishes.` These flows cannot be
cancelled from the overlay.

When the overlay closes, the screen shows `Connecting to <name>…` while ssh connects. tmux
clears it when it draws. Without tmux, the line stays above the no-tmux notice. In the workspace, the pane shows `Starting kimchi…` until kimchi draws
its first screen over it.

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

A new session starts in the permission mode that your local session has at that moment, also
when the mode came from a launch flag. This includes YOLO. The org policy still applies in the
workspace. The resume row and saved chats do not get the local mode: a saved chat keeps its own
mode.

A new session also starts on the model that your local session uses at that moment. The
workspace checks the model when kimchi starts there. If the workspace does not serve the model,
or the model needs a sign-in that the workspace does not have (local sign-ins are not copied),
the session starts on the workspace default and says why:

| Case | Notice in the session |
| --- | --- |
| The model is not served there | `Your local model <provider>/<id> is not available in this workspace. This session uses <model>.` |
| The model's provider has no sign-in there | `Your local model <provider>/<id> needs a sign-in for <provider>, and this workspace does not have one. This session uses <model>. To use it here, sign in with /login.` |

The model is not saved as the workspace default. `/new` in the session starts on the workspace
default. The resume row and saved chats keep their own model.

### Local packages in the harness config

Kimchi copies `settings.json` from your harness config to the workspace. Before the copy, it
takes out the `packages` entries that point to a local path: an absolute path, a relative path,
a bare path or a `file:` URL. These paths are on your computer, so the workspace cannot load
them. Kimchi also takes out `npm:@kimchi-dev/kimchictl` (any version) without a notice, because
nothing in the workspace uses it. Other `packages` entries, such as `npm:` and `git:` sources,
are copied. All other settings are copied as they are, also when they hold local paths.

Your local `settings.json` does not change. Kimchi writes the filtered copy to a temporary
folder and cleans it up on a best-effort basis after the copy.

When at least one local package was left out, kimchi shows one warning before the session
starts. It lists every source that was left out, as it is written in `settings.json`:

```
Local packages not copied to this workspace:
  ./packages/team-tools
  file:///Users/me/my-package

Kimchi will not load these packages from the copied settings. Your local settings.json is unchanged.
Use npm:/git: sources, or install and configure the packages in the workspace.
```

The warning stays in the local chat, so you can read it after you leave the session. The remote
screen shows the same event:

- With tmux, the bottom line shows a short form for 4 seconds, or until you press a key:
  `2 local packages not copied: team-tools, my-package. Leave to see details.` Each package is
  named by the last part of its path.
- Without tmux, the full warning is printed on one line before kimchi starts.

These messages are added to the clone and no-tmux messages, joined with ` · `. They do not
replace them.

- No local package left out: no package message.
- The config copy failed: no package message. Kimchi shows its usual
  `Could not sync harness config to sandbox: <reason>` warning.
- Opening a saved chat copies the config too, so it shows the same messages as a new session.
- Reattaching to a running session copies nothing, so it shows no package message.

Kimchi does not check whether the same path exists in the workspace. It always leaves local
packages out.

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
  `/remote-workspaces`. Its details (`i`) can still say `Client connected: yes` for a few minutes
  after that, because the workspace only later notices that the connection is gone.

When ssh returns, local kimchi asks tmux whether the session still runs and shows one notice:

| Outcome | Notice |
|---|---|
| Still running | `Left <session> in <workspace>. It keeps running. Open /remote-workspaces to return.` |
| Ended | `Session <session> in <workspace> ended. To continue a saved chat, open /remote-workspaces.` |
| Unknown (ssh failed) | `Left <session> in <workspace>.` |

Kimchi cannot show notices while ssh owns the terminal. So information from before the
handover that is not a warning (`Using the existing folder ~/<repo>.`) is added to this notice.

What you need to know inside the session is also shown on the remote screen. With tmux, a
failed clone replaces the bottom line for 4 seconds, or until you press a key, with
`Could not clone <owner/repo>. Started in home. Leave to see why.` Without tmux, the full text
of the failed clone and the missing tmux is printed before kimchi starts. Local packages that
were not copied are shown the same way, see
[Local packages in the harness config](#local-packages-in-the-harness-config).

A hibernated workspace stops every process, so its tmux sessions end too. The chats stay
saved. To continue one, open the workspace with `→` and press `Enter` on
`Resume and load sessions`: its saved chats then show in the list. A workspace hibernates after a period
without activity that the platform measures. An agent that works in tmux while nobody is
connected may not count as activity.

### Without tmux

When the workspace has no tmux 3.2 or newer, kimchi runs over plain ssh
(`cd <folder> && exec bash -lc '…; exec kimchi'`, with the same start line) and warns first:
`This workspace has no tmux 3.2+, so the session stops when you disconnect. Saved chats stay in the workspace.`
The same text is printed in the workspace before kimchi starts. The warning stays on screen
after you come back. The session ends when you leave, so the
notice after it is always the "ended" one. `Ctrl+\` goes to the remote kimchi in this mode;
leave with `/quit`. The session level lists the saved chats, and
`Enter` opens one the same way. A new session also exports `KIMCHI_PERMISSIONS` and
`KIMCHI_START_MODEL` before the start.

### The remote contract

Kimchi Studio and other clients can share these sessions. A client that follows this contract
gets sessions that `/remote-workspaces` lists and attaches, and the other way around:

- tmux runs on the private socket `kimchi` (`tmux -L kimchi`) with the config file
  `~/.config/kimchi/tmux.conf`. The user's `~/.tmux.conf` is not read. A client may write its
  own copy of the config with the same content. The config includes the bottom line.
- Session names match `^[a-z0-9-]{1,64}$`. The session option `@kimchi_workspace` holds the
  workspace display name.
- The pane runs `bash -lc 'printf "Starting kimchi…\r"; exec kimchi'`, the same with
  `exec kimchi --resume`, or
  `bash -lc 'printf "Starting kimchi…\r"; exec kimchi --session "$1"' kimchi <chat file>`, in
  the session's folder. The start line ends with a carriage return and no newline, so kimchi's
  first screen draws over it. A client may leave it out.
- A client can link a session to its chat: the pane's process holds the socket
  `~/.config/kimchi/live-sessions/<ref>.sock`, where `<ref>` is the last 6 characters of the
  chat ID. Without the socket the chat is unknown.
- The environment has `KIMCHI_TMUX=1`, `KIMCHI_WORKSPACE_NAME=<name>` and
  `COLORTERM=truecolor`. A new session can also have `KIMCHI_PERMISSIONS=<mode>`. A client may
  leave it out, and kimchi then picks its own mode. It can also have
  `KIMCHI_START_MODEL=<provider>/<id>`. kimchi reads it once, for its first session, and removes
  it from its environment. Without it, kimchi starts on its default model.
- Listing uses `list-sessions -F` with the fields session name, created, last activity,
  attached clients and pane folder, separated by tab characters.
- Chats are in the remote kimchi's normal session store. No client writes there.

### Known limits

- kimchi only sees chats that run in the workspace's tmux sessions. A chat that is open outside
  tmux, for example in Kimchi Studio or in a manual ssh shell, looks like a saved chat. Opening
  it again runs two kimchis on one chat, and the chat can split into two branches.
- Forked chats are not in the list. Use `/resume` in the workspace for them.
- Chats in a custom session folder (`--session-dir`) cannot be opened from the list.
- Listing starts kimchi in the workspace for a moment, so it can write its usual config and
  cache files there.
- A new session gets its permission mode in the `KIMCHI_PERMISSIONS` variable, which stays set
  while that kimchi runs. After you change the mode there, `/new` goes back to the mode from the
  start. For example, a session that started in YOLO returns to YOLO, also if you changed it to
  `default` before. The status line always shows the current mode.
- For the same reason, `/resume` inside that session uses the mode from the start and not the
  mode saved in the other chat. A chat that was already open in the same kimchi process keeps its
  mode.
- The local thinking level is not passed. The session uses the workspace's own setting.
- tmux keeps `KIMCHI_START_MODEL` and `KIMCHI_PERMISSIONS` in the session's environment. A
  kimchi that you start by hand in a new tmux window of that session also gets them.
- A workspace with an older kimchi ignores `KIMCHI_START_MODEL` and starts on its default model.

## Seeing that you are remote

Kimchi running inside a workspace shows a badge as the first part of its status line, in the
theme's accent color. In a session that `/remote-workspaces` started, the badge names the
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

On macOS and Linux the startup header promotes `/remote-workspaces`. Inside a workspace it says
that you are in one. On Windows the header keeps the Ferment tips.

The yolo status line is short, so it fits small terminals:

| Where | Plain yolo | `--dangerously-skip-permissions` |
|---|---|---|
| macOS, Linux | `Warning: In YOLO Kimchi never asks for permissions. Use in /remote-workspaces` | `Warning: Kimchi never asks for permissions and ignores your deny rules. Use in /remote-workspaces` |
| Inside a workspace | `Warning: In YOLO Kimchi never asks for permissions.` | the same |
| Windows | `Warning: In YOLO Kimchi never asks for permissions.` | `Warning: Kimchi never asks for permissions and ignores your deny rules.` |

ACP clients keep the old yolo texts and the old permission mode description, because they
cannot run this command.

## Related

- [teleport.md](teleport.md): `/terminal`, `/sync` and `/ssh-config`.
