# User image previews

User-attached images can render in draft and sent `[Image #N]` messages. This is a TUI-only presentation feature: it works only in **fullscreen** and does not add ACP output. Regular mode keeps plain markers.

The existing **Show images** terminal setting disables all image previews. One image uses the configured width; multiple images use compact cells. Clicking a visible **sent preview image** expands only that image, capped by the space its compact neighbours leave in the row. Clicking another image transfers the expansion, so at most one image per message is expanded; clicking the expanded image restores all compact cells. Re-rendering these sizes reuses the existing terminal uploads. Sent `[Image #N]` markers are plain text.

Exactly one **draft image** previews while the prompt cursor is directly after its `[Image #N]` marker. A paste leaves the cursor there, so its preview appears; typing, moving away, deleting the marker, or sending hides it. In `[Image #1][Image #2]`, the space between markers selects #1 and the end selects #2.

The draft preview floats bottom-right in a frame directly above the editor instead of using widget rows, so chat content does not move. It follows editor growth, terminal resizes, and the main chat pane when side chat opens. Its height budget is about one third of the terminal's rows, including borders; the complete image is scaled to fit, and the preview is omitted if it does not fit or another dialog is open. The overlay is non-capturing and reuses the same rendered image when it reappears. Cancelled and streaming-deferred submissions retain it. There is no draft gallery, `+N` label, or draft clicking.

Sent galleries draw at most three images. Additional images are summarized as `+N images`; images hidden behind that label cannot be brought forward. A missing cache file is omitted without an empty preview box. Sent previews keep their allocated size because the transcript can scroll.

Non-capturing draft overlays keep chat scrollbar presses, scroll-view selection, and drag auto-scroll working. Pointers that land on the overlay are still routed by overlay hit-testing instead of activating the chat scrollbar.

Previews require Kitty graphics support and an active alternate screen. Fullscreen on iTerm2 requires **3.7.7 or newer**: that release fixed the source band used by vertically cropped Kitty placements, so supported versions render Kitty instead of native iTerm2 images; older or unidentified versions keep plain markers. Previews are not written into the ordinary terminal transcript when the alternate screen exits (for example, on Ctrl+Z or while using an external editor), and return after resuming.

Kimchi carries a pi-tui patch that enables the crop-safe iTerm2 fullscreen lifecycle, handles multiple Kitty images on one line independently for clipping, visibility, upload caching, and renderer accounting, and preserves complete Kitty transmissions when an overlay draws beside a base image without intersecting it. Native iTerm2 base-image rows pass through unchanged in that compositor. See [patches/CHANGELOG.md](../patches/CHANGELOG.md) for the exact behavior, test coverage, and removal criteria.
