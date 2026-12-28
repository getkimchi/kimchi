# User image previews

User-attached images can render in draft and sent `[Image #N]` messages. This is a TUI-only presentation feature: it works only in **fullscreen** and does not add ACP output. Regular mode keeps plain markers.

## Setting

Open `/settings` and choose **User image previews**, or set `userImagePreviews` in the harness `settings.json`:

- **`always`** (default) — show previews immediately. One image uses the configured width; multiple images use compact cells. Clicking a marker switches between the normal and expanded sizes.
- **`on-click`** — keep previews hidden until clicked. Each click cycles small → expanded → collapsed.

The separate **Show images** terminal setting disables all image previews regardless of this choice.

A gallery draws at most three images at once. Additional visible images are summarized as `+N images`; clicking an older marker brings that selection into the three-image row. Collapsed images and images hidden behind `+N` are not read from disk, and a missing cache file is omitted without an empty preview box.

## Mouse actions

- **Click an image marker** to change its preview size as described above. Sent-image preview cells are clickable too. If the draft has no pending image or previews cannot display, a plain marker click falls through to normal editor behavior, including caret placement.
- **Command-click**, or **Ctrl-click** where Command is unavailable (for example on Linux), opens the image in the default viewer instead of resizing its preview. For **draft markers**, this works even when previews are disabled or the terminal cannot display them. **Sent markers** have click areas only while their environment supports preview rendering. An unavailable image or a viewer-launch failure produces a warning notification.

## Terminal support and the pi-tui patch

Rendering requires a terminal image protocol supported by pi-tui (Kitty graphics or iTerm2 inline images). Fullscreen on iTerm2 requires **3.7.7 or newer**: that release fixed the source band used by vertically cropped Kitty placements. Older or unidentified versions keep plain markers.

Kimchi carries a pi-tui patch for two reasons: it enables the crop-safe iTerm2 fullscreen lifecycle, and it handles multiple Kitty images on one line independently for clipping, visibility, upload caching, and renderer accounting. See [patches/CHANGELOG.md](../patches/CHANGELOG.md) for the exact behavior, test coverage, and removal criteria.
