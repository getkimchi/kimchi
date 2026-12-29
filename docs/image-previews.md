# User image previews

User-attached images can render in **fullscreen**. Regular mode keeps plain `[Image #N]` markers. Previews are terminal-only and produce no ACP output.

## Settings

Open `/settings` and choose **User image previews**, or set `userImagePreviews` in the harness `settings.json`. **Show images** disables every preview in either mode.

- **`always`** — show previews immediately. One image is small too, using the same small bounds as every gallery image.
- **`on-click`** — keep sent previews collapsed initially. Clicking a sent marker or visible frame cycles collapsed → small → enlarged → collapsed.

A shared geometry calculation preserves aspect ratio, never crops, and never enlarges beyond twice natural pixel size. Small previews—including drafts and every sent image by default—use at most 8 image rows, one third of terminal width with at least 24 inner columns allowed, and the available space. Enlarged sent images use available width minus the frame, capped at `terminal rows - 12` rows; small neighbours retain their allocated space. Height-only terminal resizes recompute these bounds. The terminal image-width setting no longer affects sizing.

Every preview has a rounded, image-hugging frame that uses the theme's `borderMuted` colour on light user-message backgrounds and `dim` otherwise.

## Draft previews

If drawing a preview fails, Kimchi logs the first failure and leaves the message or prompt usable without preview UI; a later render tries again.

Exactly one draft image appears while the prompt cursor is directly after its `[Image #N]` marker. Paste shows it; typing, moving away, deleting the marker, or sending hides it. Moving back shows it again. Adjacent markers follow these cursor rules, independently of the sent-preview mode.

The draft preview floats bottom-right directly above the editor, so chat content does not move. It follows editor growth, resizes, and the main chat pane when side chat opens. It is omitted when it cannot fit or a dialog is open. Its non-capturing frame follows the normal frame colour and reuses rendered image data on reappearance, including cancelled and streaming-deferred submissions. There is no draft gallery, clicking, or hover.

Non-capturing draft overlays leave scrollbar presses, selection, and drag auto-scroll available. Pointers on the overlay itself are routed by overlay hit-testing instead of the scrollbar.

## Sent previews

A sent gallery draws at most three images side by side; additional visible images are summarized as `+N images`. Clicking an older marker brings that image into the row while preserving marker order. Collapsed images are not read from disk, and a missing cache file produces no empty frame. Visible `[Image #N]` markers and preview cells use their frame as their click area.

Click markers or frames to reveal, enlarge, or collapse previews. At most one image per message is enlarged, and other images remain small. Repeated reveals or resizes reuse existing terminal uploads where possible.

Pointing at a sent frame highlights only that frame in the theme's accent colour and changes the terminal pointer to a hand. Pointing at a clickable sent marker changes only the pointer to a hand, with no other frame change. Moving between images transfers hover without resending image data; leaving restores the normal frame and default pointer. Pressing, releasing, or clicking inside an image or marker keeps hover. Hover clears on mouse wheel or keyboard scrolling, fullscreen exit, the next mouse event after a dialog opens, session changes, and exit. Existing scrollbar hover, selection, dragging, and other mouse behavior continue unchanged.

**Command-click**, or **Ctrl-click** where Command is unavailable (for example on Linux), opens a sent image in the default viewer. Missing images and launch failures produce a warning notification.

## Terminal support and the pi-tui patch

Previews require Kitty graphics support and an active alternate screen. Fullscreen on iTerm2 requires **3.7.7 or newer** because that release fixed vertically cropped Kitty placements. Older or unidentified versions keep plain markers. Previews are not written into the ordinary terminal transcript when the alternate screen stops, and return after resuming.

Kimchi's preview harness adapts the crop-safe iTerm2 fullscreen lifecycle and makes non-capturing overlays transparent to chat selection and scrollbar targeting. It installs independently of side chat and checks the pinned renderer methods before wrapping them.

The remaining pi-tui patch handles multiple Kitty images on one line independently for clipping, visibility, upload caching, and renderer accounting. It also preserves complete Kitty transmissions when an overlay or side pane draws beside a base image without intersecting it; direct layout and `HStack` callers need this compositor behavior too. Overlay hit-testing removes only the covered image, so neighbours and the full overlay row survive. Native iTerm2 base-image rows pass through unchanged. See [patches/CHANGELOG.md](../patches/CHANGELOG.md) for exact behavior, coverage, and removal criteria.
