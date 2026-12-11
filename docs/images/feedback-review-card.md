# Feedback drafts

Enable the experimental **Feedback drafts** resource through `/resources` and restart Kimchi. Local reports are stored in Kimchi's private feedback-draft directory.

## Inline review and explicit submission

The first three new drafts in a session show an above-editor card; additional drafts use the `/feedback` footer. The card is not a modal and ordinary prompt input remains available when no overlay is open.

- **1** opens a read-only full dossier. Escape returns to the inline card.
- **2** displays the exact redacted report that will be sent.
- **2** again creates the GitHub issue with the installed `gh` authentication.
- **0** or **Escape** dismisses the card without discarding its local draft.

After `2`, use **Up / Down**, **Page Up / Page Down**, **Home**, and **End** to inspect the report. Unknown, timed-out, or invalid submission outcomes preserve the local draft and disable retrying from that card. Check GitHub and `/feedback` before trying again.

![The compact card above the ordinary prompt](./feedback-inline.png)

![The complete report before the second approval](./feedback-preview.png)

## Full local editing

`/feedback` opens the local queue and full dossier, including all five editable report fields. Review or edit a report, keep it, open a prefilled GitHub issue after explicit review, or discard it after confirmation. The card's direct issue creation does not replace this browser-compatible route.

In the full dossier, **Up / Down** selects an action and **Enter** confirms it. The report scrolls independently. Mouse click selects an action; scrolling over the report moves its viewport.

![The full local report dossier](./feedback-review-card.png)

![Keyboard and pointer navigation in the full local dossier](https://raw.githubusercontent.com/getkimchi/kimchi/fd909046644f822869eccaeebb7661ba6674ab67/docs/images/feedback-review-dossier.gif)

## Privacy and captures

Drafts retain separate details, evidence, second thoughts, bounded environment metadata, and trigger provenance. Reports and restored persisted drafts are redacted before presentation and submission. Transcripts, cwd, session paths, and request IDs are not included in the report-only body. A failed local cleanup after confirmed creation is reported separately from remote delivery.

The inline captures replay output from the repository's real PTY test through the same `xterm` screen-state parser used by that test, then render its colored terminal cells. They are not invented UI or a claimed desktop-window recording. The fixture uses a deterministic local model and synthetic report content. The report delivery test uses a local fake `gh` process; no live model call, report, or transcript was submitted for these pictures.
