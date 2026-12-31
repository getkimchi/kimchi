# Factory runs

Enable **Factory runs** under **Experimental** in `/resources`, restart Kimchi and open `/factories` in the terminal. The panel calls the REST API directly. It uses the platform endpoint for your configured region or `KIMCHI_REMOTE_ENDPOINT` when set.

Sign in with `kimchi login`. With SSO, the panel uses your selected organization and refreshes the session credential as needed. With an API key, it verifies the key to find its organization. An API key allows inspection. Actions require an SSO account with write permission.

## Browse runs and catalog

Each refresh includes the 100 most recently updated runs and the latest 100 runs needing an approval or coordination answer, however old. Waiting approvals and coordination requests come first, then running and queued runs, then finished runs, newest first within each group. Press **m** for older runs.

![Waiting approvals, active runs and recent finished runs.](../assets/factories/panel-waiting.png)

Use **↑/↓** to select a run and **Tab** to cycle between **Runs**, **Full flow**, and **Catalog** (**←/→** also move between tabs, **f** toggles **Runs** and **Full flow**). **Ctrl+R** refreshes the active view and counts the other scope again. For older workflows, the panel shows the stages recorded on the run.

The panel opens on **Mine**: the runs on tickets you raised, are assigned, approved, answered or restarted. The line above the run list names the scope and counts its runs. Beside it, **[s] Show everyone** switches to **Everyone**, the whole organization, with the number of runs there; **[s] Show mine** switches back. A caller that is not a person has no own runs, so the panel shows everyone's from the start and offers no switch.

On the **Runs** tab, press **/** to search the runs. The search field takes the place of that line, and the list narrows as you type. Every word of the query must appear in the task, title, flow, stage or status of a run, in any order. **↑/↓** still move the selection while you type. **Enter** closes the field and keeps the query, which the line then shows. **Esc** in the field clears the query. With a query applied, **Esc** clears it first and only a second **Esc** closes the panel. The search covers the runs that were read; while older runs remain on the server the count says "loaded", and **m** reads more.

Press **h** for the five newest history entries, **b** for recent coordination board events, **c** for approval checks, or **v** for visit results. **←/→** switches visits, **PgUp/PgDn** scrolls and **Esc** returns.

Multi-repo tickets display the coordinator and its repository child flows (`↳ <issue>` and `<flow> · <repo>`), tracker badge and link (Linear or Jira), pull request check summary, watchdog status, and retries remaining.

![Multi-repo run list showing a pending repository request, pull request checks, watchdog status, and coordination shortcuts.](../assets/factories/panel-coordination.png)

Press **b** from any coordinated run to read its recent board trail, including mentions and cross-repo handoff hints.

![Coordination board view showing routing, cross-repo request mentions, handoff hint, and escalation.](../assets/factories/panel-board.png)

The **Catalog** tab shows each factory's alias, ticket sources, `Needs` / `Run` counts, repositories, pipelines, and organization runtime settings (degrading gracefully if the server does not expose catalog endpoints).

![Catalog tab showing factory sources, active counts, repositories, flows, and organization runtime settings.](../assets/factories/panel-catalog.png)

![Full flow showing stage progress alongside recent coordination board events.](../assets/factories/flow-coordination.png)

The current stage also shows when work is running or where it stopped. [Approval flow](../assets/factories/flow-waiting.png) · [Running example](../assets/factories/panel-running.png) · [Stopped example](../assets/factories/panel-failed.png)

## Act on a run

| Key | Action |
| --- | --- |
| **a** | Approve the pending approval or offered repository request so work can continue. |
| **d** | Decline the approval or repository request. The workflow can stop or continue with your note. |
| **r** | Restart an eligible stopped run from the beginning. Its original history stays available. |
| **n** or **Esc** | Cancel the confirmation before anything is sent. |

The panel reads the selected run again before confirmation. For a decline, restart, or coordination request, press **e** to enter an optional note. When only **Decline repo** is offered for a coordination request, **a** is disabled and only **d** is shown. Review the details, then press **y** to send. The panel shows the recorded decision or the successor run and refreshes the selection. If the reply is interrupted, refresh to check what happened before acting again.

![Approval confirmation with the request, commit and checks.](../assets/factories/panel-confirmation.png)

![Repository request confirmation showing the asking flow, reason, and send-once prompt.](../assets/factories/panel-confirm-coord.png)
