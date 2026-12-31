# Agent guidelines for Kimchi

You are editing the kimchi coding harness. This repo extends the pi-mono SDK (`@earendil-works/pi-coding-agent`) — core agent loop lives upstream; this repo adds extensions in `src/extensions/`.

## Environment

- **Package manager**: pnpm (NEVER use npm/yarn)
- **Runtime**: Bun for dev (`pnpm run dev`), Node 22+ for built binaries
- **Test runner**: vitest (`pnpm run test` — unit, `pnpm run test:smoke`, `pnpm run test:e2e:tui`, `pnpm run test:e2e:acp` — e2e)
- **Linter**: biome (`pnpm run lint`, `pnpm run lint:fix`)
- **Type check**: TypeScript (`pnpm run typecheck`)

## Hard constraints

- **NEVER modify `patches/` files directly** — patches apply at install; changes here don't affect runtime
- **NEVER touch `src/core/export-html/` HTML templates** — bundled JS is auto-generated from source
- **Test files**: Co-locate as `*.test.ts` alongside source (NOT in a separate test/ folder)
- **Use `ctx.cwd` instead of `process.cwd()`** for session-relative paths — the ACP server is a long-lived process whose cwd is unrelated to any session. Thread `ExtensionContext`/`ExtensionCommandContext` through tool factories, delegates, and anything anchoring to the project, and pass the cwd as a required parameter (an optional fallback silently reintroduces the bug).

## Org policy (resources, modes, usage reporting)

[Org policy](docs/org-policy.md) is resolved at startup and refreshed on effective Kimchi sign-in changes. Each field has one enforcement module — route all consumption through it:

- **Resources** — `isResourceEnabled()` in `src/resources/store.ts`.
- **Permission modes** — `src/extensions/permissions/policy.ts`.
- **Managed redaction** — `getManagedRedactionPolicy()` in `src/extensions/pii-redaction/config.ts`.
- **Usage reporting (telemetry)** — `isTelemetryEnabled()` / `readEffectiveTelemetryConfig()` in `src/telemetry-policy.ts`; `userAllowsErrorReporting()` parses the error-reporting switch and telemetry setting. Raw `readTelemetryConfig()` is only for surfaces showing or persisting the user's raw preference (`config telemetry`, the wizard consent prompt, `cli.ts` startup).

## Development patterns

- **Auto-formatting**: `lint:fix` runs automatically after file edits (PostToolUse hook) — don't run manually
- **Pre-push**: `.husky/pre-push` runs `pnpm run lint` — CI runs full `check` (lint + typecheck)
- **README changes**: Run `./scripts/copy-resources.js --dev` after editing to propagate to dist/

## Reference docs

Behavior and contracts documented per topic — read the linked doc when working in that area:

- [docs/acp-compat.md](docs/acp-compat.md) — ACP wire-compat rules for agent-side changes (default-invisible, schema-first, replay = fresh wire history); read before touching anything visible on the ACP wire: emissions, wakes, replay, artifacts, context, ext-methods
- [docs/acp-compaction.md](docs/acp-compaction.md) — compaction wire contract: `_kimchi.dev/compact` ext methods, `agent_activity` lifecycle, post-compaction `usage_update` refresh
- [docs/acp-model-attribution.md](docs/acp-model-attribution.md) — per-message model/provider attribution on ACP blocks
- [docs/acp-replay-timestamps.md](docs/acp-replay-timestamps.md) — `sourceTimestamp` / `resultCreatedAt` source times on live and replayed ACP updates
- [docs/agents.md](docs/agents.md) — agent infrastructure (subagents, personas, recovery, remote runs)
- [docs/artifacts.md](docs/artifacts.md) — generated-file artifacts: declaring them from tools (`details.artifacts`), detection, emission and replay
- [docs/auto-update.md](docs/auto-update.md) — background auto-update: ticks, gates, updater lock, update result, manual path
- [docs/bash-commands.md](docs/bash-commands.md) — inspecting running background bash commands
- [docs/bash-tool-guard.md](docs/bash-tool-guard.md) — bash command safety guard and its taxonomy
- [docs/ci.md](docs/ci.md) — CI pipeline: what blocks a merge, adding a test suite, TUI shard timings
- [docs/error-reporting.md](docs/error-reporting.md) — content-free error reports, policy gates, pending reports, and the local sink
- [docs/event-bus.md](docs/event-bus.md) — global UI event bus channels
- [docs/pii-redaction-policy.md](docs/pii-redaction-policy.md) — redaction categories/entities, local and org-managed policy, custom regex entities
- [docs/extensions/dap.md](docs/extensions/dap.md) — DAP debugger integration
- [docs/extensions/factories.md](docs/extensions/factories.md) — factory run panel
- [docs/ferment.md](docs/ferment.md) · [docs/ferment-v2.md](docs/ferment-v2.md) — Ferment V3 objective-to-PR flow, PR Watch handoff, and the separate experimental V2 runtime
- [docs/hooks.md](docs/hooks.md) — lifecycle hooks (lint:fix, session-end, compaction timeout guard, work tracking)
- [docs/image-previews.md](docs/image-previews.md) — fullscreen image previews: setting, gestures, galleries, terminal support, and the pi-tui patch
- [docs/mcp-e2e-testing.md](docs/mcp-e2e-testing.md) — MCP end-to-end testing approach (live creds, real preconditions)
- [docs/memory-extension.md](docs/memory-extension.md) · [docs/memory-residency.md](docs/memory-residency.md) — memory: LLM-extraction pipeline, disk-backed residency and display budget
- [docs/model-routing.md](docs/model-routing.md) — auto model routing
- [docs/permission-modes.md](docs/permission-modes.md) — built-in auto default, saving the chosen mode as the default for new sessions, startup precedence, the one-time upgrade from "default"
- [docs/permission-classifier.md](docs/permission-classifier.md) — what happens when the permission classifier fails: fail-closed policy, outage copy, circuit breaker
- [docs/read-only-bash-programs.md](docs/read-only-bash-programs.md) — which bash programs run without a prompt, their per-tool flag rules, and how to add one
- [docs/pii-redaction-tokens.md](docs/pii-redaction-tokens.md) — reversible redaction tokens (`redaction.renderMode: "tokens"`), vault lifetime, surface guarantee matrix
- [docs/pr-cost-reporting.md](docs/pr-cost-reporting.md) — PR cost reporting and its accuracy checks ([docs/work-attribution-accuracy.md](docs/work-attribution-accuracy.md))
- [docs/project-trust.md](docs/project-trust.md) — project-trust permission master switch and the `.kimchi/` folder contract
- [docs/response-language.md](docs/response-language.md) — reply-language rule and the `language` pin (`kimchi config set language`, `/language`)
- [docs/review-command.md](docs/review-command.md) — `/review`, manifests, headless protocol, and TUI/ACP/print coordination
- [docs/review-runner.md](docs/review-runner.md) — review worktrees and ordinary subagent execution
- [docs/review-panel.md](docs/review-panel.md) — panel selection, candidate checkpoints, reconciliation, and wrap-up
- [docs/review-orchestrator.md](docs/review-orchestrator.md) — continuous orchestrator lifecycle, setup, follow-ups, and recovery
- [docs/review-targets.md](docs/review-targets.md) — local target parsing/resolution, working-tree snapshots, and commentable-line anchors
- [docs/session-build-entry.md](docs/session-build-entry.md) — `kimchi_build` session entry: which harness build (version/commit/dirty) produced a session
- [docs/session-messages.md](docs/session-messages.md) — `list_agents` / `message_agent` to subagents and other local TUI sessions: routing, socket folder, delivery, permission-mode approval
- [docs/skills-autoload.md](docs/skills-autoload.md) — deterministic auto-load of advertised skills on declared `triggers.prompt` (extensions/keywords)
- [docs/remote-workspace.md](docs/remote-workspace.md) — `/remote-workspaces` (TUI only): no-wake listing, keys, states, create wizard, new-session clone rules, header promo and yolo text
- [docs/research/](docs/research/) — research notes (e.g. bash visibility)
- [docs/subagent-permissions.md](docs/subagent-permissions.md) — how a subagent's tool calls are permission-checked: main-session policy, classifier, approval in the main session, host pre-approvals
- [docs/subagents/](docs/subagents/) — built-in subagent personae (code-reviewer, research-assistant, test-writer)
- [docs/teleport.md](docs/teleport.md) — remote workspace commands (`/terminal`, `/sync`, `/ssh-config`)
- [docs/tui-wheel-scroll.md](docs/tui-wheel-scroll.md) — TUI wheel-scroll speed tuning
- [docs/web-fetch-egress.md](docs/web-fetch-egress.md) — web_fetch network policy: blocked address classes, `webFetch.allowPrivateNetworks` opt-in, DNS pinning, browser proxy, upstream proxy and `NO_PROXY`
- [docs/windows/](docs/windows/) — Windows platform notes
- [docs/work-attribution.md](docs/work-attribution.md) — proxying agent work to authored PRs (`--work`)

## Shared TUI components

Reusable TUI building blocks live in `src/components/` (`editor.ts`, `status-line.ts`, `logo.ts`, `tool-block.ts`, `modal-chrome.ts`), each with a co-located test. Follow this pattern:

- **Promotion, not creation** — start UI code feature-local (e.g. inside `src/extensions/<feature>/`) and move it to `src/components/` only when a second consumer arrives. No speculative shared abstractions.
- **Two shapes, kept distinct** — stateless paint helpers stay factory functions (e.g. `createModalChrome(theme, width)`); stateful behavior (scrolling, focus) stays a class or explicit state object. Never mix both in one module.
- **Theme is always passed in** — never rely on the module-global `theme` (undefined for extensions loaded through jiti).
- **Degenerate geometry is part of the contract** — clamp widths/heights to ≥1; never `" ".repeat(-1)`. Tiny-terminal cases belong in the co-located test.
- **Dependency direction is one-way** — features import from `src/components/`, never the reverse.

## Live harness checks

Use the bundled `kimchi-tmux` when developing or verifying harness commands, menus, and TUI workflows. Follow the skill for setup, controller usage, and cleanup.

## CLI arguments

- **Declare Kimchi-local flags in `src/cli-args.ts`:** add them to `CLI_OPTIONS` with `type`, `description`, and an optional `short` alias / `placeholder`. This catalog is the single source of truth for both the parser and help text.
- **Read parsed CLI args via `getParsedCliArgs()`:** do not scan `process.argv` by hand outside of `src/cli.ts` startup/bootstrap code, and do not stash CLI state on `process` globals. The cached parse is populated once (by `cli.ts`) after `@file` / resume-id normalization so downstream code sees the same argument list that upstream pi-mono receives.

## Testing expectations

- **Always add or update tests with behavior changes.** Bug fixes should include a regression test that fails before the fix; new features should cover the user-visible behavior they introduce. If a test is not practical, say why in the PR/commit notes.
- **Never depend on the wall clock in tests.** Pass an injectable clock (e.g. `now`) or pin time (`vi.useFakeTimers()` + `vi.setSystemTime(...)`); real clock reads are only acceptable for unique names or relative fixtures built from the same read.
- **Keep unit/integration tests close to the code** as `*.test.ts` beside the source file. Prefer focused tests that exercise the contract of the module or extension being changed.
- **Use TUI E2E tests for user workflows.** Put terminal-level scenarios under `tests/e2e/tui/*.test.ts` and run them with `pnpm run test:e2e:tui`.
- **Treat TUI E2E tests as human-designed behavioural specs.** They should describe important UX flows a user would recognize, not broad agent-generated coverage. Keep one clear workflow per test, name it by the behavior, and assert on user-visible terminal text/state.
- **Structure TUI tests through the shared fixture.** Use `runKimchiSession`, deterministic fake OpenAI responses, isolated temp `HOME`/workdir, and trace steps for meaningful checkpoints. Avoid brittle ANSI/snapshot assertions unless the rendering itself is the behavior under test.
- **Known product bugs can use `test.fail`.** Add a short comment naming the bug/repro. When the underlying issue is fixed, the unexpected pass is the signal to remove `test.fail`.
- **Quarantine only for unstable tests.** Use `tests/e2e/tui/skip-list.js` with a specific reason and remove the entry as soon as the instability is fixed.
- **Label MCP-flow PRs with `mcp-e2e-live`.** When a change touches MCP or OAuth behaviour (adapter patches, `src/extensions/mcp/`, callback/auth flows, MCP e2e fixtures), add the `mcp-e2e-live` label to the PR — it runs the credentialed `MCP live` / `lifecycle` job, which proves expired Google tokens renew silently against real providers with a dedicated test account. Add the label before the final round of review, not on the first push: every run consumes the test account's credential.
- **Don't hand-write common dependency mocks in tests.** Avoid creating `ExtensionContext` (`ctx`) or `ExtensionAPI` (`pi`) mocks inline inside a test file. Use shared mocks (e.g. under `src/extensions/__mocks__/**` for unit tests) when they exist, and add new ones there if several tests need the same dependency. Don't copy-paste partial mocks across tests.

## Dual-surface parity (TUI ↔ ACP)

The harness ships two user-facing surfaces: the interactive TUI (upstream `InteractiveMode` from `@earendil-works/pi-coding-agent`, patched at runtime via `src/cli.ts` + `src/extensions/`) and the ACP server (`src/modes/acp/`, JSON-RPC/IDE integration), each with its own e2e suite (`pnpm run test:e2e:tui` / `pnpm run test:e2e:acp`). Most harness changes must work on both surfaces — forgetting the ACP side is a recurring source of drift and follow-up `fix(acp):` PRs.

**Whenever you change the harness, check whether ACP needs a parallel change — before you consider the task done.** A change is ACP-relevant until proven otherwise if it touches:

- slash commands or the available-commands palette
- tool-call presentation: `title`/`name`/`kind`, `rawInput`/`rawOutput`, status transitions, locations
- tool and turn lifecycle: a turn's beginning and end, backgrounded calls, run boundaries, cancel handling, agent-initiated turns or wakes, idle-key work
- permission/approval prompts, elicitation dialogs, or project-trust decisions
- checkpoints, replay, `session/load`, or anything that attaches to historical entries on reload
- context content: system-prompt assembly, `sendMessage`/`sendCustomMessage` projections, compaction and its updates
- artifacts and artifact links
- todos and plan updates
- usage/progress reporting (`usage_update`, context-window display, cost)
- model selection/routing and advertised model lists
- session listing, resume, modes, config options, or visibility
- skills (discovery, reload, advertised skill commands)
- streamed text the user sees: steering, `<done>`/recovery markers, status output
- MCP servers, probing, or OAuth flows
- image/content forwarding, or any new content-block type
- any behavior whose effects could reach an ACP client, by whatever path the current implementation happens to use (walk the surface checklist in [docs/acp-compat.md](docs/acp-compat.md) rule 3)

This list codifies past incidents, not a boundary: feature categories keep being added, and the ACP surface cannot be enumerated in advance. The rule that generalizes: **if a client could observe an effect, the change is ACP-relevant, and the change — not the client — decides what a client that cannot represent that behavior gets.** A fallback, an opt-in gate, or a deliberate no-op are all fine answers; a client silently degrading, misrendering, or idling because nobody made the call is not.

If the change is ACP-relevant:

- Mirror the behavior for ACP. Prefer putting shared logic in `src/extensions/` / `src/shared/` and keep `src/modes/*` as thin adapters over it — don't duplicate logic per surface.
- Add or update the matching ACP e2e test alongside the TUI one (see Testing expectations), or explain in the PR why ACP coverage isn't practical.
- Run `pnpm run test:e2e:acp` when the change crosses the ACP boundary.

If the change is genuinely TUI-only, say so explicitly in the PR summary. A silent skip is the failure mode this rule exists to catch.

Parity answers "does the feature exist on both surfaces a client already sees?". The adjacent question — "does a client that opted into nothing see anything change?" — is wire compatibility, in the [ACP wire compatibility](#acp-wire-compatibility) section below. A perfectly mirrored feature can still break the second one; check both.

## ACP wire compatibility

Agent-side changes must not leak onto the ACP wire in ways plain clients never opted into — the rules are [docs/acp-compat.md](docs/acp-compat.md); read it before touching anything visible on the wire. The leaks almost never start in the ACP server itself: the path runs `src/extensions/**` → pi events → ACP notifications, so a feature that never touches `src/modes/acp/` can still change what a client sees (the original incidents were extension-side wakes and message projections). Extension-only PRs are not exempt.

- **Review rule:** a PR touching `src/modes/acp/**`, any pi-event→ACP-notification path, or any extension behavior with a wire side effect must state in its body: *what does a client that opts into nothing see change in the main turn, between turns, and on replay?* Answer "nothing", or name the opt-in gate (`clientCapabilities._meta` key echoed at initialize).
- **Verification stance:** the ACP e2e suite proves serialization, not survival under partial-view clients (the reference client accepts anything). Current verification is the [acp-compat](docs/acp-compat.md) checklist + `pnpm run check:acp-wire` + review. For anything touching turn lifecycle, a manual smoke run against a real client is recommended (not gateable yet); a real smoke lane is separate future work.

## Code clean-up checklist

AI agents often introduce a few recurring issues (likely picked up from existing code patterns). Before finishing a PR, review the diff for these and clean them up:

- **Duplicating Pi types** — creating a new local type when `@earendil-works/pi-coding-agent` already exports one.  
  **Fix:** import the existing type from the Pi library.

- **Inline dynamic type imports** — using `import(...).Type` in the middle of a file.  
  **Fix:** import the type normally at the top of the file. This pattern is usually a hallucination.

- **Unnecessary casts** — adding `as` casts where TypeScript already has enough information.  
  **Fix:** remove the cast. If the cast was hiding a real mismatch, fix the root cause instead (e.g., correct the props, or use `Pick<Type, 'prop'>`).

- **Barrel exports from unrelated files** — re-exporting code or types through a file that doesn't own them.  
  **Fix:** update call sites to import directly from the source module.

- **Defensive optional chaining** — writing `pi?.getFlag?.(...)` when `pi` is known to exist.  
  **Fix:** only optional-chain when the value can actually be missing. Don't add dead production code to compensate for weak test mocks—improve the mocks instead.

- **Hand-rolled notify guards** — writing `if (ctx.hasUI) ctx.ui.notify(msg, sev) else console.error(msg)` inline.  
  **Fix:** use `notifyUser(ctx, msg, sev)` from `src/utils/notify-user.ts` — it carries the severity-matched headless fallback (`error→console.error`, `warning→console.warn`, `info→console.log`). For UI-only notifications (no headless fallback wanted), guard `ctx.ui.notify` directly — that is a different, deliberate contract.

When you spot these, clean them up before the final PR review.

## Documentation directory

- `.kimchi/docs/` → Transient AI working files — git-ignored, do NOT commit
- `/docs/` → Permanent project documentation — commit here

## PR labeling

A CI job auto-labels PRs based on the PR template checklist. If you create a PR directly via `gh pr create`, assign the correct label(s) explicitly:

| Type of Change       | Label             |
| -------------------- | ----------------- |
| Bug fix              | `bug`             |
| New feature          | `new feature`     |
| Breaking change      | `breaking change` |
| Documentation update | `documentation`   |

Example: `gh pr create --label "bug" ...`

## Before adding features

Before adding a new capability, check whether it already exists upstream
or in a sibling package. This repo extends `@earendil-works/pi-coding-agent`
(pi-mono), so re-implementing upstream features creates maintenance debt
and divergence.

Use the checklist below **during the Explore/Research/Plan phases** of your
orchestration workflow. It does not replace your main orchestration
pipeline; it replaces the normal Explore/Research/Plan content for
feature-work sessions.

### Frame the capability

1. **State the capability in one sentence.** What does the user actually
   need? (e.g. "read pasted images from the clipboard", not "add a
   clipboard extension".) This sentence is the search term every
   subsequent investigation uses.

### Investigate upstream options

The following lookups are **independent** — none of them depends on the
others' results. Run them concurrently, not serially:

- If you can do them yourself in a single turn, batch the tool calls
  (one `grep`, one `web_fetch`/`web_search`, one issues lookup) in the
  same response.
- If they warrant delegation (large codebase scan, deep registry
  triage), spawn up to 3 parallel subagents — one per step — per the
  delegation rules in your system prompt. Do NOT spawn them serially.
- Do NOT short-circuit the investigation when one step returns a hit.
  All three results feed into the decision; partial information leads
  to wrong layer choices (e.g. picking "reimpl" because B1 was empty,
  without knowing B2 found a sibling package).

**1. Search upstream source you already depend on.** The pinned pi-mono
version is the source of truth for what your harness actually runs
against:

```bash
grep -r "<concept>" node_modules/@earendil-works/pi-coding-agent/dist
```

Also check exported utilities, the `Extension` interface, and existing
hooks (`onPasteImage`, `onSubmit` transforms, etc.).

**2. Check the pi.dev package registry.** Scan https://pi.dev/packages
for sibling packages — especially under the `@earendil-works/*` scope.
~60 seconds, names and one-line descriptions only. Goal: eliminate "I
didn't know that package existed." Do NOT deep-read READMEs at this
stage.

**3. Check upstream issues/PRs/discussions** for the capability. It may
be in flight, recently merged, or explicitly rejected with a reason.

## Decide the implementation layer

Once you've confirmed a capability involves upstream behaviour, choose the
integration layer. Stop at the FIRST layer that fits. Do not "upgrade" to a
heavier layer because it feels cleaner:

- **Re-export** — upstream is fine as-is.
- **Adapter / decorator** — wrap upstream, add pre/post-processing.
- **Extension hook** — register against an upstream callback API.
- **Patch** (`patches/*.patch`) — upstream needs a behavioural change;
  MUST be paired with a tracking issue and an upstream PR plan.
- **From-scratch reimplementation** — last resort, only for genuinely
  product-specific code (CastAI auth, branding, custom telemetry).

**If from-scratch:** justify in the PR/commit description why the
investigation came up empty. If you find yourself duplicating ≥50% of an
upstream file, STOP and ask the user whether to upstream the fix
instead.

### Patches are debt

Every file in `patches/` must have a header comment naming the upstream
tracking issue/PR and the removal criteria. Patches are temporary by
definition — they expire when upstream merges or when the need
disappears.
