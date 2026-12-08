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

The question is asked **in the terminal before Kimchi starts a session**, not inside an already-running TUI. Typing `kimchi` shows the Kimchi wordmark, then the same questionnaire component used for Remote setup: **Start a Kimchi session**, the one **Local or remote?** question, **Local** and **Remote Workspace** options (focused option in accent/orange). Subtext says “Your choice is remembered. Change it in /settings or with ctrl+e before the first message.” It has no unnecessary Workspace/Branch/Worktree tabs.

- **Local** saves Local and then starts an ordinary Kimchi session.
- **Remote Workspace** saves Remote and continues in the terminal with workspace reuse (and branch/worktree when needed), then starts the Remote session. The initial option text is the same for everyone; only **after** choosing Remote does a user with no workspace get the console-create → wait → start-session flow.
- **Escape** cancels without saving and exits, so the question comes back next time.

The state means only "not chosen yet": it says nothing about whether the user is new. Once there is a remembered choice, startup skips the location question entirely. If Remote was chosen but no usable workspace is remembered, startup goes straight to choosing one — still before the session. Resume, fork, reload, `--local`, and `--remote` bypass the location question as before. To start locally once, use `./dist/bin/kimchi --local`.

### Remembered defaults

The first successful Remote start saves your location and target workspace in `remote-workspace-preferences.json` inside the harness configuration directory.

- On the next bare `kimchi`, a valid saved Remote target starts directly—no location prompt.
- A saved Local start also skips the location prompt without exposing your previous Remote selection.
- `--local` overrides the saved target for that launch only; it does not overwrite the preferences file.
- `kimchi --remote` starts a **new** Remote session through the same lightweight controls used by `/remote-start` and `ctrl+e`. The **Branch** choice defaults to the current branch; **Create a worktree** is an optional, unchecked checkbox. You can submit without answering either, or change them explicitly. Escape cancels.
- `/resume` inside Kimchi browses all sessions (Local + Remote tabs; **Enter resume** on a Remote row). `kimchi --flow=browse` still opens the older Remote-only browser for demos.
- `/remote-start` inside Kimchi starts a **new** Remote session for this folder (same questionnaire as `kimchi --remote`). `/remote` is kept as an alias.
- If a remembered workspace disappears, the normal reuse/creation selector comes back instead of silently sending you local.

### Start a new Remote session: `/remote-start` or `kimchi --remote`

```sh
cd workspace-improvements && ./dist/bin/kimchi --remote --plan=true
```

Uses your workspace, then (from a local session) **current folder vs from scratch**, then **branch / worktree** when you stay with the folder (or the empty/home path). Escape cancels.

### Remote YOLO warning

Press Shift+Tab to cycle the permission modes. The YOLO warning in the status line depends on where the session runs:

- **Remote session:** "All permission checks disabled, good thing you're in an isolated remote workspace".
- **Local session:** "WARNING: all permission checks disabled. Press ctrl+e to move this session to a remote workspace."

The local line is deliberately **passive**: it only names `ctrl+e` as the way out. Shift+Tab passes through YOLO on its way around the modes, so a dialog or prompt here would fire on people who are just cycling past it. It is one short line with nothing to dismiss.

A standalone binary is not necessary for source development:

```sh
cd workspace-improvements && pnpm run prototype:remote-workspace
```

That alias is equivalent to `pnpm run dev -- --remote` and opens the new-session questionnaire. The pre-session host uses the actual `Question`/`createQuestionForm` component; `remote-start-terminal-questionnaire.ts` is only its small terminal adapter. For ongoing sessions use `/resume`; to start another Remote session use `/remote-start` or `pnpm run dev -- --flow=browse` for the older Remote-only browser demo.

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
- **User has...:** one workspace / no workspace yet.
- **Remote starts in:** **Project folder** (the git rule above) / **Home folder** (always the workspace home, nothing asked). The Current folder option below only matters for the project folder.
- **Current folder:** **Git folder** / **Not a git folder**. This pretends what kind of folder Kimchi was started in, so you can show both cases without changing directory. **Git folder** (the default) behaves as a repo with an `origin`: Remote asks which branch to start from, using the folder's real branches, or sample ones (`main`, `feature/checkout`) when the real folder has none. **Not a git folder** starts in an empty workspace folder; nothing is copied. It only applies inside this browser host; plain `kimchi` always uses the real folder.
- **Clear saved defaults.**

The sidebar does not choose a workspace. That happens in Kimchi, as it would for a real user, and the sidebar just reflects it.

It is live in both directions. Change a default and the next `kimchi` honours it; choose Local/Remote or pin a workspace inside Kimchi and the sidebar updates within a second.

Safety: the shell uses a **sandbox preferences file** (`KIMCHI_REMOTE_PROTOTYPE_PREFS`), so your real `~/.config/kimchi` is untouched. Because it is a full shell, `ttyd` listens only on a private Unix socket and is reached through the page's own origin; foreign `Origin`/`Host` requests are rejected. Only `127.0.0.1:7680` is open. Stop it with Ctrl+C.

### Workspaces: one or several

Most developers have **one workspace**; the prototype also models **several**. The sidebar's **User has...** switch picks the persona:

- **One workspace** (the default): a new Remote start uses it without a workspace chooser. Startup says "Using your workspace: storefront-redesign." and goes straight to the start questionnaire; `ctrl+e` and `/remote-start` do the same.
- **Several workspaces:** `kimchi workspaces` lists every workspace and the sessions in each, and lets you open a session or start a new Remote session. Startup Remote can also ask which workspace when there is more than one.
- **`kimchi workspaces`** (also `kimchi workspaces list`): the CLI home for browsing places and sessions. Interactive TTY opens the browser; non-TTY prints a list. Starting/opening hands off into a Kimchi Remote session.
- **No workspace yet:** after choosing Remote, Kimchi asks how to create the first workspace:
  - **Set up with Kimchi** (to-be, the default): Kimchi **starts a session first**, then asks which **repository** to use (no template question — that is created behind the scenes). A short **thinking stream** follows (looking at the repo, manifests, dependencies, deciding the environment). It then asks you to **Log in to GitHub** in the browser (`github.com/login/oauth/select_account?client_id=Iv23ctyZcC4tO2BPCByD`). After a short wait it says the **workspace is ready** and offers **Start a Remote session** (current folder vs from scratch, then branch / worktree as usual).
  - **Open the console** (as-is): opens the workspaces page, **waits in the terminal** (prototype: about 5 seconds) until a workspace appears, prints that it is ready (`storefront-redesign`), flips the sidebar to **One workspace**, saves Remote, and asks **Start a Remote session now?** Yes continues into branch / worktree; No exits with those defaults saved. Declining still exits with nothing started.

### What the Remote session starts from

Nothing is ever copied from your computer. The prototype option **Remote starts in** and the current folder decide the start:

| Setting / folder | What happens |
| --- | --- |
| **Project folder** + git folder with an `origin` | From a local session (`/remote-start`): **Current folder** (repo detected — clone and choose a branch) or **From scratch** (home `~/sandbox`). Current folder / initial Remote then asks **which branch**, then **how to set it up**: *Use the main checkout* (`~/shop`) or *Create a worktree* (`~/shop-<branch>`). |
| **Project folder** + not a git folder | Nothing is cloned or copied. Kimchi says so and the session starts in an **empty folder** named after the local one: `~/sandbox/kimchi/<your-folder>`. No questions. |
| **Project folder** + a git folder with no `origin` | Nothing is cloned or copied. Kimchi says so and the session starts in the workspace's **home folder** (`~/sandbox`). No questions. |
| **Home folder** | Always the workspace's home folder (`~/sandbox`), whatever the local folder is. No questions. |

There is no redundant "Remote Workspace session started…" toast. The header is the source of truth for where the session starts. Nothing is copied in any of the empty-folder or home-folder cases.

While a prototype-specific environment is configured, incidental personal-skill diagnostics and tmux-key-protocol notices are suppressed by a guarded wrapper (`remote-workspace-prototype-quiet.ts`). Skill discovery and loading are unchanged, deliberate verbose diagnostics still work, and ordinary sessions outside the prototype keep their normal warnings.

This one rule is used when starting a **new** remote session: bare `kimchi` with Remote remembered, `kimchi --remote`, `ctrl+e` inside a local session, or the scripted `--flows` walkthroughs. **Current folder + current branch + main checkout** are the default. The `ctrl+e` and `/remote-start` route does **not** ask separate branch or worktree questions: `skipBranchAndWorktree` skips those definitions, uses `plan.current` (or the first available branch), and leaves `worktree` unset. **From scratch** in `~/sandbox` remains possible through the home-folder setting. Customization of branch or explicit worktree selection still works on the non-default questionnaire path. Branch and worktree choices remain per session and are never saved as defaults. The Remote header reports `<branch> (default) · Worktree off` rather than presenting the defaults as mandatory questions.

The header reflects the start. Local sessions show a **LOCAL** line (same place and color as Remote). Remote sessions show a one-line pixel cloud (`▄▀█▀▄`) then `REMOTE · <workspace>`, then the version and folder, plus `<branch> (default) · Worktree off` when a repo was cloned. If explicitly enabled, it switches to `Worktree on`. The session folder is `~/shop` (main checkout), `~/shop-feature-checkout` (worktree), `~/sandbox/kimchi/<folder>` (empty start) or `~/sandbox` (home). The folder test is the same one the real clone path applies (git repo plus origin), so the prototype never promises more than it can do. The branch and worktree choice is per session and is **not** saved as a default.

For the demo, a branch this repo calls `master` is **shown as `main`** (the worktree folder uses the shown name too, so the header and the worktree name agree). This is display only: git is untouched, and picking "main" still resolves to the real `master`. The local header keeps showing the real checked-out branch. Change `displayBranch` in `src/extensions/remote-workspace-prototype-context.ts` to alter or remove it.

### `/resume`: Local and Remote tabs

`/resume` has two tabs on its title row, immediately left of the current-folder scope: `Sessions · [ Local ]  Remote · Current folder`, switched with the **left and right arrows**:

- **Local** is the normal session list, unchanged. While you have typed a search query the arrows stay with the search box (moving the cursor), so editing a query is unaffected; clear the query to switch tabs.
- **Remote** is a column-aligned table: **Session / Status / Branch / Changes**, one row per session, grouped by workspace. Every session keeps the same line shape, including `—` for unknown information. Up/down moves the selection, **Enter resume** connects to / resumes that session, and Escape cancels. Narrow terminals drop optional columns before shrinking them unreadably. Longer lists scroll without losing the selected row or footer.

Prototype limit: Enter on a remote session does **not** reattach to a live VM (there isn’t one yet). It closes `/resume` and starts a fresh session presented as that workspace (and branch), and remembers the workspace as your Remote default. Starting a **new** Remote session (repo detected → branch → worktree) is `/remote-start`, not `/resume`. A `/resume` opened outside the TUI (`kimchi --resume`) shows the tab but says to open `/resume` inside Kimchi, since it has no session to start from.

The tabs stay on the same title row when switching, so they do not jump or take a row from the search/list area. The Remote tab has no inert search row. Its list scrolls with the selection on short terminals, keeping the selected session and footer visible. Both tabs' row budgets are covered by the small-terminal tests.

### Switching environment with ctrl+e

Header tip hierarchy (Local): **Remote workspaces:** → `Run Kimchi in an isolated and secure virtual machine…` → rule → `Type /remote-start to start a new Remote session.` (`/remote-start` in accent). No ctrl+e tip.

Header tip hierarchy (Remote): benefit line (“keeps running when you close your computer”) → rule → `Type /resume to get back to your sessions.` (`/resume` in accent) → install hint. The tip is about recovery; starting another Remote session is `/remote-start`. No ctrl+e tip.

The questionnaire uses accent (orange on the pre-session theme) for the focused option’s `>` marker and label, so you can see which choice is selected; unfocused options stay normal text.

- **ctrl+e** still switches the *current* session between Local and Remote in place before the first message (no new session), but it is not advertised in the header tip. Local to Remote runs the same workspace and folder rule as above; Remote to Local switches back with no prompt. The header repaints immediately.
- After the first message the key goes back to the editor (end of line). A resumed conversation counts as already started.
- ctrl+e is also the editor's "end of line", which the End key still does. It is claimed through raw input only while switching is allowed, so there is no "shortcut conflict" notice at startup.

### Console handoff

When the user already has a workspace and chooses to create another, or picks **Open the console** on first setup, Kimchi **asks first**, then opens the console's **Workspaces** page (it lists workspaces and has **New workspace**) at `<console>/workspaces`, i.e. https://app.kimchi.dev/workspaces. The base follows the configured region, so EU users land on `app.eu.kimchi.dev`, and `KIMCHI_WEB_APP_URL` still overrides it. First-time users can instead **Set up with Kimchi** in the terminal (see **No workspace yet** above).

The route is `WORKSPACES_PAGE_PATH` in `src/commands/new-workspace.ts`. Creation has its own constant, `CREATE_WORKSPACE_PATH`, currently the same page, in case the console later gets a dedicated creation route. This is not the web IDE link (`/remote-sessions/<workspaceId>/ide`), which belongs to a different feature and is untouched.

### Cloud in the window title

While the session is remote, the terminal **window or tab title** reads `kimchi - ▄▀█▀▄ Remote - <branch> - <directory>`, for example `kimchi - ▄▀█▀▄ Remote - main - ~/shop` or, for a worktree, `kimchi - ▄▀█▀▄ Remote - feature/checkout - ~/shop-feature-checkout`. The directory is where the session runs **on the workspace**, never your local folder, and the branch is left out when no repository was cloned (`kimchi - ▄▀█▀▄ Remote - ~/sandbox`, or for a non-git folder `kimchi - ▄▀█▀▄ Remote - ~/sandbox/kimchi/notes`). A session name, when there is one, follows `Remote`. Local sessions keep upstream's `kimchi - <folder>`, and the title reverts when you switch back to local. This is the title bar of the terminal window (on macOS the Terminal/iTerm title). The header and the bottom status line use the same pixel cloud `▄▀█▀▄ REMOTE · workspace` indicator.

The title appears with the home folder first and fills in the branch and directory once the branch and worktree questions are answered.

**Check it natively** (the browser host can't show it, because its tab is the browser's): run the prototype in your own terminal app with

```sh
pnpm run build:binary                              # once, and after code changes
docs/prototypes/remote-workspace-host/native.sh remote   # starts in a Remote session: cloud in the title
docs/prototypes/remote-workspace-host/native.sh local    # starts local; press ctrl+e to flip and watch the title
docs/prototypes/remote-workspace-host/native.sh ask      # shows the Local/Remote question first
```

The script uses throwaway settings in a temp folder that is deleted on exit, so your real saved defaults are untouched.

Upstream rewrites the title on its own (startup, renames, session switches), so the harness wraps the method that builds it (`src/extensions/remote-window-title.ts`) and each repaint carries the pixel cloud. Session names are stripped of control characters before they reach the title.

### `/remote-start`: start a new Remote session for this folder

`/resume` is the place to **see and resume** sessions (Local + Remote tabs). `/remote-start` **starts a new** Remote session for the current folder from a local session: workspace (or first-workspace setup), then **Current folder** vs **From scratch**, then **branch** / **worktree**. Initial Remote (`kimchi --remote`) skips the folder/scratch choice. `/remote` remains as an alias.

- **One workspace:** goes straight into the questionnaire, then starts a new session.
- **No workspace yet:** same choice as startup — **Set up with Kimchi** (repo → template → Git browser auth → branch) or open the console.
- **Escape:** cancels the questionnaire without starting anything.

Prototype limits: no VM is created and nothing is transferred; the “remote session” is a new session carrying the Remote presentation. `/remote-start` is TUI-only for now (not registered in ACP).

The older Remote-only browser (`RemoteWorkspaceBrowser`) remains available for the scripted `--flow=browse` walkthrough. Prefer `/resume`’s Remote tab for browsing in the product UI.

For scripted walkthroughs without a shell, `kimchi --flows` and `kimchi --flow=<id>` still run each scenario on throwaway preferences.

## Try it in 2 minutes

1. **Try a new session:** Clone and build as above, then run `./dist/bin/kimchi --plan=true`.
   - Choose **On this computer** for a local session or **In a Remote Workspace** for the prototype flow.
   - If you choose Remote with **No workspace yet** in the sidebar: pick **Set up with Kimchi** (Kimchi starts → repo → GitHub login → workspace ready → Start a Remote session) or open the console and wait ~5s for the prototype “workspace ready” signal.
   - With **One workspace**, an initial Remote goes straight to branch / worktree; `/remote-start` from Local also asks **Current folder** vs **From scratch**.
   - When Kimchi opens, look for **`REMOTE` below the logo**, with usage tips on the right.
2. **Start a new Remote session with repo / branch / worktree:** Run `./dist/bin/kimchi --remote --plan=true`, or `/remote-start` inside Kimchi.
3. **Browse and resume sessions:** Run `/resume` inside Kimchi (Local + Remote tabs). On the Remote tab, **Enter resume** connects to the selected session. `./dist/bin/kimchi --flow=browse --plan=true` still opens the older Remote-only browser for scripted demos.
4. **Preview the remote YOLO warning:** In a selected workspace, press **Shift+Tab twice** to enter YOLO. Read the isolated-workspace warning, then press **Shift+Tab twice more** to return to Plan mode.

## Scope

- No real workspace API or credentials are required to view the illustrative browser.
- The harness still starts normally afterwards; chatting with real models requires the appropriate Kimchi sign-in/configuration for that checkout.
- These are throwaway product experiments, not production remote execution.
