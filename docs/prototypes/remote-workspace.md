# Remote Workspace prototype

Experimental, **in-memory** Kimchi flows for workspace creation and ongoing sessions. No API calls, actual provisioning, file copies, or SSH connections are made. Workspace/session data and the small cloud-antenna logo are bundled examples, so another developer can exercise the exact same flows on their machine.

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

This also covers **Use an existing Remote Workspace** and **Create new Remote Workspace** with template → name in sequence.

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

## Scope

- No real workspace API or credentials are required to view the illustrative browser.
- The harness still starts normally afterwards; chatting with real models requires the appropriate Kimchi sign-in/configuration for that checkout.
- These are throwaway product experiments, not production remote execution.
