# Factory runs

Open `/factories` to browse runs and answer a waiting run. The menu opens in the Kimchi terminal’s input area and keeps the conversation visible above it. Browsing runs uses no model turns.

## Set up the server

No factory MCP server is published yet. If you have a compatible stdio server, register it as `factory` under `mcpServers` in `~/.config/kimchi/harness/mcp.json`, using the command and arguments supplied with it. It must offer `list_runs`, `get_run`, `get_step`, `approve_run`, `decline_run` and `restart_run`.

Set `directTools` to `false` to use the gateway without adding six tool schemas to each model turn. Set `lifecycle` to `"eager"` to start the server at session launch and discover its read-only tools for Plan mode.

If **MCP apps** is off, enable it in `/resources` and restart Kimchi. If only the server configuration changed, run `/reload`. Open `/mcp` and expand `factory` to check the six tools.

## Browse the menu

The server orders one page by attention, with open approvals first. **Stage** keeps the flow’s configured name. **Status** shows the server’s enum in lowercase with hyphens, including unfamiliar values.

Select a run with **↑/↓** or **j/k**. The **Workflow** line shows a compact stage strip and the current stage name. Press **→** to switch from **Runs** to **Full flow**. **Tab** cycles between the two views. **f** and **Enter** also open the selected run’s flow.

The screenshots show sample runs in the Kimchi terminal.

![The factory run list with TASK-7 selected and the Runs tab active in the terminal menu.](../assets/factories/panel-waiting.png)

In **Full flow**, **↑/↓** or **j/k** switches runs without closing the screen. **✓** marks a completed stage, **◉** marks the current stage, and **○** marks a stage the run has yet to reach. The current row also shows whether the stage is running, waiting for approval, or stopped. **Outcomes** lists the flow’s possible endings when the server identifies them.

![Full flow for TASK-7, with three completed stages, the current approval stage highlighted and the possible outcomes below.](../assets/factories/flow-waiting.png)

![The same screen on TASK-3 in an 80-column terminal. Outline is complete, build is running, and three work stages remain.](../assets/factories/panel-running.png)

Long workflows open at the current stage. **PgUp/PgDn** scrolls through the rest. **Ctrl+R** refreshes the list and selected run. A failed list refresh keeps the previous list visible. **←** or **Esc** returns to **Runs** with the same run selected. A second **Esc** restores the prompt. Queued runs show their upcoming stages. When the server supplies only visits and the current stage, **Known stages** identifies the partial view.

A stopped run shows the cause and any explanation from its author. **h** shows the five newest history entries, **c** opens individual checks and **v** opens a visit summary. **←/→** switches visits, **PgUp/PgDn** scrolls and **Esc** returns. An item with readable content shows a **Content ID**. Ask for that item to read an excerpt.

![Full flow for TASK-5 with two completed stages and verify highlighted as failed.](../assets/factories/panel-failed.png)

When offered, **a** opens approval, **d** decline and **r** restart. Each confirmation reads the run again. For decline and restart, **e** edits an optional note and **Enter** keeps it for review. A next-stage hint applies only with an empty note. **y** sends once after the confirmation has been displayed. **n** or **Esc** cancels.

![Approval confirmation with the reviewed request, commit, checks and cancel key](../assets/factories/panel-confirmation.png)

The receipt shows the recorded decision, person, time and returned note, or the successor run ID. A replayed answer is marked already recorded. Restart starts a new run from the beginning and preserves the original. The panel displays refusals and refreshes the selected run after a reply. **Esc** can close the list while a confirmed request is in flight.

## How it works

The session’s MCP gateway applies Plan mode, the server adapter’s configured approval and its output guard (the panel can use retained structured data when the model text is truncated), with project trust determining which server configuration the panel can use. Panel actions bypass Kimchi’s model tool-call pipeline, including deny rules, the permission prompt, the classifier, PreToolUse hooks and session tool-call recording.

## Use the skill

Enable **Factory runs skill** in `/resources` and restart Kimchi. The agent can select it by description, or you can invoke `/skill:factory-runs`. It covers investigating one recorded visit at a time and acting only on instructions from the person. Artifacts, plans, diffs and logs require an explicit request.
