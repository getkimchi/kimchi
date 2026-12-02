# Factory runs

Open `/factories` in the Kimchi terminal to inspect runs and answer a waiting run. The panel works without a model prompt.

## Set up the server

No factory MCP server is published yet. If you have a compatible stdio server, register it as `factory` under `mcpServers` in `~/.config/kimchi/harness/mcp.json`, using the command and arguments supplied with it. It must offer `list_runs`, `get_run`, `get_step`, `approve_run`, `decline_run` and `restart_run`.

Set `directTools` to `false` to use the gateway without adding six tool schemas to each model turn. Set `lifecycle` to `"eager"` to start the server at session launch and discover its read-only tools for Plan mode.

If **MCP apps** is off, enable it in `/resources` and restart Kimchi. If only the server configuration changed, run `/reload`. Open `/mcp` and expand `factory` to check the six tools.

## Use the panel

On its first page the list puts approvals, runs needing a person and failures first. **Stage** keeps the flow’s configured name. **Status** shows the server’s enum in lowercase with hyphens, including unfamiliar values.

- Select with ↑/↓ or j/k. The list shows when each run changed. The selected run shows its title, what needs attention and one dot per stage. The ring marks the current stage. Unvisited outcomes stay hidden. When the pinned flow is unavailable, the strip shows recorded visits. **Ctrl+R** refreshes one page and its cached details. A failed refresh leaves the previous list visible.
- **h** shows the five newest history entries. **c** opens individual checks. **v** opens a visit summary, starting at the recorded stop. Use **←/→** to switch visits, **PgUp/PgDn** to scroll a long view and **Esc** to return. Visit summaries contain facts. Item contents require an explicit request.
- **a** opens approval, **d** decline and **r** restart when the server offers them. Each opens with a fresh read. Check the approval subject or restart effect. For decline and restart, **e** edits an optional note and **Enter** keeps it for review. A next-stage hint applies only with an empty note. **y** sends once after the confirmation has been displayed. **n** or **Esc** cancels.
- A replayed answer is marked already recorded. The receipt shows the recorded decision, person, time and returned note, or the successor run ID. Restart starts a new run from the beginning and preserves the original. The panel displays refusals and refreshes the selected run after a reply. **Esc** can close the list while a confirmed request is in flight.

## How it works

The session’s MCP gateway applies Plan mode, the server adapter’s configured approval and its output guard (the panel can use retained structured data when the model text is truncated), with project trust determining which server configuration the panel can use. Panel actions bypass Kimchi’s model tool-call pipeline, including deny rules, the permission prompt, the classifier, PreToolUse hooks and session tool-call recording.

## Use the skill

Enable **Factory runs skill** in `/resources` and restart Kimchi. The agent can select it by description, or you can invoke `/skill:factory-runs`. It covers investigating one recorded visit at a time and acting only on instructions from the person. Artifacts, plans, diffs and logs require an explicit request.
