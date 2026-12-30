# Patch changelog

History of how the `@earendil-works/pi-*` patches in this directory changed across
upgrades. **Patch headers describe the patch as it is today; this file records how it
got there.**

Why the split: patch headers answer three questions a reader always needs — what the
patch does (`Changes:`), where the issue lives (`Tracking:`), and when it can be
deleted (`Removal:`). Rebase narrative is none of those. It expires, it duplicates
git, and left in the header it grows without bound.

**Adding an entry:** on every PI upgrade, add a section for the new version describing
per-package rebase decisions, anything deliberately dropped or retained, and traps the
next rebaser must avoid. Keep patch headers to the three durable fields.

---

## pi-tui 1.6.0 (mid-version, refactor) — retain only shared-line Kitty support

The crop-safe iTerm2 fullscreen lifecycle and non-capturing overlay input behavior moved out of the patch into `src/extensions/user-image-preview-harness.ts`. The clipboard-image extension installs that harness before interactive-mode initialization, whether or not side chat is enabled. It checks every required `TuiAltScreen` member before wrapping it, preserves upstream's saved-capability restoration, and restores the real overlay stack after each synchronous input gate. Regular mode, ACP, `hasOverlay()`, capturing overlays, and overlay release/motion dispatch retain upstream behavior.

The `compositeTuiLine` preservation hunk deliberately stays in pi-tui. Wrapping only `compositeLineAt` would cover overlay rendering but miss direct calls from layout, `HStack`, and the jump-to-latest label. Behavior coverage composites a chat image and side panel through a real `HStack`; existing jump-label cases remain in `src/extensions/user-image-preview-row.test.ts`.

The remaining image helpers now share one complete-transmission walker for per-image rows, columns, and metadata. One cropping function handles top and current-source bottom crops with optional horizontal clipping, and the unused first-image placement wrapper and per-line replacement property are gone. The compositor checks each remaining transmission instead of the union of all remaining images: covering only the middle of three images now preserves both neighbours and every overlay cell. Overlay clipping reuses the walker's geometry rather than parsing rows and columns again.

Regression coverage retains the lifecycle, input, crop, cache, direct-layout, and jump-label behavior suites, plus the middle-image case. Remove the remaining image hunks when upstream handles every logical image on a shared line and preserves complete transmissions in direct layout and overlay composition. Remove the adapters when upstream provides equivalent extension seams or native lifecycle/input behavior.

---

## pi-tui 1.6.0 (mid-version, additive) — scrollbar and selection for non-capturing overlays

Any visible overlay previously caused `TuiAltScreen` to disable scrollbar interaction and scroll-view selection. With the draft preview shown, that made chat text copy screen-contiguous with the overlay border and prevented ordinary scrolling.

`hasVisibleCapturingOverlay()` now evaluates overlay visibility, then ignores overlays declared `nonCapturing: true` for both scrollbar targeting and scroll-view choice. Focus-taking overlays keep the existing gate. The preview's own mouse region keeps priority through existing overlay hit-testing, so clicking it does not become a scrollbar click.

Regression coverage in `src/extensions/draft-image-preview.test.ts` drives a real `TuiAltScreen` with an overflowing `ScrollView` and real SGR mouse input: multi-line drag selection beside a non-capturing overlay copies only chat content; a focus-taking overlay retains screen-anchored behavior; a scrollbar press beside the preview works while hidden-auto scrollbar geometry is revealed. Remove when upstream treats non-capturing overlays as transparent to input without changing capturing-overlay behavior.

---

## pi-tui 1.6.0 (mid-version, additive) — image-aware overlays beside base images

`compositeTuiLine` originally returned immediately for every line holding an image, so a draft-preview overlay lost that row even when its rectangle did not intersect the sent image. Text slicing also discarded image payloads on both base and overlay lines.

The compositor now checks the image's horizontal extent before deciding whether the base line must pass through unchanged. For non-intersecting lines, text composition retains the normal overlay behavior. Complete Kitty transmissions—including every continuation chunk—are represented by one zero-column OSC placeholder during slicing and restored in one regex pass over the composed output. Work is skipped when neither line holds an image.

Before compositing, overlay hit-testing walks each complete Kitty transmission and drops only the transmissions whose own columns and rows intersect the overlay. Columns accumulate over disjoint text slices rather than rescanning the payload prefix for every image, keeping the walk linear in payload size. Same-line neighbours and the overlay therefore render together, including on a shared line's first row, and the original transmissions return when the overlay closes.

Native iTerm2 base rows pass through unchanged: fullscreen never uses that protocol here. Crop-safe iTerm2 releases select Kitty, and older or unidentified versions suppress previews. Native iTerm2 reserves physical cursor columns, so ordinary overlay text slicing would place the overlay incorrectly; the lambda explicitly documents that boundary instead of drawing at the wrong column.

Tests cover physical cursor columns on both protocols, full payload integrity beside overlays, one placeholder per transmission regardless of payload size, and native iTerm2 pass-through. `src/extensions/user-image-preview-row.test.ts` adds whole and chunked three-image rows where covering only the right image preserves its two neighbours and restores all three after overlay disposal. A real `Image.render` probe at 2 MB measured single-digit milliseconds after the optimization. `src/extensions/draft-image-preview.test.ts` owns the compositing and input regressions, including drag auto-scroll beside a non-capturing overlay. Remove this hunk when upstream preserves each image transmission during overlay clipping and non-intersecting compositing with equivalent row/column checks and linear preservation behavior.

---

## pi-tui 1.6.0 (mid-version, additive) — fullscreen Kitty images in iTerm2 3.7.7+

iTerm2 supports Kitty images, and its 3.7.7 release included commit
[gnachman/iTerm2@5f1786330](https://github.com/gnachman/iTerm2/commit/5f1786330)
for issue 13146, which corrected the source band used by vertically cropped
placements. While fullscreen starts, `TuiAltScreen.beforeTerminalStart` selects
Kitty for numeric versions at or above 3.7.7, including suffixes such as beta
versions. Numeric comparison keeps 3.7.11 and 3.10.0 above the threshold.

The version is trusted only when `TERM_PROGRAM` is `iterm.app`; a leaked
`ITERM_SESSION_ID` under another program does not lend it that version. Older
or missing versions keep fullscreen images disabled as upstream does. `imageProtocol`
holds the protocol actually used, and stop restores the saved legacy capability.
`detectCapabilities` and regular mode are back to upstream; explicit Kitty and
none overrides still work.

The table-driven lifecycle regression in `src/extensions/user-image-preview-row.test.ts`
covers old, threshold, multi-digit, beta, missing, leaked-session, tmux, and
explicit-override inputs, and verifies restoration after stop. Remove this hunk
when upstream's fullscreen lifecycle selects Kitty for crop-safe versions with
equivalent trust, fallback, override, and restoration behavior.

---

## pi-tui 1.6.0 (mid-version, additive) — multiple Kitty images on one line

The image helpers read only the first Kitty command on a line. With side-by-side
images, clipping therefore cropped only the first image, height and redraw checks
used only its rows, and alternate-screen upload caching reused only its upload.
The other images could cover subsequent UI rows and were retransmitted on every
scroll frame.

`terminal-image.js` now walks every complete Kitty transmission, grouping chunked
payloads with their first command. Cropping uses each image's own row count and
pixel height, drops fully hidden images while preserving interleaved text, and
uses the tallest image for metadata/extent accounting. The alternate renderer
tracks each image independently for `a=p` reuse and eviction, and replaces each
chunk group atomically. Regular rendering was deliberately left unchanged and
its earlier main-screen patch was dropped.

Bottom cropping limits an existing placement relative to its current `y`, `h`,
and `r`, so an already top-cropped image can also stop above the jump-to-latest
label without recomputing from the full source. The compositor crops only
Kitty commands inside the primary scroll view's clip; images outside that clip
remain untouched. A fully hidden image is never registered as uploaded.

Zero- and one-image output retains the old byte-level behavior, and the iTerm2
branch is untouched. Upstream 1.12.0 and `main` still had the first-command
lookups on 2026-12-28. Searches found no matching issue or PR; #12548 addressed
separate Konsole ID and regular-mode scrollback bugs.

Regression coverage: `src/extensions/user-image-preview-row.test.ts`, including
top/bottom crops, mixed heights and full dropout, independent chunked-upload
reuse and eviction, label overlap/first-row/both-ends/out-of-clip cases, and
exact single-image/iTerm2 cases. Side-chat tests cover the compositor wrapper.
Remove these hunks when upstream handles every logical image on a shared line
with equivalent clipping, visibility, cache, and renderer accounting.

---

## pi-coding-agent 1.6.0 — non-interactive package update check

The startup package-update check runs `git ls-remote origin` for every unpinned
git package. When origin is an SSH URL and the key has a passphrase that no agent
holds, ssh opened `/dev/tty` and asked for it over the TUI; ssh and the TUI then
read the same terminal, so keystrokes went missing and mouse reports reached the
editor as text. Upstream's `GIT_TERMINAL_PROMPT=0` does not stop ssh
(earendil-works/pi#8417, auto-closed unreviewed).

`runGitRemoteCommand` now uses upstream's own `getNonInteractiveGitEnv`, which its
captured installs already use (earendil-works/pi#12236): `GIT_SSH_COMMAND` becomes
`ssh -o BatchMode=yes` unless the user set one, so ssh fails and the check reports
no update. Same limits as upstream's install path: a user-set `GIT_SSH_COMMAND` is
kept and can still prompt. Otherwise, the default takes precedence over both
`GIT_SSH` and a repo's `core.sshCommand`, so those transport customizations are
bypassed for this check and authentication can fail with no update diagnostic.
Preserving `GIT_SSH` would retain its prompting risk, so this documents that
precedence without changing it. Considered: starting captured commands detached
(no controlling terminal), which avoids these trade-offs; set aside to match
upstream's pattern so the hunk can go upstream.

Regression test: `src/upstream-package-update-check-patch.test.ts`.

---

## pi-mcp-adapter 5.3.2 — tolerate duplicate tool listings and diagnose name conflicts

A server may return the same original tool name more than once in `tools/list`.
`buildToolMetadata`, `reconstructToolMetadata`, and the direct-tool surface now keep the
first copy silently when the original name and invocation route match. The route is the
server plus the resource URI, or neither for a plain tool, so two servers sharing one
canonical name stay fail-closed along with distinct original names, tool/resource pairs,
and non-distinct resource routes. Startup and reconnect warnings report skipped names
generically, bounded to 64 characters each, at most five names plus a remainder count.

Distinct resource routes that normalize to one canonical name acquire
URI-derived semantic qualifiers and a stable SHA-256 route hash instead of all being
dropped. Every collision alias includes the hash, so adding or removing semantic
siblings cannot rename an existing resource. Qualifier derivation excludes URI
credentials and query/fragment data. Existing noncolliding names stay byte-identical,
descriptions and execution continue to target the original resource URI, and these
aliases are deliberately a Kimchi-local fix with no upstream issue or PR.

Names over 128 characters now end in an underscore and the first eight hexadecimal
characters of the SHA-256 hash of the complete pre-truncation name. The head retains
the remaining character budget, including the existing behavior that omits the server
prefix when the tool portion alone reaches the limit. Short names are unchanged.
Previously truncated names change once; approval rules using the old truncated names
may need updating. Each overlong name logs one sanitized debug line per truncation
instead of a warning.

`resolveToolNameOwnership` in `types.ts` owns the shared selection rule, over a grouping
helper shared with `resolveUniqueNameOwnership`. `disambiguateResourceCollisions` runs
before that ownership check for live, cached, and direct resource surfaces. The optional
`transformConfig` hook applies credential refresh during initialization without forcing
file-backed configuration into programmatic mode or discarding panel/write-back behavior.
The `getConfigSources` mappings keep Kimchi's repointed global/project files authoritative
instead of falling back to import semantics. Runtime, d`.ts`, and source maps stay
generated from the patched source, and regression tests reach the source mirrors by
relative path rather than through a test-only package export.

Removal criterion: upstream keeps one copy of a repeated original tool with equivalent
routing in live, cached, and direct metadata paths, provides stable semantic aliases
for same-named resources with distinct URIs, uses stable collision-proof suffixes for
long names on every naming path, retains fail-closed behavior for route and cross-name
collisions, and renders bounded skipped-tool diagnostics. Then delete this feature's
source and dist hunks and `src/extensions/mcp/tool-collision-patch.test.ts`.

Rebase trap: live metadata uses the TypeScript source while
`pi-mcp-adapter/metadata-cache` resolves to `dist/metadata-cache.js`; keep ownership,
truncation hashing, and imports synchronized in both source and dist or cache-hit
sessions will lose tools despite green live-discovery tests. Keep `dist/types.d.ts` and
`dist/types.js.map` in the same patch as runtime helper changes so public TypeScript
consumers and debugger mappings do not diverge.

## 1.6.0 — rebase from 1.3.0 (pi-schema validation, block-cached Markdown, readonly render)

Rebased with `pnpm pi-upgrade bump` (mechanical: exact, then `patch --fuzz=3`) and the
conflicting hunks resolved by hand. 133 hunks: 10 conflicted, the rest applied exactly or
with context drift only. Evidence: the upgrade PR body (`pnpm pi-upgrade evidence`).

Cross-cutting upstream changes the rebaser must know:

- **`Component.render()` returns `readonly string[]`, and `Container` returns the same cached
  array while its children are unchanged.** Mutating render output in place now corrupts
  later frames. Typecheck found `src/components/input-panel.ts` (spliced `tui.render()`'s
  array). The TUI e2e suite found the ones typecheck could not see — prototype hooks typed
  through `any`: `patchUserMessageRender` prefixed the cached array in place, so a resumed
  session rendered `❯  ❯ …` past the terminal width and **crashed the TUI**
  (`mcp-stdio` "resumed plan-mode session"), and the assistant hook appended "Worked for"
  twice. Both (and the side-chat focus chrome) now copy before decorating; regression tests
  in `tool-rendering.test.ts`. Rule for the next rebase: grep `originalRender.call` /
  `render.call` and never write into the returned array.
- **pi-ai's main entry no longer re-exports TypeBox's `Type`, and its `StringEnum` returns a
  pi-schema `Schema`** (TypeBox `Static` infers `unknown`). kimchi imports `Type` from
  `typebox` and uses `src/shared/string-enum.ts` (mirror of Pi's extension-view helper).
- **`provider-attribution.js` is gone**: attribution now rides `getClientIdentity()` →
  pi-ai `getAttributionHeaders()`, still gated by `PI_TELEMETRY` (kimchi forces `0`).

### `@earendil-works/pi-ai`

- **REWORKED — JSON-encoded tool arguments.** pi 1.5 replaced TypeBox `Value.Convert` +
  `coerceWithJsonSchema` with a single pi-schema `parse()` (with `coerce: true`). Its
  coercion does not decode JSON strings: `'["a","b"]'` becomes `['["a","b"]']` (silently
  wrong) and a JSON-string object or `{}`-as-empty-array is rejected. The three old hunks
  are replaced by one `decodeJsonEncoded()` pre-pass before `parse()`. The pre-pass restores
  1.3's successful results from upstream's `coerceWithJsonSchema` walker: it walks properties,
  ordinary/tuple items, `allOf`, `additionalProperties` and `patternProperties`, resolves local
  `$defs`/`definitions` refs with a cycle guard, and validates independent `anyOf`/`oneOf`
  clones so string-accepting variants stay strings. Accepted variants continue through the
  same node's remaining composition and member walkers, and boolean `true` preserves the
  original value. `items`/`prefixItems` imply arrays even without `type`, including `{}` as an
  empty array. Wrong shapes retain their path-rich error for plain arrays/objects but defer to
  full validation when another declared type or variant could accept the original string;
  nullable multi-type coercion therefore retains pi-schema's native result. Decoding still runs
  on a `structuredClone`.
- **DROPPED — conversion-error wrapping and the `TYPEBOX_KIND` guard drop.** Native: the
  1.6 error already lists per-path messages plus the received arguments, and there is no
  TypeBox guard left.
- **REBASED (fuzz) — LiteLLM `cache_creation_tokens`** in `openai-completions.js`.

### `@earendil-works/pi-tui`

- **PORTED — Markdown stroke + soft-wrap glue onto `renderBlock()`.** 1.5 split `render()`
  into a per-block cached `renderBlock()` (only the streaming block re-renders). The padded
  /stroked line + `carrySoftWrapMark()` moved into `renderBlock()`; the paddingY rows stay in
  `render()` (which now defines its own `leftMargin`). Marks are value-keyed, so reused
  cached blocks keep their glue.
- **REBASED (fuzz) — box.js stroke, utils.js glue tracking.**

### `@earendil-works/pi-coding-agent`

- **RE-TARGETED — Bun `Type2` Proxy.** Extensions' pi-ai module is now
  `pi-ai-extension-view.js` (compat + TypeBox `Type` + a TypeBox `StringEnum`). The auto-
  applied hunk still wrapped `bundledPiAiCompat`, which 1.6 no longer imports (a load-time
  `ReferenceError`); the Proxy now wraps `bundledPiAiExtensionView`. Candidate for removal:
  the view re-exports `Type` explicitly — verify the compiled binary without the Proxy.
- **PORTED — bash `terminateGroup` pipe cleanup** (earendil-works/pi#10929, still open):
  1.6 reshaped the timeout block (`exitedBeforeDeadlineAfterMs`); the kill now goes through
  `terminateGroup()` again, keeping upstream's new bookkeeping.
- **PORTED — model-selector table adapter.** `MAX_VISIBLE` is a module constant now and the
  native list shows a distinct model name (#5916); the kimchi table path is unchanged and
  the fallback list keeps upstream's name suffix.
- **PORTED — collapsed skill diagnostics with upstream `[Skill warnings]` label.** Kimchi
  retains its calm collapsed summary and expand behavior; the expanded block follows upstream's
  `[Skill warnings]` rename instead of the former `[Skill conflicts]` override (pinned by the
  `skill-conflicts-summary` TUI e2e).
- **REBASED (fuzz) — loader, model-resolver, trust-manager, message components,
  thinking-selector, tool-execution.**

### `pi-mcp-adapter@5.3.2` (adapter itself not upgraded)

- **NEW — readonly render signatures** for McpPanelView / McpSetupPanelView (+ overlay
  wrappers) / CollapsibleText. Type-only; required because kimchi type-checks the adapter's
  TS sources against pi-tui 1.6. Removal: adapter upgrade.

### Behaviour changes caught by kimchi's tripwire tests

- **DROPPED — export template tree-walker rewrite** (`scripts/export-template-fixes.js`).
  Pi 1.6's export template walks the session tree iteratively itself (sortChildren,
  mapNodes, markActive); the conformance tripwire saw 0/3 anchors. Replaced by a witness
  (`src/utils/export-template-iterative.test.ts`) that fails if a recursive walker returns.
- **ACCEPTED — `/resume` search no longer typo-matches message text.** Typo-tolerant
  (scattered) matching now applies to session name and folder only; messages and ids
  match exactly. kimchi delegates search to upstream; the adapter test now exercises a
  name typo.
- **WITNESS FLIPPED — sanitized overflow text.** pi-ai 1.6 added a LiteLLM overflow
  pattern (`/context window exceeded/i`) that kimchi's sanitized display text matches, so
  upstream now starts overflow recovery from it alone. kimchi's raw-error restore stays
  (covers sanitized errors without that phrase, e.g. the HTML 413 case).
- **REVIEWED — reworded `edit` tool guidelines** (same intent; still curated out of
  kimchi's prompt). Snapshot updated.

### Upstream surface decisions

`cacheWarming` default `streaming` → `idle` kept at `streaming` (seeded, user value wins);
`pi auth login|logout` intercepted (`kimchi login`); `extensionChangelogVersions` adopted;
`selfUpdateCommand` / `PI_SELF_UPDATE_COMMAND` unreachable. `PI_CODEMODE_MAX_WORKERS` adopted as-is:
default 2, pool shared by all sessions in the process, about 256 MB script heap limit per worker;
no kimchi setting added.

---

## 1.3.0 — rebase from 0.85.1 (transcript “worlds” redesign)

The new core reworked the session subsystem: system messages now carry prompts and tool
declarations (`TranscriptContext`), `before_agent_start` is a discriminated union
fired for extension-triggered runs too, tool availability rides
`SystemMessage.toolsAdded`/`toolsRemoved` (in-band `addedToolNames` is gone), and
`session.abort()` is terminal for the run chain (the steer/followUp queues survive
but are only drained by the next fresh run).

### `@earendil-works/pi-coding-agent`

- **REMOVED (2026-11-19) — the virtual multi-model `/model` row.** The harness
  dropped legacy multi-model mode, so the picker no longer injects the
  orchestrator-backed `multi-model` row or its "[Deprecated]" annotation,
  `/model multi-model` is no longer special-cased, and the selector's
  `sessionId` constructor argument (only used for that row's state) is gone.
  Regenerated with `scripts/commit-pi-patch.js`; no other hunk changed.
- **PORTED + EXTENDED (2026-10-21, post-rebase) — compaction-history display now
  also covers pi 1.3's event-driven `entry_appended` compaction redraw.** 1.3
  added a streaming compaction event that renders via `buildContextEntries()`
  independently of the legacy `compaction_end` handler the patch had covered;
  the new site now prefers `buildDisplayEntries()` via the same capability
  probe. Detected by the `memd1` TUI e2e (pre-compaction history vanished
  from the transcript under fullscreen alt-screen).

- **NEW — context-overflow recovery id fallback (`_findPersistedMessageEntryId`).**
  0.85.1 removed the failed overflow assistant by slicing it from
  `agent.state.messages` before compacting; the new core replaced that with an
  identity-keyed context edit (`_omitRecoveryAttempt`). In the bun-compiled
  binary the failed message object is materialized through a copy, so object
  identity misses on all upstream paths (id map, branch scan, live-state
  projection index — the failed message never re-enters `agent.state.messages`,
  so the `messageIndex < 0` early return fires first), `_omitRecoveryAttempt`
  silently skips the edit, the post-compaction projection keeps the failed
  assistant at the tail, and `agent.continue()` throws "Cannot continue from
  message role: assistant". The patch adds a role+timestamp fallback match
  against the branch ahead of the messageIndex early return. Detected by the
  `tests/e2e/tui/context-overflow-recovery.test.ts` TUI e2e; verified on the
  compiled binary.
- **NEW — bug-report kimchi destination seams (interactive bug-report.js).**
  Upstream now ships a hardcoded builtin `/bug` that shadowed Kimchi's own report
  extension (removed in the same change — the tip now points at `/bug`). The
  patch adds two global hook seams: `__kimchiBugReportScrub` deep-redacts
  every bundle string before upload *or* zip export (PII/secrets, sharing our
  `pii-redaction` engine), and `__kimchiBugReportDeliver` routes delivery to
  the getkimchi GitHub issue form (private gist of the scrubbed metadata +
  transcript) instead of the built-in Radius upload. Both hooks are provided
  by `src/extensions/bug-report.ts`; with no hook registered the
  stock Earendil flow runs unchanged (the kimchi branding/disclaimer text is
  conditional on the hook being present). The disclaimer/menu copy states
  that a private-gist upload (via the user's own `gh` account) happens only
  when the user opts to include a transcript. Tracking: none — the
  scrubbers, the gist/issue delivery, and the kimchi branding are a
  kimchi-specific feature, so no upstream issue applies. Removal criterion:
  upstream exposes scrub and destination seams natively (then the patch is
  reduced to thin adapters instead of a fork of the flow).
- **DROPPED — triggerTurn `before_agent_start` mirror + `_systemPromptOverride`
  preservation hunks.** Native in 1.2: `_startRun({ messageType: "custom" })` fires
  `emitBeforeAgentStart`, and extension `systemPrompt` results become a
  `forceSystemPrompt` per-request projection that tool-loadout rebuilds never
  touch. Witness coverage rewrote: `src/upstream-system-prompt-preservation-patch.test.ts`
  now pins the native behavior instead of the patch markers.
- **DROPPED — user-message Box wrapper hunk.** Upstream 1.2 renders the Markdown
  child directly; the Kimchi prefix/OSC 133 patch moved extension-side to
  neutralize the Markdown instance's `paddingY`/`paddingX`/`defaultTextStyle`
  (`patchUserMessageRender` in `src/extensions/tool-rendering.ts`).
- **DROPPED — the leftover `contentBox;` field declaration on
  `user-message.js`** (2026-10-15). Vestigial after the wrapper removal — its
  only reader was a guarded pre-1.2 fallback in `patchUserMessageRender`, now
  also removed.
- **MOVED — Bun `type2`/`bundledPiAiCompatSafe` Proxy compat.** Upstream split the
  virtual-module seam: the hunk now lives in `dist/core/extensions/virtual-modules.js`
  instead of `loader.js`.
- **REBASED — force-compaction `keepRecentTokens: 0` retry, session-manager
  `_kimchiOriginalToolContent`/`_serializableEntry`, model-resolver
  `kimchi-dev: minimax-m3`, `setModel { persist }`, bash abort/timeout pipe
  cleanup (`terminateGroup`), interactive-mode/project-trust markers.** Same
  intent, re-homed on the 1.2 functions (several private methods were
  renamed/split by the transcript redesign).
- **NOTED — abort semantics changed silently.** 0.85 chained a continuation
  after a programmatic abort to drain retained queues; 1.2 does not (queues
  drain on the next run). Kimchi's bash-background contract tests now drive
  recovery with a fresh prompt instead of asserting the auto-drain.
- **PORTED (2026-10-15, post-rebase) — auth-storage hunk re-shaped to the
  master-era root fix.** Master's `fix(auth)` (#1425) reworked the 0.85.1
  lock-free-reads hunk after this branch's initial 1.2 rebase: the hunk now
  returns the bare credential map (upstream `readLatestData` unwrap shape
  restored — the `{ result }` wrapper was our own leak), retries torn reads
  with backoff, and treats a 0-byte `content === ""` read as a tear. Same
  code applied verbatim to the current patch; `src/pi-auth*` tests 18/18.

### `@earendil-works/pi-tui`

- **NEW (2026-10-22) — selection soft-wrap glue tracking.** Fullscreen partial
  selections pasted the terminal's hard wrap: `getActiveSelectionText` rebuilt
  text from rendered rows joined with `"\n"`. Rendered rows alone cannot
  distinguish a soft wrap from a hard newline, so `wrapTextWithAnsi` now
  records, per continuation line, the whitespace the wrap consumed (`""` for
  mid-word breaks, clamped to 16 chars); Text/Markdown (and quote/list
  prefixes) publish every padded line with the carried glue (`null` for hard
  starts) plus the component's structural left margin — passed verbatim
  through containers and scroll views — and the alt-screen rejoins marked rows
  with the recorded glue (dropping only the recorded margin, so genuine code
  indentation survives) instead of `"\n"`. The tracking Map must be
  value-keyed (string primitives cannot be WeakMap keys — that variant
  crashed the TUI at startup), so collisions are handled by construction: any
  value seen with conflicting marks turns "ambiguous" and falls back to the
  upstream `"\n"` join, never deleting a real newline. Covered by
  `tests/e2e/tui/copy-message.test.ts` (120-col and 48-col geometry, byte-exact
  reconstruction including mid-word breaks and mid-wrap selection starts).
- **REVIEWFIX (2026-10-23) — soft-wrap glue seams: leading space, no-space
  scripts, and stale hard-start marks.** Review found three byte-exactness
  gaps in the glue tracker: (1) a long token following text on the same line
  consumed the trailing space without recording it — both when the wrap fell
  mid-word (`wrapped.push(currentLine)` recorded no glue for the first broken
  piece) and when it followed a whitespace-triggered wrap (`markNext("")` in
  the broken-piece loop clobbered the whitespace glue) — so `see https://…`
  pasted as `seehttps://…`; (2) no-space scripts (CJK) wrapped with no
  trailing whitespace, so the `?? " "` fallback invented a space at every
  CJK wrap point (`日本語…` pasted with spaces inserted); (3) a hard-start
  line whose value carried a stale continuation mark (left by an earlier wrap
  of the same string anywhere in the session) was published with that glue
  instead of null, silently merging paragraphs in copied selections. Fixes:
  the long-token branch captures the consumed trailing whitespace (before the
  underline reset) and marks the first broken piece with it, skipping the
  write when the whitespace-skip branch already recorded its glue; the
  no-whitespace fallback is `""`; every wrap segment's first line (including
  the `visibleLength <= width` early return) registers null glue unless a
  same-segment piece shares its value (mid-word breaks can emit identical
  chunks — the continuation mark must win there). Note: value collisions
  remain a one-way ratchet in the safe direction — a value that turns
  ambiguous stays degraded (`"\n"` fallback) until the 50k wipe.
- **REBASED — stroke rendering (applyStrokeToLine), no-truncate width
  hardening.** The new TUI replaced the
  editor's caret with an APC cursor marker (`\x1b_pi:c\x07` /
  FAKE_CURSOR_START/END); the strip sites in Kimchi source were adapted
  (`\x1b[7m` strokes are now no-ops there).
- **DROPPED — scrollback opt-out (`PI_TUI_NO_CLEAR_SCROLLBACK`)** (2026-10-15).
  `ESC[3J` scrollback clearing is back to upstream's unconditional behavior on
  full renders; `dist/tui-main-screen.js` is no longer patched and
  `tests/unit/pi-tui-scrollback-flag.test.ts` was deleted with it (mirrors the
  same removal made at the 0.85.1 pin on `chore/remove-pi-tui-scrollback-flag`).
- **DROPPED — wheel-scroll speed (`KIMCHI_WHEEL_SCROLL_LINES`)** (2026-10-15).
  Upstream now ships a native velocity-based `WheelScrollAccelerator` with an
  `"auto"` default and a first-class `fullscreenWheelScrollLines` setting; pi
  always passes an explicit value, so the env fallback was unreachable. Kimchi's
  `tui.wheelScrollLines` config now syncs into pi's settings.json key
  (`syncWheelScrollToPiSettings` in `src/config.ts`).
  `applyStrokeToLine` gained a hard truncate so narrow widths can no longer
  overflow (fuzz invariant now enforced against line construction).

### `@earendil-works/pi-ai`

- **LAYERED — `validateToolArguments` coercion/verbose-conversion hunk now sits on
  top of upstream's new `argumentsError` guard** (malformed tool-call arguments now
  fail validation before `structuredClone`; upstream #10897). The Kimchi hunks
  (unconditional `coerceWithJsonSchema` pre-conversion, `Value.Convert` wrapped in
  descriptive try/catch, no `TYPEBOX_KIND` bypass) are unchanged.
- **No hunks applied.** The 0.85.1 oauth-page HTML replacement moved path
  (`dist/auth/oauth/oauth-page.js` → `dist/utils/oauth-page.js`) and stays a
  post-install script (`scripts/patch-pi-ai-oauth.js`), not a pnpm patch.

### `pi-mcp-adapter`

- **NEW (2026-10-23, post-1.3.0 rollout) — stored-redirect-URI reuse and
  preservation (mcp-auth-flow + mcp-oauth-provider).** Upstream 5.3.1's PR #712
  changed the default OAuth loopback host from `localhost` to `127.0.0.1`, so
  re-auth of a pre-registered client whose registration was created with the
  pre-1.3.0 `localhost` URI (e.g. Google/Gmail) sends a redirect the server no
  longer recognizes (`Error 400: redirect_uri_mismatch`). Two hunks: (1)
  `startAuth` reuses the stored client registration's first redirect URI when
  the server has a fixed `oauth.clientId` and no explicit `redirectUri` (DCR
  clients keep upstream's re-register-and-heal behavior); (2)
  `clientInformation()` preserves the stored `redirectUris` when it rewrites
  the clientInfo entry for a config-registered client — without this, the
  connection attempt's issuer-binding bookkeeping erased the URIs before
  re-auth could reuse them. Verified by the
  `re-auth of a pre-registered client reuses the stored redirect URI` TUI e2e
  (fixture scenario `oauth-pre-registered` rejects any other redirect with a
  Google-style 400). File an upstream issue and remove both hunks when
  upstream prefers stored registrations' redirect URIs.
- **BUMPED — 2.34.0 → 5.3.1** (MCP client 2.0.0 → 2.3.1 for GHSA-6qxp-vccf-f47h).
- **DROPPED — `@modelcontextprotocol/sdk@1.29.0` patch.** Adapter 5.3.0's OAuth
  path imports `@modelcontextprotocol/client` 2.3.1 exclusively; sdk 1.29
  remains in the graph only as a peer of `@google/genai`/`mem0ai`/`ext-apps`
  with no `client/auth.js` consumer.
  The client 2.3.1 patch carries the spec-strict-gateway Accept fix alone.
- **DROPPED — tool-annotation caching hunk.** Native in 5.x (metadata-cache
  persists/reconstructs annotations).
- **NEW — bundled-runtime-safe version read (pi-builtin-mcp.ts).** Under Bun
  SEA bundles `import.meta.url` is a $bunfs path with no real package.json;
  the top-level readFileSync threw at import time, so pi's built-in MCP was
  never disabled in compiled binaries and both MCP stacks ran (double tool
  registration and strict-auth-schema warnings). Falls back to "unknown",
  which simply re-checks on each start. Found via CI TUI e2e failures that
  only reproduce against `dist/bin/kimchi`, not dev-mode runs.
- **NEW — always register `/mcp` (index.ts).** Upstream ships a built-in native
  MCP extension (`replaceable`) that reads the same mcp.json files with a
  stricter schema (`auth` must be `{provider}` bearer-name, not the adapter's
  `"oauth"` shorthand) and connects the same servers. Registering `/mcp`
  unconditionally makes pi's loader omit the built-in (upstream-designed
  replacement), so the adapter stays the single MCP owner; verified the
  "MCP servers need attention" banner no longer appears on launch with
  adapter-format configs under a temp HOME.
- **RE-DRAFTED — tool-name sanitization** around upstream's new `formatToolName`
  prefix-dedup branch; truncation wrapped in `truncateToolName()`.
- **RE-DRAFTED — config discovery under Kimchi dirs.** Project/global adapter
  configs moved to `mcp-adapter.json` upstream with `mcp.json` demoted to a
  Pi-compat import tier. The Kimchi patch repoints the compat layers at the
  Kimchi agent/project directories and makes those layers authoritative again
  (2.34 semantics): adapter-format parsing (top-level `settings`/`imports`
  survive — Pi-style compat parsing would drop them), self-writing, and
  project entries merge field-wise over the global entry instead of Pi's
  whole-entry replacement. `writeProjectServerDisabledOverride` writes via
  server provenance so overrides land in the file the server came from.
- **KEPT — OAuth loopback/tombstone/in-flight hunks, metadata Accept widen,
  `mcp.panel`, watcher instructions; DCR clientInfo bumped to "5.3.1".**
- **PORTED — output-guard default 50 KB → 12 KB (`mcp-output-guard.ts`).**
  Carried over from master's 2.34 patch: five parallel ~50 KB MCP results
  (~64k tokens) overflowed 256k-context headroom and killed sessions
  (284,070 of 262,144 tokens). Remove when upstream sizes the guard to
  remaining context (window − reserve − usage); users can override via
  `settings.outputGuard.maxBytes`.
- **NEW — `KIMCHI_MANAGES_MCP_PROJECT_TRUST` hunk.** 5.x interactively prompts
  per project server on trust; the env flag skips that approval so Kimchi's
  existing `resolveMcpProjectTrust` stays the single gate (no double prompt).
- **RE-DRAFTED (5.3.1) — MCP UI capability strip.** 5.3.1 gained an `openUi:
  false` opt-out per server, but still advertises the `io.modelcontextprotocol/ui`
  extension by default; the Kimchi strip now removes only that default-advertise,
  keeping the layout (comment documents it as the host-side disable).
- **CLIENT PATCH (`@modelcontextprotocol/client@2.3.1`) RE-DONE — OAuth
  metadata Accept widen still needed** (2.3.1 still sends json-only at the
  three sites).
- **mcpScript stays OFF** (upstream 4.0 default; Kimchi already pinned
  `scriptMode: false` and suppresses the gateway).

---

## 0.85.1 (mid-version, additive) — bounded abort/timeout pipe cleanup

Not an upgrade: a new behavior was added to the pi-coding-agent patch while the
pin stayed at 0.85.1. Rebasers can ignore this section entirely; it exists only
to explain where the reworked `tools/bash.js` hunk came from (the timeout-only
pipe-cleanup hunk grew into the shared termination helper).

### `@earendil-works/pi-coding-agent`

- **REWORKED — `tools/bash.js`: abort now shares the timeout's bounded pipe
  cleanup.** Previously only the timeout path destroyed the inherited
  stdout/stderr pipe ends (after a 500 ms grace); abort only killed the
  process group. A detached descendant that escaped that group kill
  (`setsid`) and kept writing through the inherited pipes re-armed
  `waitForChildProcess`'s idle timer on every chunk, so an aborted execution
  stayed pending until the descendant's own exit — Managed Stop, safety
  expiry, pre-handoff cancellation, and shutdown all hung the same way.
  Both paths now route through one `terminateGroup()` helper: kill the
  command group, then destroy the pipe ends after 500 ms. The cleanup timer
  is scheduled at most once when abort and timeout overlap and is cleared
  in `finally` when the executor settles first; abort/timeout error messages
  and precedence and the already-aborted handling are unchanged, and normal
  completion keeps the idle-drain behavior (post-exit descendant output
  within the grace) intact.
  **Escaped descendants are NOT terminated by this** — the patch bounds pipe
  cleanup after cancellation of the original command group only.
- Tracking: [earendil-works/pi#10929](https://github.com/earendil-works/pi/issues/10929)
  (upstream issue with a minimal reproduction of the never-settling abort and
  the proposed shared termination; an upstream PR submitting the equivalent
  source change and regression tests is planned against it).
- Validation: `src/extensions/bash-background/bash-cancellation-settlement.test.ts`
  covers the executor directly (escaped stdout and stderr writers, the timeout
  baseline that passes with and without the abort half, abort/timeout overlap
  in both directions, a pre-aborted signal, normal-completion output
  preservation, ordinary tree termination, and cleanup-timer clearing);
  `bash-control-stress.test.ts` keeps the managed-path view — the four
  settlement regressions pass, while escaped-descendant *termination* stays
  pinned as expected failure with explicit teardown.
- Removal: delete the hunk when the pinned Pi release ships equivalent bounded
  abort cleanup (upstream: pi#10929) and keep the Kimchi regression tests.
## @earendil-works/pi-coding-agent@0.85.1 (mid-version, corrective) — lock-free read heals the 0-byte truncate window

Follow-up to the torn-read retry entry above. The retry only engaged when
`JSON.parse` threw; `parseStorageData()` maps empty content to `{}` WITHOUT
throwing, so a read that sampled a non-atomic writer's `open(O_TRUNC)`
window (auth.json at 0 bytes, before the first write lands) silently resolved
"no credentials" and skipped the retry. With the credential gone, request
uuid auth fell back to models.json's `$KIMCHI_API_KEY` template and
hard-failed ("API key auth failed for provider … from environment variable:
KIMCHI_API_KEY") — the exact symptom the `auth-reload-race` TUI test forbids.

- **CHANGED — `reloadFromStorageAsync`: empty reads are tears.** A read that
  returns "" counts as a torn write and retries inside the backoff window
  (it heals 10 ms later, like a partial file does). A missing file
  (content `undefined`) stays a valid no-credentials state — fresh installs
  have no auth.json.
- Regression test: `src/pi-auth-storage.test.ts` "0-byte tear" (verified to
  fail pre-change against the published dist and the previous hunk).
- Rebasers: same removal criterion as the parent entry — drop the whole
  auth-storage hunk when upstream ships lock-free reads with torn-read
  tolerance.

---

## @earendil-works/pi-coding-agent@0.85.1 (mid-version, corrective) — auth-storage lock-free read shape + torn-read retry

Corrects the "reload unwrap" entry above. The wrapper leak came from our own
#1405 lock-free hunk, not upstream: upstream `withLockAsync` destructures
`{ result, next }` and returns the bare credential map; the hunk returned the
callback's `{ result }` shape directly. 0.84.1/0.85.1 dists byte-verified: no
upstream defect, no issue to file. Exposure bisection (concurrent `auth check`
loops against churned auth.json, three builds) pinned the introduction to the
#1405 hunk.

The hunk now returns the bare map and retries torn reads with a short backoff
(upstream `modify()` is non-atomic truncate-then-writeFileSync; kimchi's
`syncPiAuth` writes atomically, so partial files are only observable during
an upstream modify). A persistently corrupt file resolves undefined — the
`readLatestData` caller swallows reload failures and a fresh per-read
AuthStorage holds no snapshot — and the next revision change re-arms the
reload. The previous consumer-side unwrap hunks are dropped.

- Regression tests: `src/pi-auth-storage.test.ts` + the atomicity and symlink
  tests in `src/pi-auth.test.ts`.
- Rebasers: if upstream adds lock-free reads (bare-map return, torn-read
  tolerance), drop the whole hunk; there is no upstream defect to track.
- Kept from the previous fix: `syncPiAuth` no longer chmods auth.json
  unconditionally on the no-op path.

---

## @earendil-works/pi-coding-agent@0.85.1 (mid-version, additive) — mark the run active before before_agent_start

Not an upgrade: a new hunk while the pin stayed at 0.85.1, from the workflows
regression investigation ("step became idle without the run settling"; crashes
traced to v1.13.0's work-attribution scope capture awaiting a network call in
before_agent_start for command/extension-started turns).

- **NEW — `prompt()` and `sendCustomMessage(triggerTurn)` set
  `_isAgentRunActive = true` BEFORE emitting `before_agent_start`.** pi awaits
  the emit before starting the turn, and `isIdle()` returned true during it,
  so any async handler work (memory digest retrieval, work-attribution scope
  capture — both legitimately await network calls) made idle-watchers
  (kimchi-workflows' bridge: waitForIdle → one task tick → still idle → fail
  the step) misread turn preparation as a crashed step. The flag resets on
  every non-run exit path (emit throw, empty-message return);
  `_runAgentPrompt` owns it from turn start (idempotent set). Side benefits:
  a second prompt during preparation now gets "already processing" instead of
  double-entering the run, and memory's turn-recall steer delivered during the
  emit enqueues properly instead of appending out-of-band. Verified both
  directions by tests/e2e/tui/idle-race.test.ts (fails on the unpatched
  package, passes with the patch).
- **Upstream candidate:** this is a genuine contract gap — pi permits async
  before_agent_start handlers while the session reports idle during them.
  File upstream; remove the hunks when pi fixes it.

---

## @earendil-works/pi-coding-agent@0.85.1 (mid-version, additive) — bounded confinement registry, session-file publication

Follow-up to the review-round-2 hardening above, from PR #1405 review round 3.

- **CHANGED — the live-session-file registry is bounded (LRU, 16 files).** It only
  ever grew, so old closed sessions stayed in the confinement window forever and a
  spoofed log marker pointing at an old file passed the check. Registration goes
  through `kimchiRegisterLiveSessionFile` (delete + re-add refreshes LRU position;
  oldest evicted beyond 16). A process with more than 16 concurrent sessions would
  see marker-resolution degrade (not corrupt) — acceptable, documented.
- **NEW — `globalThis.__kimchiSessionFile`.** The most recently active session file
  is published at each registration point; kimchi's tool-output-externalizer uses
  it for the mirror-loss hydration fallback (read the session log by toolCallId
  when the tmpdir mirror is gone). Best-effort: last-loaded session wins in
  ulti-session processes.

---

## @earendil-works/pi-coding-agent@0.85.1 (mid-version, additive) — marker confinement, rewrite offset refresh, mirror-free rewrite

Not an upgrade: PR #1405 review round 2 hardened the session-manager patch while
the pin stayed at 0.85.1. Rebasers can ignore this section; it exists to record
the review-round decisions and the new traps.

- **NEW — live-session-file registry + marker path confinement.** `resolveKimchiLogMessage`
  and `_kimchiOriginalToolContent` now refuse markers whose file is not (a) a live
  session file owned by a `SessionManager` in this process (module-level
  `kimchiLiveSessionFiles`, registered in `_setSessionFile`/`newSession`/
  `createBranchedSession`), or (b) for tool markers, exactly
  `globalThis.__kimchiToolOutputFile` (published by kimchi's
  `createToolOutputStore`). Spoofed markers planted in tool output can no longer
  read arbitrary local files into the session log or context. Trap: the store
  seam global is set lazily at first store creation — the serializer must treat
  `undefined` as "reject all tool markers", never as "allow".
- **CHANGED — tool markers restore the block-array shape.** `_kimchiOriginalToolContent`
  returns `[{ type: "text", text: line }]` for tool markers, matching the log-marker
  restoration, instead of the raw string. Structure survives the round trip now.
- **CHANGED — `_rewriteFile` is mirror-free and refreshes in-memory markers.** Marker
  entries restore their full content from their OWN persisted line (id-indexed byte
  scan of the current file, pre-truncation) instead of the tmpdir mirror — the log
  is the durable source of truth, so a dead mirror can no longer leak raw markers
  into a forked log. While writing, in-memory `[kimchi-ext:log]` markers are
  refreshed to the new offsets — stale offsets made a second fork (or post-rewrite
  display reads) resolve ANOTHER entry's bytes. The id→offset scan is extracted as
  `__kimchiScanLogOffsets()` and shared with the compaction eviction. Trap: the
  branch flow reassigns `this.sessionFile` BEFORE `_rewriteFile`, so the scan of the
  fresh target file is empty by design — the per-marker `_serializableEntry`
  fallback (old file, still intact) covers that path; do not "fix" the scan to read
  the old file.

---

## @earendil-works/pi-coding-agent@0.85.1 (additive) — session-log durability for externalized tool results

Kimchi session-memory work: the session manager now persists the FULL tool-result
content to the JSONL even when an extension replaced the in-memory message
content with a compact lazy marker (`[kimchi-ext:tool]` JSON handle → disk
mirror). `_serializableEntry` resolves the original from the marker's own file
reference at serialization time. No rebase trap: the change is additive inside a
new private method + two call-site swaps; the marker prefix is Kimchi-owned and
unlikely to collide. Removal: upstream exposes a content-persistence hook or
lets extensions control persisted content. See the patch header's Changes list.

## @earendil-works/pi-coding-agent@0.85.1 (additive) — compaction-history display

The TUI transcript keeps pre-compaction
history visible. SessionManager gains `buildDisplayEntries()` (full leaf
path); the interactive mode renders it at the three transcript call sites via
a capability probe, with the post-compaction handler keeping upstream's
context validation on `buildContextEntries()`. The model context is
untouched. Rebase trap: the interactive-mode hunks touch the post-compaction
event handler — keep the `entries[0]?.type !== "compaction"` validation on
the CONTEXT entries, not the display entries. Removal: upstream exposes a
display-entries hook.

## @earendil-works/pi-coding-agent@0.85.1 (additive) — compaction-history residency

After a compaction commits, pre-cut message
entries' content is evicted from memory to `[kimchi-ext:log]` markers
(byte-offset references into the session JSONL, one file scan per compaction).
Markers resolve transparently in `sessionEntryToContextMessages` (bounded LRU)
so display, ACP replay and any reader see the original blocks; the
`_serializableEntry` serializer now honors both marker prefixes so log
rewrites stay canonical. Rebase traps: the eviction walk continues PAST
`firstKeptEntryId` (pre-cut entries are its ancestors); the serializer must
parse by the MATCHED prefix's own length (tool=17, log=16 chars — an
off-by-one silently persists raw markers on rewrites) and for log markers
return the parsed `entry.message` blocks, not the raw JSONL line. Removal: when upstream exposes entry-content eviction or a
lazy content hook.

## @modelcontextprotocol/client@2.0.0 (mid-version, additive) — OAuth Accept headers

Not an upgrade: a new patch for the v2 client package while the pin stayed put.
This is the package that performs the harness's MCP OAuth flows at runtime (a
pi-mcp-adapter dependency), verified by the spec-strict gateway e2e
(`tests/e2e/tui/mcp-oauth-strict-accept.test.ts`, fixture `strictAccept` mode
answering 406 without `text/event-stream`): with this patch the strict-gateway
login completes; on master it fails with HTTP 406 on the metadata/DCR
endpoints. The sdk 1.29.0 patch below covers entry points that still import
the legacy 1.x package; the harness's own MCP OAuth path uses this one.

### `@modelcontextprotocol/client` (new patch)

- **NEW — `dist/index.{mjs,cjs}`.** `tryMetadataDiscovery` (protected-resource
  metadata, previously no Accept header), `discoverAuthorizationServerMetadata`
  (was json-only), and `registerClient` / DCR (previously no Accept header) now
  send `Accept: application/json, text/event-stream`. The token POST
  (`executeTokenRequest`) is deliberately unchanged, matching the sdk patch's
  residual-risk note.

---

## pi-mcp-adapter@2.34.0 / @modelcontextprotocol/sdk@1.29.0 (mid-version, additive) — OAuth Accept headers + DCR version

Not an upgrade: new hunks added to the adapter patch and a new SDK patch while both
pins stayed put. Rebasers can ignore this section; it exists only to explain where
the OAuth hunks came from.

### `pi-mcp-adapter`

- **NEW — `mcp-oauth-provider.ts`: Accept header on configured-discovery metadata
  fetch.** Now sends `application/json, text/event-stream` (was json-only);
  spec-strict gateways (agentgateway) answer 406 otherwise.
- **NEW — `mcp-auth-flow.ts`: DCR clientInfo version.** Bumped stale hardcoded
  `"2.11.0"` to `"2.34.0"` so registered OAuth clients report the real package
  version (the stale string caused a misdiagnosed incident report).

### `@modelcontextprotocol/sdk` (new patch)

- **NEW — `dist/{esm,cjs}/client/auth.js`.** `discoverAuthorizationServerMetadata`
  GET and `registerClient` (DCR) POST now send `Accept: application/json,
  text/event-stream` (DCR previously sent no Accept header). The token POST
  (`executeTokenRequest`) is deliberately unchanged — it is a plain JSON endpoint
  and worked in the affected environment. Trap for rebasers: patch both the esm
  and cjs mirrors; line numbers differ between them.

---

## 0.85.1 (mid-version, additive) — configurable wheel-scroll speed

Not an upgrade: a new behavior was added to the pi-tui patch while the pin stayed
at 0.85.1. Rebasers can ignore this section entirely; it exists only to explain
where the `tui-alt-screen.js` hunk came from.

### `@earendil-works/pi-tui`

- **NEW — `tui-alt-screen.js`: `KIMCHI_WHEEL_SCROLL_LINES` env fallback.** The
  constructor previously hardcoded `options.wheelScrollLines ?? 1`. The patch
  inserts module-level `kimchiWheelScrollLines()` (parseInt; `Number.isFinite`
  guard; returns `undefined` for absent/invalid) and threads it as the middle
  fallback: explicit option > env > upstream default `1`. Kimchi maps its
  `tui.wheelScrollLines` config onto the env var in `src/cli.ts` at startup, so
  this is the only channel needed — no pi-coding-agent wiring. Explicit-option
  precedence is deliberate: if upstream later adds a `wheelScrollLines` setting
  (7+ open issues; all community PRs auto-closed), the construction site wins
  over the env var and the patch reduces to the `?? 1` removal.
  The bundle copy in pi-coding-agent's `dist/bundle/chunks/` has the same code
  inlined but is only reachable via the standalone `pi` bin — Kimchi runs the
  unbundled modules, so one hunk covers the whole harness.

---

## 0.84.1 → 0.85.1

### `@earendil-works/pi-ai`

- **`validateToolArguments` — preserved upstream's new `normalizeOptionalNulls()`.**
  Upstream added it in 0.85.1, called on the raw clone before conversion. Kimchi's
  patch rewrites the same opening, so the rebase had to *layer* onto it rather than
  replace it. A rebase that drops the call installs cleanly, typechecks cleanly, and
  silently regresses optional-null handling on every tool call.
  **Order matters:** `normalizeOptionalNulls` mutates in place and only understands
  real objects/arrays, so it must run before Kimchi's coercion reparses stringified
  arguments into new references.
- `parseChunkUsage` — context drift only. Upstream expanded `cacheReadTokens` (added
  `rawUsage.cached_tokens` for Kimi) and rewrote the comment block; the
  `cacheWriteTokens` line Kimchi changes was untouched.

### `@earendil-works/pi-tui`

- **`text.js` — layered on upstream's new `paddingX` clamp.** 0.85.1 clamps
  `paddingX = min(this.paddingX, floor((width-1)/2))`. The clamp is kept; Kimchi's
  stroke accounting and hard truncation sit on top, and the *clamped local*
  `paddingX` is threaded through both `applyStrokeToLine` call sites, including the
  empty-line path. Upstream clamped only `Text` — `Box` and `Markdown` still need
  Kimchi's hardening (upstream gap, worth reporting).
- **`tui-main-screen.js` — no longer patched.** At the 0.85.1 rebase the
  `PI_TUI_NO_CLEAR_SCROLLBACK` gate's hunk was rewritten from `buffer +=` to the
  new `BoundedTerminalWriter`'s `output.append(...)`; the gate was later removed
  (see the top entry), and this file is back to upstream.
- **`box.js` — extended upstream's new `handleMouse()`.** 0.85.1 added mouse support.
  Upstream is self-consistent (`handleMouse` and `render` both use
  `width - paddingX*2`), but Kimchi's stroke patch changes `render()` to subtract
  `STROKE_WIDTH` — so without extending `handleMouse` too, hit-testing drifts 2 cells
  from what is drawn. This is not an upstream bug and not an upstream candidate; it
  exists only because of Kimchi's stroke. Verify by clicking inside tool blocks.
  Only reachable in fullscreen mode (`tuiMode: "fullscreen"`, non-default) — the
  mouse enable sequences live solely in `tui-alt-screen.js`.

### `@earendil-works/pi-coding-agent`

- **NEW — `{ persist }` on the extension `setModel`.**
  0.85.1 made `AgentSession.setModel()` persistence opt-in (`options.persist`,
  default `false`), while the extension-facing wrapper stayed byte-identical — so
  every `pi.setModel()` call kept typechecking and silently stopped writing the
  user's default. Kimchi threads options through three points (extension action in
  `agent-session.js`, the `loader.js` runtime facade, and `types.d.ts`) to restore
  the 0.84.1 channel. `runner.js` needs no change: it assigns the action by
  reference rather than rewrapping it.
  **`setThinkingLevel` is deliberately NOT threaded**, though upstream gave it the
  same `ModelMutationOptions` parameter. Kimchi's only caller is
  `src/extensions/tags.ts` (`set_phase`), which is tool-driven, not user-initiated,
  and must stay session-only — so the plumbing would ship with no caller. Pi's own
  `/thinking` and `/settings` reach the class method directly and are unaffected.
  *Upstream candidate — "let extensions opt into persistence" is generic. Worth
  asking for both signatures there, for symmetry, even though Kimchi only needs
  `setModel` today.*
- **DROPPED — a stray `sessionId` argument on `showLoginProviderSelector`.**
  The `sessionId` injection belongs to `showModelSelector`, which declares
  `const sessionId = this.sessionManager.getSessionId()` in scope. Upstream's
  0.85.1 refactor shifted line numbers and a second copy of the hunk landed in
  `showLoginProviderSelector(authType, initialSearchInput)`, which has no such
  binding — making `sessionId` a free variable that throws
  `ReferenceError: sessionId is not defined` whenever that selector renders.
  It typechecks and every unit test passes, because the login tests stub the
  selector and Kimchi's own `/login` menu (`src/login-command-patch.ts`) never
  routes through it. The reachable path is `/login <prefix>` where the prefix
  matches two providers with *different* ids: `patchedHandleLoginCommand`
  delegates to upstream, which falls through to the broken selector.
  `OAuthSelectorComponent` takes five parameters, so the argument was inert
  even had the variable existed — the hunk is deleted outright, not repaired.
  **Lesson: when a rebase relocates a hunk, verify the *enclosing function*,
  not just that the context lines still match. Identical trailing context
  (`}, initialSearchInput);`) appears in more than one selector method.**
- **Model selector rebuilt on the 0.85.1 constructor.** `settingsManager` was removed
  and `onSelectAsDefault`/`defaultModel` added, colliding with the position Kimchi
  used for `sessionId`. `sessionId` moved to the last positional parameter;
  `handleSelect` keeps `__kimchi*` tracking but no longer calls the removed
  `setDefaultModelAndProvider`; persistence now flows through interactive-mode's
  `selectModel(model, persist)` closure.
- **Edit-rendering hunks retargeted** from `core/tools/edit.js` to the new
  `core/tools/renderers/edit.js` — upstream extracted renderers, bodies moved
  unchanged. Five sibling renderer modules are also new; none calls `theme.bg(...)`,
  so the foreground-only treatment did not need extending.
- **RETAINED — the `exportToJsonl` `await` hunk.** Upstream's method is synchronous in
  both versions, which makes the hunk *look* like dead code. It is not:
  `src/cli.ts:239` monkey-patches the prototype with an async wrapper (trace-ID
  injection + awaited PII redaction, fail-closed). The hunk is the paired second half
  of that contract — dropping it prints `[object Promise]` and returns before
  redaction completes, a security regression. It was dropped during the rebase, then
  restored in `6f66b1fd` after live verification.
  **Lesson: read every hunk against Kimchi's runtime monkey-patches, not just the
  upstream tarball.**
- **DROPPED — the `pasteToEditor` routing hunk.** Two layers patched the same
  property: this hunk (`ui.handleInput`) and `src/paste-to-editor-patch.ts`
  (`ui.handleTerminalInput`). The TS wrapper always won at runtime, making the hunk
  invisible dead configuration. The TS patch is now the single home — it is visible
  source and covered by `paste-to-editor-patch.test.ts`.
- **`tools/bash.js` timeout pipe-cleanup now lives in `createLocalShellOperations()`**,
  so it also covers the new PowerShell tool. Intentional scope widening.
- **Bun `Type2` Proxy re-applied** after upstream's bundled-runtime restructure (new
  `isBundledNode` import, Node SEA detection). Only observable in the compiled
  binary — verify by loading a third-party npm extension from `dist/bin/kimchi`.

### Kimchi-side follow-ups from this upgrade

- `src/extensions/router/index.ts` — the session_start CLI-recording path
  (`pi.setModel(ctx.model)`) relied on upstream's unconditional persistence at
  0.84.1. At 0.85.1 the same call became session-only with no signature change, so
  `--model` launches stopped writing `settings.defaultProvider/defaultModel`.
  Same root cause as the `{ persist }` change above. The site was easy to miss when
  auditing call sites: it reads as an internal restore path, but it is recording an
  explicit `--model` flag, i.e. user intent arriving indirectly. Fixed with
  `{ persist: true }` in `31d26aa3`.
  **Caught by pre-existing e2e assertions** (`tests/e2e/tui/auto-model.test.ts:194-196`
  and `:479-481`, which read settings.json directly) — the tests were untouched by the
  fix; only the upstream behavior underneath them changed. TUI e2e runs on every PR
  (`.github/workflows/tui-e2e.yml`), so this would have blocked the merge.
- PR [earendil-works/pi#8627](https://github.com/earendil-works/pi/pull/8627)
  (`ctx.cwd` for the seven cwd-sensitive tools) is a Kimchi-contributed fix that
  **arrives with this upgrade** — absent at 0.84.1, present in all seven at 0.85.1.
  Closes the tracked cwd-sensitivity issue with no local change, after [kimchi#1099](https://github.com/getkimchi/kimchi/pull/1099) was closed unmerged.
