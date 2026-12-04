# Pi upgrades: flow, gates, evidence

How kimchi moves to a new Pi (`@earendil-works/pi-*`) release and proves nothing broke, so an
upgrade PR can be merged with confidence and upgrades can become a continuous, mostly automated
habit instead of a quarterly fire drill.

The tooling lives in `scripts/pi-upgrade/` (`pnpm pi-upgrade …`, `pnpm pi-upgrade:live …`).
`pnpm pi-upgrade settle` prints the version to move to: the newest one that went two days without
another release, so a fix release right after a version moves the target to the fix. A later fix
still inside its own quiet window leaves the preceding settled version eligible; any selected
version may receive a patch later. Starting a session from it automatically is a separate stage;
this document starts with the target in hand.

## Why upgrades break

Four independent failure classes, each caught by a different gate:

| Class | Example | Caught by |
| --- | --- | --- |
| **Patches rot.** kimchi patches Pi's `dist/` (`patches/*.patch`); upstream moves code. | 1.6 moved Markdown's per-line loop into a cached `renderBlock()`. | `bump` + typecheck + suites |
| **Silent behaviour changes.** Upstream changes a default or contract; nothing fails to compile. | 1.6 changed `cacheWarming` to `idle` (extra billed requests between runs); 0.85.1's `setModel()` started persisting; 1.4 made extension dialogs a stack. | `surface` gate + `changelog` gate + live A/B |
| **A hand-reworked patch loses untested behaviour.** The new hunk compiles and covered examples pass, but an old code path disappears. | 1.6 rebuilt JSON-encoded tool-argument coercion for top-level properties but lost nested `allOf`, unions, `additionalProperties` and tuples. | `parity` suite + before/after evidence + final review |
| **New upstream features that must stay off.** A feature that duplicates or conflicts with a kimchi one. | 1.3's built-in MCP vs `pi-mcp-adapter`; 1.6's `pi auth login` bypassing `kimchi login`. | `surface` gate (forces a decision + enforcement test) |

On top of that, a real user upgrades *mid-session*: their session files, config, MCP servers and
skills were written by the previous release. That is what the continuity check exercises.

## The flow

```mermaid
flowchart TD
  T[target version] --> S[surface: diff Pi's user-visible surface vs surface.lock.json]
  T --> C[changelog: announced changes since the reviewed version]
  C -->|every entry decided| E
  T --> H[hooks: Pi members kimchi patches at runtime, locked vs target]
  H -->|every changed member decided| E
  T --> B[bump: move pins, rebase patches exact → fuzz]
  B -->|conflicts .rej| A[coding agent resolves hunks, ports kimchi code]
  A --> R[regen: rebuild patches from work dirs]
  B -->|clean| I
  R --> I[pnpm install + typecheck]
  S -->|undecided change| D[decide: adopt / disable / defer / ignore<br/>disable / ignore ⇒ enforcement test]
  D --> S
  I --> V[verify: deterministic suites + REWORKED behaviour parity]
  V --> L[live: MCP matrix probe · real-model A/B · upgrade continuity]
  L --> K[lock: move the reviewed surface to target]
  K --> F[final review: reviewer skill on whole PR diff vs master]
  F -->|findings resolved; reviewed HEAD recorded| E[evidence.md → upgrade PR body]
  S -->|every change decided| E
```

| # | Step | Command | Kind | Gate |
| --- | --- | --- | --- | --- |
| 1 | Surface | `pnpm pi-upgrade surface --target X` | deterministic | every added/changed item has a decision in `surface-policy.json`; `disable` and `ignore` need an existing `enforcedBy` test |
| 1b | Changelog | `pnpm pi-upgrade changelog --target X` | deterministic | every relevant entry has a decision in `changelog-policy.json`; `affects` needs an existing `provenBy` test |
| 1c | Hooks | `pnpm pi-upgrade hooks --target X` | deterministic | every changed or missing member has a decision in `hooks-policy.json`; the scan can follow every prototype |
| 2 | Bump | `pnpm pi-upgrade bump --target X` | deterministic | — (exit 3 = conflicts to resolve) |
| 3 | Rework | coding agent (kimchi / Claude) in the cloud session | AI | typecheck clean; every REWORKED entry names a parity case or a reasoned exemption |
| 4 | Regen | `pnpm pi-upgrade regen` | deterministic | refuses while `.rej` remain |
| 5 | Verify | `pnpm pi-upgrade verify --label candidate --baseline-repo ../base` (+ `--label baseline` on master) | deterministic | no *new* failures vs baseline; no unexplained parity differences |
| 6 | Live | `pnpm pi-upgrade:live all --release latest --candidate dist/bin/kimchi` | real model + real MCP | no regression, continuity pass |
| 7 | Lock | `pnpm pi-upgrade lock` | deterministic | — (reviewed surface moves to X) |
| 8 | Final review | run the `reviewer` skill on the whole PR diff against master, then `pnpm pi-upgrade review --commit "$(git rev-parse HEAD)"` | AI + deterministic evidence | findings resolved; evidence says `reviewed at <commit>`, not missing or stale |
| 9 | Evidence | `pnpm pi-upgrade evidence --target X` | deterministic | exits 1 when a gate fails or was not run, a full suite is missing, review is missing/stale, or results are stale (PR body) |

Steps exchange JSON in `.kimchi/pi-upgrade/run-<target>/`, so any step can be re-run alone and a
failed run keeps everything it produced.

### 1. Surface gate

`scripts/pi-upgrade/surface.ts` inventories what a Pi release exposes to kimchi users without a
line of kimchi code changing: built-in extensions, slash commands, CLI subcommands and flags,
settings (type + default + enum, from Pi's settings JSON schema), env vars Pi reads (coding agent,
pi-ai, pi-tui), built-in tools, extension events and `ExtensionAPI` methods, keybinding actions.

`surface.lock.json` is the inventory of the currently pinned version — the surface that has been
reviewed. The gate diffs the target against it; each added or changed item needs an entry in
`surface-policy.json`:

| Decision | Meaning | Requirement |
| --- | --- | --- |
| `adopt` | ship it to users as-is | a reason |
| `disable` | keep it off; adopting it is separate work | a reason **and** `enforcedBy`: an existing test that proves it stays off |
| `defer` | off for now, revisit with a tracking issue | a reason |
| `ignore` | not reachable in kimchi: nothing kimchi runs reads or registers it | a reason **and** `enforcedBy`: an existing test that proves it is unreachable |

This is the mechanism for "an upgrade must not switch on built-in MCP": a new built-in
extension, a changed default or a new subcommand cannot ship without someone writing down why,
and a `disable` or `ignore` cannot ship without a test. For both decisions, the gate checks only
that the `enforcedBy` test file exists; a reviewer judges whether the test actually proves the
decision. The lock moves to the new version in the upgrade PR (`pnpm pi-upgrade lock`), so the
next upgrade only reviews what is new since.

Disabling a Pi built-in does not make what it reads unreachable when kimchi re-registers the same
code. For example, `src/extensions/codemode/guidance.ts` calls Pi's `createCodemodeExtension()`,
so codemode's environment variables remain reachable even when Pi's built-in is disabled.

A decision covers the change it was made for. `since` is the target version it was made for: an
added item needs one after the locked version and up to the target, a changed item one for exactly
this target. A setting whose default moves again is decided again.

### 1b. Changelog gate

An inventory cannot see behaviour. Pi announces it: 1.4's changelog lists the dialog stack under
*Fixed*, 1.6's lists cached `render()` arrays under *Breaking Changes*; both broke kimchi in the 1.6
upgrade. `changelog` reads the target package's `CHANGELOG.md` and takes every entry after the
locked version: *Breaking Changes* and *Removed* always, *Changed* and *Fixed* when they mention the
extension API or the TUI. Each needs an entry in `changelog-policy.json`, keyed by the printed id
(`<version>:<hash>`):

| Decision | Meaning | Requirement |
| --- | --- | --- |
| `affects` | kimchi depends on the changed behaviour | a reason **and** `provenBy`: an existing test that exercises it |
| `no-impact` | kimchi does not depend on it | a reason |

Run it before `lock`: the locked version is where the range starts.

### 1c. Hooks gate

kimchi patches methods of Pi's classes at runtime (`Container.prototype.render = …`). These compile
whatever Pi does underneath: the 1.6 `/resume` crash was a render hook. `hooks` reads the patched
members out of `src/` with the TypeScript parser and compares each one's source and declared type,
inherited members included, between the locked and the target version of the unpatched packages.
A changed or missing member needs an entry in `hooks-policy.json`, keyed `Class.member`, with the
changelog gate's decisions and `since` set to this target. Comparison ignores comments and layout
but is otherwise deliberately textual: a parameter-only rename is reported as `changed` and needs
a human decision rather than being normalized away. A class absent from the pinned package is
reported as an `unknown` hook problem instead of aborting the gate.

A prototype the scan cannot follow (a table, a function in another file) fails the gate until its
members are listed in `hooks-extra.json`; an entry that is no longer needed fails too.

Not covered: private members reached through an instance (`session._retryAttempt`), and helpers
the patched member calls. The suites remain the check for those.

### 2–4. Bump, rework, regen

`bump` rewrites the Pi pins in `package.json` and `pnpm-workspace.yaml`, then rebases each
`patches/@earendil-works__*` file onto the target's pristine package: `git apply` first, then
`patch --fuzz=3` (context drift absorbed automatically), and leaves true conflicts as `.rej`
files in `.kimchi/pi-upgrade/run-<target>/rebase/<pkg>/`, a git repo of the target package.
Maintenance headers (Changes / Tracking / Removal) are preserved.

The coding agent then works through the `.rej` list in those work dirs (each is a normal git
repo, so `git diff` shows the rebased state), fixes kimchi code until typecheck passes, records
every PORTED / REWORKED / DROPPED decision in `patches/CHANGELOG.md`, and runs `regen`. Patches
for non-Pi packages (e.g. `pi-mcp-adapter`) change only through `pnpm patch` / `patch-commit`.

Fuzz can land a hunk in the wrong place without failing: the agent syntax-checks every patched
file. Suites alone are not enough for a hand-reworked hunk: each target `REWORKED` bullet must
also carry an indented annotation naming the case that exercises its before/after behaviour:

```markdown
- **REWORKED — JSON-encoded tool arguments.** Rebuilt the coercion walker.
  Parity: `validate-tool-arguments`
```

Use comma-separated backtick names when more than one case applies. If no value-bearing exported
function can represent the behaviour, write `Parity: none — <reason>` instead. The tooling requires
the reason; the final reviewer judges whether the exemption is credible. A missing annotation,
unknown case name, or empty exemption fails the `parity` suite.

### 5. Deterministic suites

`verify` runs `install, lint, typecheck, parity, unit, pi-upgrade, proxy-helper, binary, smoke,
acp-wire` by default; `--suites full` adds the ACP, MCP and TUI e2e suites. **An upgrade PR needs `full`**
(the e2e passes can run separately, e.g. `--label candidate-e2e --suites e2e-acp,e2e-mcp-acp,e2e-mcp,e2e-tui`;
`evidence` merges every `verify-candidate*` pass). Run the same suites once on master with
`--label baseline` / `baseline-e2e`: failures that already happen on master in that environment
(sandbox networking, missing sudo, IPv6 loopback for OAuth callbacks) are reported as
*pre-existing* and only failures new on the candidate count.

#### REWORKED behaviour parity

Parity cases live in `scripts/pi-upgrade/parity/`. Each input names its tool and parameters schema
and the arguments to pass. The candidate run imports the same exported Pi function from its own
`node_modules` **and** from `--baseline-repo <master-worktree>/node_modules`, clones the inputs, and
records both results in `verify-<label>.json`. Master therefore does not need a checkout of the new
tooling before this mechanism merges. For a parity-only run:

```bash
pnpm pi-upgrade verify --suites parity --label candidate --target 1.6.0 --baseline-repo ../base
```

An outcome is either a JSON value or an error. Error class and the first message line are retained
for diagnosis, but comparison uses only outcome kind and value, so wording-only changes do not
become regressions. `evidence` renders every difference in **REWORKED behaviour parity** with both
outputs. An unexplained difference fails the gate; an intentional one needs an exact target, case,
and input decision with a reason in `scripts/pi-upgrade/parity-policy.json`:

```json
{
  "allowDifferences": [
    {
      "target": "1.6.0",
      "case": "validate-tool-arguments",
      "input": "all-of",
      "reason": "Why the new before/after behaviour is intended"
    }
  ]
}
```

The initial `validate-tool-arguments` cases cover plain properties, `anyOf`, `oneOf`, `allOf`,
`additionalProperties`, tuple `items`, local `$ref`, `patternProperties`, and a string-accepting
union. This is the 1.6 incident: upstream 1.5 deleted the recursive `coerceWithJsonSchema` walker,
and the rework rebuilt the tested top-level property case but silently lost nested JSON decoding.
The suites and live A/B stayed green because they did not compare the old and new exported function
on the same structural schemas. Parity makes those missing behaviours visible as values or errors.

Why `full` is not optional: in the 1.6 upgrade, typecheck, unit, smoke and the whole live check
passed while the TUI crashed on `/resume` (a kimchi render hook mutated pi-tui 1.6's cached
render array — reached through an `any`-typed prototype, so invisible to the type checker, and
print-mode live runs never render the TUI). Only the `mcp-stdio` TUI e2e caught it.

`verify` and the live checks record what they tested: commit, content (uncommitted files included)
and the merge base with `origin/master`. `evidence` compares that with the branch and fails when
tested files changed, the branch moved to another master base, the baseline ran on a commit other
than that base, or a `full` suite has no candidate result. Docs, `*.md` and `scripts/pi-upgrade/`
may change afterwards. It also shows how far master is ahead. The 1.6 branch was built on Nov 21
master; the subagent prompt that Pi's dialog stack broke landed on master on Nov 24 (#1818), so no
run before the rebase could have failed. Rebase, then verify again.

### 6. Live checks

`scripts/pi-upgrade/live/` runs the **released** kimchi (downloaded from GitHub releases) and the
**candidate** (`dist/bin/kimchi`) side by side, each in a throwaway HOME, against a real model
(`kimchi-dev/kimi-k3.1-pro` by default, `KIMCHI_API_KEY` required) and a real MCP matrix.

**MCP matrix** (`live/mcp-matrix.ts`, every server pinned):

| Server | Implementation | Transport | Why |
| --- | --- | --- | --- |
| `everything_v1` | server-everything 2025.11.25, TS SDK **1.x** | stdio | the SDK generation most deployed servers still run |
| `everything_v2` | server-everything 2.3.1, TS SDK **2.x** | streamable HTTP | current SDK + HTTP sessions |
| `memory` | server-memory 2.2.1 | stdio | stateful: state must survive the binary swap |
| `filesystem` | server-filesystem 2.4.0 | stdio | most-installed reference server |
| `tickets_py1` | `fixtures/mcp/ticket_server.py` on Python SDK **1.30** (`FastMCP`) | stdio | second SDK implementation, v1 |
| `tickets_py2` | same file on Python SDK **2.3** (`MCPServer`) | streamable HTTP | Python v2 + HTTP |
| `deepwiki` | mcp.deepwiki.com | remote HTTP | real third party (reported, never gating) |

Three checks:

1. **Probe** (`kimchi mcp probe --json --call …`, no model): every server must connect, list
   tools and answer one call on both builds, with an identical tool inventory and schema hash.
   Catches transport, handshake, schema-translation and adapter regressions deterministically.
2. **Scenario A/B** (`live/scenarios.ts`): terminal-bench-style tasks in a small fixture project,
   graded by deterministic checkers that read produced files and the session JSONL — never the
   model's prose. Unforgeable values prove tools/skills ran: ticket codes are an HMAC only the
   ticket server knows; the changelog tag exists only in a skill.

   | Scenario | Proves |
   | --- | --- |
   | `code-fix` | core loop: run tests, read/edit/bash, fix two bugs without touching tests |
   | `skill-model-invoked` | user skill discovery + `skill_view` + instructions followed |
   | `skill-autoload-mcp-py1-stdio` | `triggers.prompt` auto-load + Python SDK 1.x stdio call |
   | `mcp-py2-http` | Python SDK 2.x streamable HTTP; result reaches the model |
   | `mcp-ts-sdk1-and-sdk2` | TS SDK 1.x stdio and 2.x HTTP in one turn |
   | `mcp-memory-stateful` | a stateful server's store is mutated through kimchi |

   Models are nondeterministic: each scenario gets up to 2 attempts per build. A **regression**
   is "passes on release, fails every candidate attempt"; both-fail is reported, not blamed.
3. **Upgrade continuity** (`live/continuity.ts`), one HOME for the whole story:
   - *release* starts a session: fixes code, stores a nonce in the memory MCP server, uses a skill,
     and is told a codeword that is never written anywhere but the conversation;
   - the binary is swapped and the *candidate* resumes that exact session file (`--session`):
     it must recall the codeword (history carried across builds), read the nonce back through MCP
     (the server reconnects after the upgrade), auto-load a skill, call an HTTP MCP server, append
     to the same file (same session id, both builds recorded in `kimchi_build` entries), with no
     assistant errors and `-builtin:mcp` still in settings;
   - the candidate's **interactive TUI** opens the same session and `/resume`s it in place (pty,
     no model call): it must render the transcript without crashing and without decoration
     glitches. Print-mode runs never render the TUI; this step catches the 1.6 resume bug
     (`❯  ❯`, then a width crash) that every print-mode check missed;
   - *rollback probe* (reported, not gating): the release resumes the session the candidate wrote
     — what a user does when they reinstall the previous version after a bad upgrade.

   Config files are snapshotted around each step; any rewrite the new Pi makes to `settings.json`,
   `config.json`, `mcp.json`, `models.json` (auth.json: hash only) shows up as a diff in the evidence.

Harness validation: an A/A run (release vs itself) must pass every check — it measures checker
correctness and model flakiness before a real candidate is judged. The first A/A run caught a
checker bug (the adapter's `mcp` proxy names tools `<server>_<tool>`), not a product bug.

### 7–9. Lock, final review, and evidence

After `lock`, run the `reviewer` skill on the **whole PR diff against master** and work through its
findings. This is a required merge step, not a note that tests passed. If findings change code,
rerun the affected checks and review the new whole diff. Once the reviewed HEAD is final, record it
with `pnpm pi-upgrade review --commit "$(git rev-parse HEAD)"`.

The command writes `review.json` with the reviewed commit and the same source stamp used by `verify`
and live checks. Evidence shows `reviewed at <full-commit>` only for that exact unchanged tree. A
later commit, a changed master base, or an uncommitted code edit makes it `stale`; no record means
`not reviewed`. Both states fail evidence. Generate evidence after recording the review and make no
further commits without reviewing and recording the new HEAD.

`evidence` aggregates every step into `evidence.md`, which is the PR body: gate table, surface
decisions, patch rebase table, suites vs baseline, parity differences and decisions, final-review
state, MCP matrix, A/B verdicts with token usage, continuity checks and config diffs, plus the
manual checklist below. A step that did not run is shown as "not run" rather than omitted. The PR
needs a passing parity gate and a fresh `reviewed at <commit>` result before merge.

## Running it in a cloud session

```bash
pnpm install
git fetch origin
pnpm pi-upgrade surface --target 1.6.0      # what is new upstream; decide in surface-policy.json
pnpm pi-upgrade changelog --target 1.6.0    # what upstream announced; decide in changelog-policy.json
pnpm pi-upgrade bump --target 1.6.0         # pins + mechanical patch rebase
# resolve .kimchi/pi-upgrade/run-1.6.0/rebase/*/**/*.rej, fix kimchi code, then:
pnpm pi-upgrade regen --target 1.6.0
pnpm install --no-frozen-lockfile && pnpm run typecheck
(git worktree add ../base "$(git merge-base HEAD origin/master)" && cd ../base && pnpm install)
pnpm pi-upgrade verify --label candidate --suites full --baseline-repo ../base
(cd ../base && node scripts/pi-upgrade/upgrade.ts verify --label baseline --suites full \
  --baseline-repo "$PWD" --out "$OLDPWD/.kimchi/pi-upgrade/run-1.6.0")
KIMCHI_API_KEY=… pnpm pi-upgrade:live all --release latest --candidate dist/bin/kimchi \
  --out .kimchi/pi-upgrade/run-1.6.0/live
pnpm pi-upgrade lock
# Run the reviewer skill on the whole PR diff against master and resolve its findings first.
pnpm pi-upgrade review --commit "$(git rev-parse HEAD)"
pnpm pi-upgrade evidence --target 1.6.0     # → .kimchi/pi-upgrade/run-1.6.0/evidence.md
```

Environment needs: Node 22+, pnpm, Go (proxy-helper), Bun (binary), `uv` (Python MCP SDKs),
npm registry and PyPI, github.com release downloads, the model gateway, and `mcp.deepwiki.com`
(optional). A live run costs roughly 150–250k input tokens.

## Run it as a workflow

`scripts/pi-upgrade/pi-upgrade.workflow.ts` runs the same documented flow as a kimchi workflow
(`@kimchi-dev/kimchi-workflows`): every deterministic step calls the existing command above and
adds no logic of its own; the only model calls are the two agent steps (drafting gate decisions,
reworking patch conflicts), and their output is checked in code, never trusted. Run it **headless**
with plain `-p` — with `--mode json` the command string goes to the model as text. Its synchronous
commands block the event loop, so do not run it from an interactive session. Run only one upgrade
workflow per checkout at a time; concurrent runs would share pins, patches, gate output and drafts.

```bash
PI_UPGRADE_TARGET=1.7.0 PI_UPGRADE_BASELINE_REPO=../base \
  kimchi -p "/workflow run scripts/pi-upgrade/pi-upgrade.workflow.ts" --model kimchi-dev/glm-5.3
# or, without PI_UPGRADE_TARGET: the target comes from `settle`; none ready → "nothing to do"
```

Deterministic commands run through `node` from `PATH`, never through the kimchi executable itself.
Set `PI_UPGRADE_NODE` to use a different Node binary (for example, an absolute path). The workflow
checks `<node> --version` once at startup and fails immediately unless it reports Node 22 or newer.

`PI_UPGRADE_BASELINE_REPO` is the path to an existing master checkout with dependencies installed.
It is required whenever a target is selected because the full verification suites include parity;
the workflow fails during `settle`, before any gate or upgrade command, when it is missing. The
workflow passes this checkout to `verify --baseline-repo`; it does not create a worktree, install
the baseline, or run the baseline suites itself.

The run blocks at the `approve` step (crashed, resumable): it prints the drafted decisions and
waits for a person. Accept drafts by setting `"approved": true` on them in
`.kimchi/pi-upgrade/run-<target>/decisions.json`, then continue:

```bash
kimchi -p "/workflow resume <run-id>" --model kimchi-dev/glm-5.3
```

`decisions.json` records the run id. Resuming keeps that id and the approvals; starting another run
against the same target directory keeps the draft text but resets every approval and says which
run's approvals were reset, so they must be reviewed again. The approval listing also names
undecided items that have no draft.

Only approved drafts are written to the policy files, after revalidation against the current gate
content rather than the stored `valid` flag; one bad approved draft fails the apply step before any
policy file is written. The gates then re-run, and anything still undecided comes back as a new
drafting round and blocks again — a draft you have not approved yet is kept exactly as you last saw
it, never redrafted. To decide items manually instead, write them into the policy files, delete
`decisions.json`, and resume — the gates pick the entries up.

A proof test named by `enforcedBy` or `provenBy` must already exist in git HEAD before drafting;
an agent cannot create a new untracked test to justify its own decision. Before drafting, the
workflow snapshots `decisions.json`, the three policy files and `hooks-extra.json`; before rework
it also snapshots `scripts/pi-upgrade/**`. If an agent changes one, the run fails and lists every
changed file. The pre-agent snapshot is persisted in the step result, so resuming does not
misattribute a person's later edits to the agent. These checks detect accidental edits; they do
**not** contain a hostile agent, whose background permissions are not a security boundary.

After `bump`, one rework loop drives the conflicts to zero: each round sends
the agent the unresolved leftovers — rejected hunks (`.rej`) and `.missing.patch` markers, which
hold a patch section whose target file the new Pi removed or moved (move the change to where the
code now lives, or drop it with a recorded reason, then delete the marker) — and the tail of a
failing typecheck; the round then regenerates the patches, reinstalls, and typechecks against the
**new** Pi, so a clean bump with a kimchi type error recovers instead of ending the run. A failing
typecheck loops back to the agent; a failing regen or install fails the run. A finished bump is
recorded in `bump.json` and never re-run — a re-run would wipe hand-resolved work in `rebase/`.
The marker is honoured only while the pins equal its target; otherwise the run fails and names the
marker to delete. The final message lists the conflicted files from `bump.json` for a person to
check, because deleting a `.rej` or `.missing.patch` marker is not itself evidence of a correct
resolution. Every `REWORKED` entry must also carry `Parity: <case>` naming the case that proves
its before/after behaviour, or `Parity: none — <reason>` with a credible exemption; the parity
suite rejects missing annotations, unknown cases, and empty reasons.

`verify` accepts a failing suite (exit 1) and `live` accepts a failed live gate: evidence decides
which failures are new. An uncaught exception in either command exits 2 instead. Each gate deletes
its old result before running; `verify` deletes only `verify-candidate.json` (baseline files stay),
and `live` deletes `live/live.json`. Exit 1 is accepted only when the command wrote the new result,
so a crash cannot be mistaken for an ordinary gate failure by reusing stale JSON. The workflow
never runs the **master baseline** — put
`verify-baseline*.json` in the run dir yourself (same suites, `--label baseline`, from a master
checkout of the merge base); without it every failing suite counts as new, and `verify` says so in
its run log. These baseline suite results are separate from the package root supplied through
`PI_UPGRADE_BASELINE_REPO`, which parity uses for its before/after comparison.

The workflow never runs the reviewer itself. After the first `evidence`, its final message leaves
the closing review explicitly still to do: run the `reviewer` skill on the whole diff against master
and resolve its findings, record the final HEAD with `pnpm pi-upgrade review --commit <sha>`, then
run `pnpm pi-upgrade evidence --target <target>` again so the evidence includes that review. The
workflow never commits, pushes, or opens a PR; a failed evidence gate (or any other failing step)
ends the run as failed, resumable from the last completed step.

Why approval is by file: a workflow questionnaire blocks a run, but a **headless process cannot
answer it** — verified with real processes: a fresh `kimchi -p "/workflow resume <run-id>"` exits
silently with the run still blocked; answers need an interactive session (TUI dialogs or RPC
elicitation). Approval by file works either way. Crash-resume granularity is the root-level node,
which is why `approve` is one: resuming re-runs only `approve`, never the gates or the drafting.

Two limits of the current binaries: the workflow's agent steps with an `output` run as isolated
background subprocesses and need the no-final-answer guard fix for a final `workflow_submit_result`
(getkimchi/kimchi#1964) — without it every `draft-*` step fails with exit 3; and the `/workflow`
loader type-checks the workflow's whole import graph with `noUncheckedIndexedAccess`, which is why
the imported gate scripts satisfy it.

## Manual checks still required

Not automated yet; the evidence lists them as a checklist:

- interactive TUI look (fullscreen and regular), beyond what TUI e2e asserts;
- one turn + resume in a real ACP client (IntelliJ or Zed) — the ACP e2e client accepts anything;
- `kimchi login` / SSO and the model picker;
- MCP OAuth renewal (`mcp-e2e-live` label: credentialed CI job);
- one short ferment / ferment-v2 run.

## Maintaining it

- **New REWORKED parity case**: add the case module in `scripts/pi-upgrade/parity/`, register it in
  `PARITY_CASES`, and name it in the target `REWORKED` entry. Cover success and error behaviour;
  record intentional differences by exact target/case/input in `parity-policy.json`.
- **New Pi package pinned in lockstep**: add it to `PI_PACKAGES` in `scripts/pi-upgrade/bump.ts`.
- **New scenario**: add it to `live/scenarios.ts` with a deterministic checker and an
  unforgeable expected value; run an A/A pass to calibrate before relying on it.
- **MCP matrix change**: bump the pin in `live/mcp-matrix.ts` deliberately; tool inventories are
  compared release vs candidate on the same pins, so a pin bump never shows up as a regression.
- **A surface decision changes** (e.g. kimchi adopts built-in MCP): edit the policy entry and
  remove its enforcement in the same PR as the feature work — never in an upgrade PR.
