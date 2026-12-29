# User image previews

User-attached images can render in draft and sent `[Image #N]` messages. This is a TUI-only presentation feature: it works only in **fullscreen** and does not add ACP output. Regular mode keeps plain markers.

The existing **Show images** terminal setting disables all image previews. One image uses the configured width; multiple images use compact cells. Clicking a visible **sent preview image** expands only that image, capped by the space its compact neighbours leave in the row. Clicking another image transfers the expansion, so at most one image per message is expanded; clicking the expanded image restores all compact cells. Re-rendering these sizes reuses the existing terminal uploads. Sent `[Image #N]` markers are plain text, and the draft preview above the editor is display-only.

Draft previews scale to a terminal-height budget so their complete frames leave room for the editor and footer. The budget is about one third of the terminal's rows, including borders; previews are omitted when the minimum frame cannot fit. Sent previews keep their allocated size because the transcript can scroll.

A gallery draws at most three images at once. Additional images are summarized as `+N images`; images hidden behind that label cannot be brought forward. A missing cache file is omitted without an empty preview box.

Previews require a terminal image protocol supported by pi-tui (Kitty graphics or iTerm2 inline images) and an active alternate screen. They are not written into the ordinary terminal transcript when the alternate screen exits (for example, on Ctrl+Z or while using an external editor), and return after resuming. Fullscreen on iTerm2 requires **3.7.7 or newer**: that release fixed the source band used by vertically cropped Kitty placements. Older or unidentified versions keep plain markers.

Kimchi carries a pi-tui patch for two reasons: it enables the crop-safe iTerm2 fullscreen lifecycle, and it handles multiple Kitty images on one line independently for clipping, visibility, upload caching, and renderer accounting. See [patches/CHANGELOG.md](../patches/CHANGELOG.md) for the exact behavior, test coverage, and removal criteria.
