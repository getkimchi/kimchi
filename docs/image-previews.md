# User image previews

User-attached images can render in draft and sent `[Image #N]` messages. This is a TUI-only presentation feature: it works only in **fullscreen** and does not add ACP output. Regular mode keeps plain markers.

The existing **Show images** terminal setting disables all image previews. One image uses the configured width; multiple images use compact cells. Clicking a visible **sent preview image** switches between its normal and expanded sizes. Sent `[Image #N]` markers are plain text, and the draft preview above the editor is display-only.

A gallery draws at most three images at once. Additional images are summarized as `+N images`; images hidden behind that label cannot be brought forward. A missing cache file is omitted without an empty preview box.

Previews require a terminal image protocol supported by pi-tui (Kitty graphics or iTerm2 inline images) and an active alternate screen. They are not written into the ordinary terminal transcript when the alternate screen exits (for example, on Ctrl+Z or while using an external editor), and return after resuming. Fullscreen on iTerm2 requires **3.7.7 or newer**: that release fixed the source band used by vertically cropped Kitty placements. Older or unidentified versions keep plain markers.

Kimchi carries a pi-tui patch for two reasons: it enables the crop-safe iTerm2 fullscreen lifecycle, and it handles multiple Kitty images on one line independently for clipping, visibility, upload caching, and renderer accounting. See [patches/CHANGELOG.md](../patches/CHANGELOG.md) for the exact behavior, test coverage, and removal criteria.
