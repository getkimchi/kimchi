# Factory runs

Open `/factories` in the Kimchi terminal to inspect runs and answer a waiting run. The panel works without a model prompt.

## Set up the server

No factory MCP server is published yet. If you have a compatible stdio server, register it as `factory` under `mcpServers` in `~/.config/kimchi/harness/mcp.json`, using the command and arguments supplied with it. It must offer `list_runs`, `get_run`, `get_step`, `approve_run`, `decline_run` and `restart_run`.

Set `directTools` to `false` to use the gateway without adding six tool schemas to each model turn. Set `lifecycle` to `"eager"` to start the server at session launch and discover its read-only tools for Plan mode.

If **MCP apps** is off, enable it in `/resources` and restart Kimchi. If only the server configuration changed, run `/reload`. Open `/mcp` and expand `factory` to check the six tools.

## Use the panel

The list puts approvals, runs needing a person and failures first. **Stage** keeps the flow’s configured name. **Status** shows the server’s enum in lowercase with hyphens, including unfamiliar values.

- Select with ↑/↓ or j/k. The panel reads details when the selection rests and caches them for browsing. **Ctrl+R** refreshes.
- **a** opens approval, **d** opens decline and **r** opens restart when offered. Each opens with a fresh read of the selected run. Check the run and its attempt or restart effect. **y** sends once. **n** or **Esc** cancels the confirmation.
- **Esc** closes the list, including while a confirmed request is in flight. Once sent, the request continues. The open panel shows the server’s reply and reads the run again for the outcome. Restart requests a new run from the beginning and preserves the original.

## How it works

The session’s MCP gateway applies Plan mode, the server adapter’s configured approval and its output guard, with project trust determining which server configuration the panel can use. Panel actions bypass Kimchi’s model tool-call pipeline, including deny rules, the permission prompt, the classifier, PreToolUse hooks and session tool-call recording.

## Use the skill

Enable **Factory runs skill** in `/resources` and restart Kimchi. The agent can select it by description, or you can invoke `/skill:factory-runs`. It covers investigating one recorded attempt at a time and acting only on instructions from the person. Artifacts, plans, diffs and logs require an explicit request.
