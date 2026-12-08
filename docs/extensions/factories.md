# Factory runs

Enable **Factory runs** under **Experimental** in `/resources`, restart Kimchi and open `/factories` in the terminal. The panel calls the REST API directly. It uses the platform endpoint for your configured region or `KIMCHI_REMOTE_ENDPOINT` when set.

Sign in with `kimchi login`. With SSO, the panel uses your selected organization and refreshes the session credential as needed. With an API key, it verifies the key to find its organization. An API key allows inspection. Actions require an SSO account with write permission.

## Browse runs

Each refresh includes the 100 most recently updated runs and the latest 100 waiting approvals, however old. Waiting approvals come first, then running and queued runs, then finished runs, newest first within each group. Press **m** for older runs.

![Waiting approvals, active runs and recent finished runs.](../assets/factories/panel-waiting.png)

Use **↑/↓** to select a run and **Tab** to switch between **Runs** and **Full flow**. **Ctrl+R** refreshes both the list and the selection. For older workflows, the panel shows the stages recorded on the run.

Press **h** for the five newest history entries, **c** for approval checks or **v** for visit results. **←/→** switches visits, **PgUp/PgDn** scrolls and **Esc** returns.

![Full flow with the current approval stage and possible outcomes.](../assets/factories/flow-waiting.png)

The current stage also shows when work is running or where it stopped. [Running example](../assets/factories/panel-running.png) · [Stopped example](../assets/factories/panel-failed.png)

## Act on a run

| Key | Action |
| --- | --- |
| **a** | Approve the pending request so the run can continue. |
| **d** | Decline the request. The workflow can stop or send the run to another stage. |
| **r** | Restart an eligible stopped run from the beginning. Its original history stays available. |
| **n** or **Esc** | Cancel the confirmation before anything is sent. |

The panel reads the selected run again before confirmation. For a decline or restart, press **e** to enter an optional note. Review the details, then press **y** to send. The panel shows the recorded decision or the successor run and refreshes the selection. If the reply is interrupted, refresh to check what happened before acting again.

![Approval confirmation with the request, commit and checks.](../assets/factories/panel-confirmation.png)
