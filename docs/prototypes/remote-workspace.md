# Remote Workspace prototype

Experimental, **in-memory** Kimchi flows for workspace creation and ongoing sessions. No API calls, actual provisioning, file copies, or SSH connections are made. Workspace/session data and the `☁ REMOTE` logo label are bundled examples, so another developer can exercise the exact same flows on their machine.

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

Starts with the location picker. Choosing Local continues with ordinary Kimchi. Choosing Remote opens workspace reuse/create options, then shows the `☁ REMOTE` logo label and usage tips under the Kimchi wordmark.

```sh
cd workspace-improvements && ./dist/bin/kimchi --plan=true
```

This also covers **Use an existing Remote Workspace** and **Create new Remote Workspace**. Creation opens the console; configuration does not happen in Kimchi’s TUI.

### Remembered defaults

The first successful Remote start saves your location and target workspace in `remote-workspace-preferences.json` inside the harness configuration directory.

- On the next bare `kimchi`, a valid saved Remote target starts directly—no location prompt.
- A saved Local start also skips the location prompt without exposing your previous Remote selection.
- `--local` overrides the saved target for that launch only; it does not overwrite the preferences file.
- `kimchi --remote` always opens the independent session browser. Press **`p`** there to make the chosen session’s workspace the default for future starts.
- If a remembered workspace disappears, the normal reuse/creation selector comes back instead of silently sending you local.

### Ongoing sessions: browse by workspace

Skips the location picker and goes directly to the **All** tab. Use ←/→ to filter by workspace, ↑/↓ to choose a session, Enter to resume, and `r` to refresh the illustrative worktree diffs.

```sh
cd workspace-improvements && ./dist/bin/kimchi --remote --plan=true
```

### Remote YOLO warning

In a selected Remote Workspace, press Shift+Tab to cycle Plan → Auto → YOLO. The warning is specific to the remote runtime.

A standalone binary is not necessary for source development:

```sh
cd workspace-improvements && pnpm run prototype:remote-workspace
```

That alias is equivalent to `pnpm run dev -- --remote`. For normal Local/Remote startup without the direct browser shortcut, use `pnpm run dev` instead.

## Try it in 2 minutes

1. **Try a new session:** Clone and build as above, then run `./dist/bin/kimchi --plan=true`.
   - Choose **On this computer** for a local session or **In a Remote Workspace** for the prototype flow.
   - If you choose Remote, either select an existing workspace or choose **+ Create new Remote Workspace**.
   - Choosing **+ Create new Remote Workspace** opens the console’s `/remote-sessions` UI. Finish the workspace/template setup there, then run `kimchi` again and select the completed workspace instead of repeating the creation flow.
   - When Kimchi opens, look for **`☁ REMOTE` below the logo**, with usage tips on the right.
2. **Browse ongoing sessions:** Run `./dist/bin/kimchi --remote --plan=true`.
   - **←/→**: switch workspace tabs; **All** shows every session.
   - **↑/↓**: select a session; **Enter**: resume it.
   - **`r`**: refresh the illustrative uncommitted `+N −N` values (not a branch-wide diff).
3. **Preview the remote YOLO warning:** In a selected workspace, press **Shift+Tab twice** to enter YOLO. Read the isolated-workspace warning, then press **Shift+Tab twice more** to return to Plan mode.

## Scope

- No real workspace API or credentials are required to view the illustrative browser.
- The harness still starts normally afterwards; chatting with real models requires the appropriate Kimchi sign-in/configuration for that checkout.
- These are throwaway product experiments, not production remote execution.
