# Local feedback dossier

The `/feedback` dossier separates the report from the action selector. Review or edit the local draft, open a prefilled GitHub issue after explicit review, keep it for later, or discard it after confirmation.

A new draft first shows a compact card: press **1** to review, **2 twice** to open the draft as a new GitHub issue, or **0** or **Escape** to keep it locally. Up to three cards appear per session; later drafts go to the `/feedback` queue.

- **Up / Down** selects an action.
- **Enter** confirms the selection.
- **Page Up / Page Down** scroll the full report.
- **Escape** keeps the draft locally.
- **Mouse click** selects an action; scrolling over the report moves its viewport.

![Local feedback dossier](https://raw.githubusercontent.com/getkimchi/kimchi/fd909046644f822869eccaeebb7661ba6674ab67/docs/images/feedback-review-card.png)

![Keyboard and pointer navigation in a local feedback dossier](https://raw.githubusercontent.com/getkimchi/kimchi/fd909046644f822869eccaeebb7661ba6674ab67/docs/images/feedback-review-dossier.gif)

Captures show an actual Kimchi terminal session with a synthetic, local-only report. No sample report or session transcript was submitted. The cropped PNG omits application-pane chrome; it does not alter report fields or controls.

## Compact card before the dossier

![Terminal with compact feedback card](./feedback-compact-card.png)

![Focused feedback card](./feedback-compact-card-focused.png)

Source application commit: `e9b5560c6852c87e294d0e2f6f2e4673ed329448` (local development binary SHA-256 `324fdb2f57a216ec76bf973e1ab4ea521d97a117aabcc3a7b8e0155ccda79d38`). These two images use actual recorded output from the repository's feedback-drafts PTY test and deterministic fake local OpenAI response. Recorded terminal cells are decoded and rendered, not hand-drawn or presented as an OS-window capture. The focused PNG is a direct crop of the same 120-column, 40-row frame. No live model call, sample report, transcript, or GitHub handoff was used for these images.
