# Factory runs

Open `/factories` in the Kimchi terminal to inspect runs and answer a waiting run. The panel works without a model prompt.

## Set up the server

No factory MCP server is published yet. If you have a compatible stdio server, register it as `factory` under `mcpServers` in `~/.config/kimchi/harness/mcp.json`, using the command and arguments supplied with it. It must offer `list_runs`, `get_run`, `get_step`, `approve_run`, `decline_run` and `restart_run`.

Set `directTools` to `false` to use the gateway without adding six tool schemas to each model turn. Set `lifecycle` to `"eager"` to start the server at session launch and discover its read-only tools for Plan mode.

If **MCP apps** is off, enable it in `/resources` and restart Kimchi. If only the server configuration changed, run `/reload`. Open `/mcp` and expand `factory` to check the six tools.

## Use the panel

The server orders one page by attention, with open approvals first. **Stage** keeps the flow’s configured name. **Status** shows the server’s enum in lowercase with hyphens, including unfamiliar values.

Select with **↑/↓** or **j/k**. Below the list, the selected run shows its title, what needs attention and one dot per stage. The ring marks the current stage, even when it has no recorded visit. Unvisited outcomes stay hidden. When the pinned flow is unavailable, the strip shows recorded visits. **Ctrl+R** refreshes the page and its cached details. A failed refresh leaves the previous list visible.

![Run list with a pending approval selected, its request, commit and three passing checks](../assets/factories/panel-waiting.png)

A stopped run shows the cause and any explanation from its author. **h** shows the five newest history entries, **c** opens individual checks and **v** opens a visit summary. **←/→** switches visits, **PgUp/PgDn** scrolls and **Esc** returns. An item with readable content shows a **Content ID**. Ask for that item to read an excerpt.

![A failed run at 80 columns, with the originating visit and author’s explanation below the list](../assets/factories/panel-failed.png)

When offered, **a** opens approval, **d** decline and **r** restart. Each confirmation reads the run again. For decline and restart, **e** edits an optional note and **Enter** keeps it for review. A next-stage hint applies only with an empty note. **y** sends once after the confirmation has been displayed. **n** or **Esc** cancels.

![Approval confirmation with the reviewed request, commit, checks and cancel key](../assets/factories/panel-confirmation.png)

The receipt shows the recorded decision, person, time and returned note, or the successor run ID. A replayed answer is marked already recorded. Restart starts a new run from the beginning and preserves the original. The panel displays refusals and refreshes the selected run after a reply. **Esc** can close the list while a confirmed request is in flight.

## How it works

The session’s MCP gateway applies Plan mode, the server adapter’s configured approval and its output guard (the panel can use retained structured data when the model text is truncated), with project trust determining which server configuration the panel can use. Panel actions bypass Kimchi’s model tool-call pipeline, including deny rules, the permission prompt, the classifier, PreToolUse hooks and session tool-call recording.

## Use the skill

Enable **Factory runs skill** in `/resources` and restart Kimchi. The agent can select it by description, or you can invoke `/skill:factory-runs`. It covers investigating one recorded visit at a time and acting only on instructions from the person. Artifacts, plans, diffs and logs require an explicit request.
