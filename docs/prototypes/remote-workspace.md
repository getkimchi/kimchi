# Remote Workspace prototype

Experimental, **in-memory** Kimchi flows for workspace creation and ongoing sessions. No API calls, actual provisioning, file copies, or SSH connections are made. Workspace/session data and the `REMOTE` logo label are bundled examples, so another developer can exercise the exact same flows on their machine.

## Run this branch

Prerequisites: Node.js 22.19+ and pnpm 10.8.1 (available through Corepack).

```sh
git clone -b workspace-improvements git@gitlab.com:castai/kimchi/kimchi.git workspace-improvements
cd workspace-improvements
corepack enable
corepack prepare pnpm@10.8.1 --activate
pnpm install --frozen-lockfile
pnpm run build:binary
```

The currently already-launched tmux preview sessions are local-only. Do not use those tmux session names on another machine; use the commands below instead.

## Entry points

### New session: Local or Remote Workspace

Starts with the location picker. Choosing Local continues with ordinary Kimchi. Choosing Remote opens workspace reuse/create options, then shows the `REMOTE` logo label and usage tips under the Kimchi wordmark.

```sh
cd workspace-improvements && ./dist/bin/kimchi --plan=true
```

This also covers **Use an existing Remote Workspace** and **Create new Remote Workspace**. Creation opens the console; configuration does not happen in Kimchi’s TUI.

### When no start location has been chosen

The question is asked **inside Kimchi**, not in a prompt before it. The session starts, shows its header, and the editor area becomes the **same questionnaire component** used to create a Remote session: **Start a session**, the one **Local or remote?** question, **Local** and **Remote Workspace** options with neutral text. Subtext says “Your choice is remembered. Change it in /settings or with ctrl+e before the first message.” It has no unnecessary Workspace/Branch/Worktree tabs.

- **Local** saves Local and carries on without proceeding to the Remote switch.
- **Remote Workspace** saves Remote and switches this session in place (the same step `ctrl+e` runs): one workspace is used directly, then the folder rule below decides the start. The initial option text is the same for everyone; only **after** choosing Remote does a user with no workspace get the console-creation guidance and confirmed browser handoff.
- **Escape** leaves the session local and saves nothing, so the question comes back next time.

The state means only "not chosen yet": it says nothing about whether the user is new. Once there is a remembered choice, startup skips the question entirely. If Remote was chosen but no usable workspace is remembered, startup goes straight to choosing one, inside Kimchi too. The question is asked once per process, on the first session only; `/new`, resume, fork and reload never re-ask, and it never appears after a message has been sent. `--local` and `--remote` bypass it as before. To start locally once, use `./dist/bin/kimchi --local`.

The scripted `--flows` / `--flow=<id>` walkthroughs still ask before the TUI, because they run each scenario on its own without a session.

### Remembered defaults

The first successful Remote start saves your location and target workspace in `remote-workspace-preferences.json` inside the harness configuration directory.

- On the next bare `kimchi`, a valid saved Remote target starts directly—no location prompt.
- A saved Local start also skips the location prompt without exposing your previous Remote selection.
- `--local` overrides the saved target for that launch only; it does not overwrite the preferences file.
- `kimchi --remote` starts a **new** Remote session using the same tabbed questionnaire as the other creation paths. Choose **Workspace** (only if there are several), **Branch**, and **Worktree**, then **Submit**. Escape cancels.
- `kimchi --flow=browse` browses ongoing sessions (as does `/remote` inside Kimchi). The `--remote` flag no longer opens that browser.
- If a remembered workspace disappears, the normal reuse/creation selector comes back instead of silently sending you local.

### Ongoing sessions: `/remote` or `kimchi --flow=browse`

Skips the location picker and goes directly to the **All** tab. Use ←/→ to filter by workspace, ↑/↓ to choose a session, Enter to resume, and `r` to refresh the illustrative worktree diffs.

```sh
cd workspace-improvements && ./dist/bin/kimchi --remote --plan=true
```

### Remote YOLO warning

Press Shift+Tab to cycle the permission modes. The YOLO warning in the status line depends on where the session runs:

- **Remote session:** "All permission checks disabled, good thing you're in an isolated remote workspace".
- **Local session:** "WARNING: all permission checks disabled. /remote to run the agent in an isolated remote workspace."

The local line is deliberately **passive**: it only names `/remote` as the way out. Shift+Tab passes through YOLO on its way around the modes, so a dialog or prompt here would fire on people who are just cycling past it. It is one short line with nothing to dismiss.

A standalone binary is not necessary for source development:

```sh
cd workspace-improvements && pnpm run prototype:remote-workspace
```

That alias is equivalent to `pnpm run dev -- --remote` and opens the new-session questionnaire. The pre-session host uses the actual `Question`/`createQuestionForm` component; `remote-start-terminal-questionnaire.ts` is only its small terminal adapter. For ongoing sessions, use `/resume`, `/remote` inside Kimchi, or `pnpm run dev -- --flow=browse`.

## Flow navigator

Run `./dist/bin/kimchi --flows` to trigger every scenario from one menu, without having to reset your saved preferences by hand:

| Flow | Equivalent real launch |
| --- | --- |
| No start location chosen yet | `kimchi` with no saved start location |
| Returning Remote user | `kimchi` with a remembered default workspace |
| Returning Local user | `kimchi` with Local remembered |
| Remote chosen: reuse a workspace or create one | the workspace step, including the console handoff |
| Remembered workspace no longer exists | fallback to reuse / create |
| Browse ongoing sessions | `kimchi --flow=browse` |

Each flow runs the real startup code against throwaway preferences, so your saved defaults are never changed. After a flow you can go back to the menu, or **Launch Kimchi this way** to enter a real session with that result (for example the Remote header and YOLO messaging).

### Browser host: type `kimchi`, with live defaults on the left

```sh
brew install ttyd            # one-time
pnpm run build:binary
node docs/prototypes/remote-workspace-host/serve.mjs
```

Open <http://localhost:7680/>. The right side is a **real shell** (bash in a PTY, rendered by xterm.js through `ttyd`) with `kimchi` on its PATH, so you launch it the way a user would: `kimchi`, `kimchi --remote`, `kimchi --local`.

The left sidebar shows and edits the saved defaults:

- **Local or remote as default?:** Not chosen yet / Local / Remote.
- **User has...:** one workspace / no workspace yet / several workspaces.
- **Remote starts in:** **Project folder** (the git rule above) / **Home folder** (always the workspace home, nothing asked). The Current folder option below only matters for the project folder.
- **Current folder:** **Git folder** / **Not a git folder**. This pretends what kind of folder Kimchi was started in, so you can show both cases without changing directory. **Git folder** (the default) behaves as a repo with an `origin`: Remote asks which branch to start from, using the folder's real branches, or sample ones (`main`, `feature/checkout`) when the real folder has none. **Not a git folder** starts in an empty workspace folder; nothing is copied. It only applies inside this browser host; plain `kimchi` always uses the real folder.
- **Clear saved defaults.**

The sidebar does not choose a workspace. That happens in Kimchi, as it would for a real user, and the sidebar just reflects it.

It is live in both directions. Change a default and the next `kimchi` honours it; choose Local/Remote or pin a workspace inside Kimchi and the sidebar updates within a second.

Safety: the shell uses a **sandbox preferences file** (`KIMCHI_REMOTE_PROTOTYPE_PREFS`), so your real `~/.config/kimchi` is untouched. Because it is a full shell, `ttyd` listens only on a private Unix socket and is reached through the page's own origin; foreign `Origin`/`Host` requests are rejected. Only `127.0.0.1:7680` is open. Stop it with Ctrl+C.

### Designed for one workspace

The expected user has **exactly one workspace**, so the flow never makes them choose it. The sidebar's **User has...** switch picks the persona:

- **One workspace** (the default): a new Remote start uses it without a workspace chooser. Startup says "Using your workspace: storefront-redesign." and goes straight to the branch question; `ctrl+e` does the same. `/remote` instead opens the ongoing-session browser, and `/settings` shows only **Default environment for new sessions**.
- **No workspace yet:** the Remote option warns "You don't have a workspace yet. We'll take you to the console to create one, then you come back here." Choosing it shows:

  > You don't have a workspace yet.
  > Go to the console, create a workspace, then come back here.

  then asks whether to open the console's workspaces page in your browser. Nothing opens unless you say yes. Either way Kimchi then exits, because there is nothing to start without a workspace. To simulate coming back, switch the sidebar to **One workspace**: the next `kimchi` skips the Local/Remote question (Remote was already chosen), uses the new workspace, and asks which branch.
- **Several workspaces:** the only case where Kimchi asks which workspace to use (plus **+ Create new Remote Workspace**), and the only one where `/settings` shows **Default remote workspace**.

### What the Remote session starts from

Nothing is ever copied from your computer. The prototype option **Remote starts in** and the current folder decide the start:

| Setting / folder | What happens |
| --- | --- |
| **Project folder** + git folder with an `origin` | That repository is cloned on the workspace and the session starts in it. Kimchi asks **which branch**, then **how to set it up**: *Use the main checkout* (`~/shop`) or *Create a worktree for this branch* (`~/shop-<branch>`, a separate folder, so other work in `~/shop` is not disturbed). |
| **Project folder** + not a git folder | Nothing is cloned or copied. Kimchi says so and the session starts in an **empty folder** named after the local one: `~/sandbox/kimchi-studio/<your-folder>`. No questions. |
| **Project folder** + a git folder with no `origin` | Nothing is cloned or copied. Kimchi says so and the session starts in the workspace's **home folder** (`~`). No questions. |
| **Home folder** | Always the workspace's home folder, whatever the local folder is. No questions. |

There is no redundant "Remote Workspace session started…" toast. The header is the source of truth for where the session starts. Nothing is copied in any of the empty-folder or home-folder cases.

While a prototype-specific environment is configured, incidental personal-skill diagnostics and tmux-key-protocol notices are suppressed by a guarded wrapper (`remote-workspace-prototype-quiet.ts`). Skill discovery and loading are unchanged, deliberate verbose diagnostics still work, and ordinary sessions outside the prototype keep their normal warnings.

This one rule is used when starting a **new** remote session: startup with Remote remembered, the question asked inside Kimchi, `ctrl+e`, or the pre-session startup flow. Inside Kimchi these choices are one compact tabbed questionnaire: **Workspace** (only when starting with several), **Branch**, and **Worktree** ("Create a worktree" or "Use the main checkout"). Escape cancels it without starting anything; branch and worktree are never saved as defaults.

The header reflects the start. The REMOTE line is followed by the version and the folder the session is in: `~/shop` (main checkout), `~/shop-feature-checkout` (worktree), `~/sandbox/kimchi-studio/<folder>` (an empty-folder start from a non-git folder) or `~` (home), with the branch below when a repo was cloned. There is deliberately no cloud icon next to the label, and a test keeps it that way. The folder test is the same one the real clone path applies (git repo plus origin), so the prototype never promises more than it can do. The branch and worktree choice is per session and is **not** saved as a default.

For the demo, a branch this repo calls `master` is **shown as `main`** (the worktree folder uses the shown name too, so the header and the worktree name agree). This is display only: git is untouched, and picking "main" still resolves to the real `master`. The local header keeps showing the real checked-out branch. Change `displayBranch` in `src/extensions/remote-workspace-prototype-context.ts` to alter or remove it.

### `/resume`: Local and Remote tabs

`/resume` has two tabs on its title row, immediately left of the current-folder scope: `Resume session · [ Local ]  Remote · Current folder`, switched with the **left and right arrows**:

- **Local** is the normal session list, unchanged. While you have typed a search query the arrows stay with the search box (moving the cursor), so editing a query is unaffected; clear the query to switch tabs.
- **Remote** is a column-aligned table: **Session / Status / Branch / Changes**, one row per session, grouped by workspace. Every session keeps the same line shape, including `—` for unknown information. Up/down moves the selection, **Enter** starts a Remote session on that workspace, and Escape cancels. Narrow terminals drop optional columns before shrinking them unreadably. Longer lists scroll without losing the selected row or footer.

Prototype limit: Enter on a remote session does **not** reattach to it, because there is no real remote session to attach to. It closes `/resume` and starts a fresh session presented as that workspace (and branch), and remembers the workspace as your Remote default. A `/resume` opened outside the TUI (`kimchi --resume`) shows the tab but says to open `/resume` inside Kimchi, since it has no session to start from.

The tabs stay on the same title row when switching, so they do not jump or take a row from the search/list area. The Remote tab has no inert search row. Its list scrolls with the selection on short terminals, keeping the selected session and footer visible. Both tabs' row budgets are covered by the small-terminal tests.

### Switching environment with ctrl+e

The local header's tip reads **Remote workspaces:** "Run Kimchi in an isolated, secure virtual machine where the agent can continue working even if you close your laptop." Under the rule it always says "Type /remote to start and manage Remote sessions," with the command highlighted in orange. Before the first message, "Press ctrl+e to switch this session to Remote." is a separate CTA on the final row underneath it, matching the Remote panel's bottom-positioned switch back to Local; it disappears after the first message.

In a Remote session the top-right tip starts directly with "Agent is running in a remote workspace. It keeps going when you close your computer. Use /remote to see all ongoing sessions or create new ones." — there is no "Using this remote workspace" heading. Under the rule is always "In case any tools or dependencies are missing, just ask Kimchi to install them." "Press ctrl+e to switch back to Local." is pinned to the **last row inside the container**, after the install hint, and disappears entirely after the first message.

The questionnaire keeps its accent on the frame, not on every answer: option labels and the selection marker use the normal text color.

- **ctrl+e** switches the *current* session between Local and Remote in place (no new session): Local to Remote runs the same workspace and folder rule as above; Remote to Local switches back with no prompt. The header repaints immediately.
- It only works **before the first message is sent**. After that the key goes back to the editor (end of line), the header drops the hint, and nothing changes. A resumed conversation counts as already started.
- ctrl+e is also the editor's "end of line", which the End key still does. It is claimed through raw input only while switching is allowed, so there is no "shortcut conflict" notice at startup.

### Console handoff

Every "create a workspace" path **asks first**, then opens the console's **Workspaces** page (it lists workspaces and has **New workspace**) at `<console>/workspaces`, i.e. https://app.kimchi.dev/workspaces. The base follows the configured region, so EU users land on `app.eu.kimchi.dev`, and `KIMCHI_WEB_APP_URL` still overrides it.

The route is `WORKSPACES_PAGE_PATH` in `src/commands/new-workspace.ts`. Creation has its own constant, `CREATE_WORKSPACE_PATH`, currently the same page, in case the console later gets a dedicated creation route. This is not the web IDE link (`/remote-sessions/<workspaceId>/ide`), which belongs to a different feature and is untouched.

### Cloud in the window title

While the session is remote, the terminal **window or tab title** reads `kimchi - ☁️ Remote - <branch> - <directory>`, for example `kimchi - ☁️ Remote - main - ~/shop` or, for a worktree, `kimchi - ☁️ Remote - feature/checkout - ~/shop-feature-checkout`. The directory is where the session runs **on the workspace**, never your local folder, and the branch is left out when no repository was cloned (`kimchi - ☁️ Remote - ~`, or for a non-git folder `kimchi - ☁️ Remote - ~/sandbox/kimchi-studio/notes`). A session name, when there is one, follows `Remote`. Local sessions keep upstream's `kimchi - <folder>`, and the title reverts when you switch back to local. This is the title bar of the terminal window (on macOS the Terminal/iTerm title), not the header inside the TUI, which deliberately has no cloud.

The title appears with the home folder first and fills in the branch and directory once the branch and worktree questions are answered.

**Check it natively** (the browser host can't show it, because its tab is the browser's): run the prototype in your own terminal app with

```sh
pnpm run build:binary                              # once, and after code changes
docs/prototypes/remote-workspace-host/native.sh remote   # starts in a Remote session: cloud in the title
docs/prototypes/remote-workspace-host/native.sh local    # starts local; press ctrl+e to flip and watch the title
docs/prototypes/remote-workspace-host/native.sh ask      # shows the Local/Remote question first
```

The script uses throwaway settings in a temp folder that is deleted on exit, so your real saved defaults are untouched.

Upstream rewrites the title on its own (startup, renames, session switches), so the harness wraps the method that builds it (`src/extensions/remote-window-title.ts`) and each repaint carries the cloud. Session names are stripped of control characters before they reach the title. Whether the emoji is drawn as a picture depends on the terminal app; some show it as a plain glyph.

### `/remote`: manage ongoing sessions

The local header says "Type /remote to start and manage Remote sessions." `/remote` opens the **same `RemoteWorkspaceBrowser` component** as the `--flow=browse` scenario. It is deliberately scannable: **Remote sessions**, All/workspace tabs with no repeated per-tab counts, and a column-aligned table with one row per session: **Session / Status / Branch / Changes**. The header stays visible above workspace groups; branch text remains readable without stacked detail lines. Narrow terminals drop optional columns rather than compressing them. **↑↓** selects a session or the new-session action, with a visible focus indicator; **←→** changes workspace. **Enter open** selects the highlighted item, **p make default** pins a session's workspace, **r refresh** updates it, and **Esc close** exits. The actions sit together at the bottom rather than interrupting the list. **Start a new Remote session (n)** is an explicit action below them: press `n`, or navigate to it and press Enter, to open the usual Workspace / Branch / Worktree questionnaire. It is separate from **+ New workspace**, which does console setup. Statuses, tabs, headers and control text use the brighter semantic **muted** color rather than the dimmer decorative gray; an exact contrast ratio depends on the terminal theme.

The last tab, **+ New workspace**, explains that setup happens in the console. Enter runs the usual confirmed console handoff rather than starting a session. Opening a listed session skips the branch/worktree questionnaire; **Start a new Remote session** deliberately opens that questionnaire and starts a fresh session.

- **No workspace yet:** "You don't have a workspace yet. Go to the console, create a workspace, then come back here.", with **Open the console** or **Not now**. Nothing opens without confirmation.
- **Escape:** closes the browser without starting anything.

Prototype limits: no VM is created and nothing is transferred; the "remote session" is a new session carrying the Remote presentation. `/remote` is TUI-only for now (not registered in ACP).

For scripted walkthroughs without a shell, `kimchi --flows` and `kimchi --flow=<id>` still run each scenario on throwaway preferences.

## Try it in 2 minutes

1. **Try a new session:** Clone and build as above, then run `./dist/bin/kimchi --plan=true`.
   - Choose **On this computer** for a local session or **In a Remote Workspace** for the prototype flow.
   - If you choose Remote, either select an existing workspace or choose **+ Create new Remote Workspace**.
   - Choosing **+ Create new Remote Workspace** opens the console’s `/workspaces` page. Finish the workspace/template setup there, then run `kimchi` again and select the completed workspace instead of repeating the creation flow.
   - When Kimchi opens, look for **`REMOTE` below the logo**, with usage tips on the right.
2. **Start a new Remote session with Workspace / Branch / Worktree:** Run `./dist/bin/kimchi --remote --plan=true`.
3. **Browse ongoing sessions:** Run `./dist/bin/kimchi --flow=browse --plan=true`, or `/remote` inside Kimchi.
   - **←/→**: switch workspace tabs; **All** shows every session.
   - **↑/↓**: select a session; **Enter**: resume it.
   - **`r`**: refresh the illustrative uncommitted `+N −N` values (not a branch-wide diff).
3. **Preview the remote YOLO warning:** In a selected workspace, press **Shift+Tab twice** to enter YOLO. Read the isolated-workspace warning, then press **Shift+Tab twice more** to return to Plan mode.

## Scope

- No real workspace API or credentials are required to view the illustrative browser.
- The harness still starts normally afterwards; chatting with real models requires the appropriate Kimchi sign-in/configuration for that checkout.
- These are throwaway product experiments, not production remote execution.
