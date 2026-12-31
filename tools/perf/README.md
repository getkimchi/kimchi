# Perf gate

A CI gate against resource regressions of the built binary. It failed to
exist three times over: idle CPU scaling (v1.10), large-session resume cost
(v1.11), tripled disk writes (v1.22) — all shipped unnoticed.

Runs on Linux arm64 (GitHub's ARM pool, exact hardware counters, and it measures
the linux-arm64 binary kimchi ships). The sampler keeps a macOS backend for
local development runs; CI never uses it, because macOS VMs cannot report
the counters the gate exists to measure.

## What it measures

Kernel-exact counters for the whole kimchi process tree. The measured
binary runs in a fresh cgroup v2, so counting is accounting, not sampling:
short-lived children (git pollers, the tar+gzip archiver in the reporting
pass) live 10–100 ms and any polling sampler misses them
nondeterministically — the cgroup never misses. Wall clock is never gated,
with the one deliberate exception of keystroke echo latency, gated as a
coarse absolute detector (below).

Gated scenarios, one per shipped regression class plus the two nightly ledger lanes:

| scenario | fixture | gated metrics | catches |
|---|---|---|---|
| `cold` | 35,040 populated-ledger records awaiting first translation | maximum keystroke echo latency | isolated first-pass event-loop freezes on cold data |
| `session` | clean HOME, 2-turn TUI session with tools | work units, MB written, peak MB | per-turn blowups, write churn (v1.22) |
| `skills` | clean HOME with 160 real user skills, one fake-LLM prompt, then quit | session and first-prompt work units | superlinear first-prompt skill-registry construction; submit echo is advisory |
| `resume` | 31 MB session, 12+ compactions, `--continue` | load (spawn to READY) and post-READY work units, peak MB | pre-compaction render cost (v1.11) |
| `idle` | aged synthetic install (ledger + stuck reporting queue), 90 s idle | steady-state work units, MB read, peak helper concurrency, keystroke p95 | background work scaling with data (v1.10) |
| `ledger` | 1M work records in ~1,000 journals, 600k retained outbox events across three accounts, live appends to the largest journal, 180 s | additive-index census, MB written, peak MB, keystroke p95 | missing additive indexes, write amplification, journal-prefix event-loop holds at production scale |
| `ledger_work` | 250k work records in 250 journals, 600k retained outbox events across three accounts; 4 batches of 60 appended receipts | work units and MB read per appended batch (median), failed reconcile passes | per-pass full-history re-reads and delivery-status aggregation, measured as fixed work |

The heavy `ledger` lane's window work sums (`window_instr`, `window_read_mb`)
and its pass counts are advisory: at production record counts a reconcile
pass exceeds the product's 3 s pass budget on the slower CI SoC, so a 180 s
window only counts how many capped passes fit, and the number moves with
CPU speed. `ledger_work` measures the same work as fixed batches: each
batch appends 60 receipts and ends at the completed reconcile pass that
imports them (after the receipt hashes are visible), so the work per batch
does not move with CPU speed or pass scheduling. A failed pass during a
measured batch, or a batch that cannot finish, fails the rep. Products that
write no pass outcomes (`worker-status.json`, before v1.65.0) end a batch
when the appended hashes are visible in `work_records`, confirmed on a second
poll half a second later; the record names the boundary it used in
`batch_end` (`completed-pass` or `import-visible`).

The fake LLM server (`fakellm.py`) answers chat deterministically and
rejects pr-cost snapshot uploads with HTTP 413 — the body-limit real
deployments enforce — so the reporting queue stays in its retry regime and
its per-pass cost stays measurable.

## Metrics and thresholds

Each scenario's records are reduced to a median over its reps (max for the
discrete/absolute metrics) and compared against `budgets.json`; any metric
over budget fails the run.

**Work units are tiered**: instructions retired, else cycles, else CPU
milliseconds — in that order of preference. On the CI runner the tier is
cgroup instructions: the workflow lowers `kernel.perf_event_paranoid` to
0 (the runners block perf by policy; per-CPU cgroup counters are classed
as CPU monitoring, which requires <= 0) and the sampler attaches an
instruction/cycle pair per online CPU to the run's cgroup — the summed
counters are the exact whole-tree total, children included. On this
kernel unprivileged cgroup attach requires a specific CPU (cpu=-1 is
EINVAL); the per-CPU fan-out is why. Every run records which tier it
measured; the budgets record the tier they were calibrated on, and a run
whose tier differs fails the gate — sampled CPU time must never be
silently compared against exact instruction budgets.

Counter sources: instructions/cycles via `perf_event_open` in cgroup
mode (the raw syscall; glibc has no wrapper), bytes via `/proc/<pid>/io`
(`rchar`/`wchar` — syscall-level, independent of page cache and I/O
scheduling) summed over the root and last-seen descendants (`disk_tree_*`;
legacy records fall back to root-only fields), peak memory via the cgroup's
`memory.peak`, peak helper concurrency via `pids.peak`; the macOS dev
backend reads per-process `proc_pid_rusage` and is sampling-tier. A work
metric that reads exactly zero fails the run (a dead counter is never a
pass). The idle scenario skips its first bucket (it mixes startup with
the first background pass and would dilute per-pass regressions).

**Thresholds are calibrated, not chosen**: `pnpm run perf:budgets` sets
each limit to `median x headroom` (byte/work counters), `max + 2`
or a constant (`keylat p95`, below). The historical
regressions were 1.5–9x — far above the headrooms. The workflow can
regenerate budgets on its actual runner via a calibrate dispatch; never
hand-edit a failing limit away. A ledger profile carries
`fixture_generation`, `source_sha` and `harness_sha`; comparison and
calibration reject an unknown/mismatched generation or missing identity.
Raising an existing limit additionally requires the explicit
`--allow-budget-increase` review decision.

**Keystroke echo latency** is the one wall-clock metric: during the idle
window the harness types a character, times the first PTY bytes back (its
echo), and erases it. Wall clock can never be 100% deterministic, so it
is gated as a coarse absolute blocker detector: p95 under 50 ms (p95,
not max — a VM pause can stall one probe; it cannot lift 95% of them).
Normal p95 is ~4 ms and the historical regressions stalled every
keystroke at 0.9–1.9 s, so the threshold sits 12x above noise and 18x
below a real regression — pass/fail is decided by orders of magnitude,
never scheduling jitter. The submit-echo max guard (Enter to message-entry)
is a fixed 250 ms absolute limit. Idle p50/max stay advisory.

The cold scenario targets the opposite shape: one isolated hold during the
first reconciliation pass, which p95 would dilute. It probes continuously
for 20 seconds after READY, including the normal five-second delayed first
pass, and gates maximum echo at an absolute 1,000 ms. P50 and p95 remain
advisory for this lane. A five-second echo timeout records a 5,000 ms
lower-bound sample and fails the repetition. A process exit during the
window fails the repetition and records its exit code and screen tail. No
echo samples, or no PR-cost snapshot upload after READY, also fails, so a
disengaged cold fixture or a first pass that ran before the probes started
cannot turn into a green run.

**Resume cuts its phases at READY, not at a wall clock.** `load` is spawn
to the ready prompt: the work of opening a 31 MB compacted session, which
does not depend on how fast the core retires instructions. `turn` is
everything after READY — the settling background passes and the first
turn's render of pre-compaction history. The settle window still runs
(background passes get time before the turn, and its screen-quiet timing
stays advisory), but its work belongs to turn. Cutting at a fixed
duration after READY instead charged 30% more work to `load` on a faster
SoC for the same binary: when GitHub's ARM pool started also serving
Neoverse-V3 hosts (2026-12-03), every V3 run failed `resume.load_instr`
at 1.01-1.10x with no code change behind it. With the READY boundary
the two SoCs agree — `load` 6.95-7.17G and `turn` 71.7-72.1G on both —
while READY lands at ~1.4 s on V3 and ~1.7 s on N2.

**The gate fails closed**: a metric missing from `budgets.json`, a scenario
with no completed records, any failed rep (a crash cannot hide behind a
green median of the surviving reps), a zero-reading counter, a
work-counter tier different from the budgets' calibration tier, a
reconciliation mode different from the requested one, or a
binary whose self-reported version differs from what CI built
(`--expect-version`) all fail the run. Unknown budget keys fail (rename drift in the other
direction); PR-controlled strings are sanitized before they reach the CI
step summary.

The current limits live in [budgets.json](budgets.json); its `_meta`
records the arch/commit/runner/counter tier they were calibrated on.
The gate compares against the matching fixture generation.
Source and harness SHAs record calibration provenance; ordinary comparisons
do not require the measured commit to equal that historical calibration commit.

Pull request and local gate runs cover the `standard` scenario group
(`cold`, `session`, `skills`, `resume`, `idle`). Nightly perf-gate runs and calibration
dispatches run `all`, adding the heavy `ledger` lane and the fixed-work
`ledger_work` lane, so their budgets gate `master` nightly. `--scenarios`
accepts `standard`, `all`, or any comma-separated scenario list. The ledger
lanes compare against their matching fixture generations (`ledger-heavy-v2`
for `ledger`, `ledger-work-v2` for `ledger_work`) and require explicit
measurement identities (CI supplies them). For a local same-tree
comparison, provide them explicitly:

```sh
KIMCHI_PERF_SOURCE_SHA="$(git rev-parse HEAD)" \
KIMCHI_PERF_HARNESS_SHA="$(git rev-parse HEAD)" \
python3 tools/perf/gate.py --scenarios ledger
```

The reconciliation mode is part of what both ledger lanes measure. The
budgets are calibrated against the background worker, so a run that
reconciled in the session instead measures a different implementation and
its numbers are not comparable to those budgets. CI requests the worker
mode (`KIMCHI_PERF_RECONCILE_MODE=worker`) and the gate fails the rep when
the observed mode differs — including when the mode could not be observed
at all. A backtest that deliberately measures the inline path requests
`inline` and is checked against that instead.

Calibration requires exactly two complete, passing repetitions of every
selected scenario and rewrites the limits for every scenario it measured;
unmeasured scenarios keep their previous limits. The ledger budgets also
come from two passing reps with their source/harness identities; backtests
keep their distinct measured-source and harness SHAs. Never repurpose
legacy-run limits as a new-generation calibration. The fixed keystroke
guards are always preserved.

## Usage

```sh
pnpm run build:binary
pnpm run perf:gate          # standard group, compare medians to budgets
pnpm run perf:gate --scenarios all  # every scenario, including both ledger lanes
pnpm run perf:budgets       # recalibrate measured scenarios from two green reps
pnpm run perf:budgets --scenarios all  # recalibrate every scenario
pnpm run perf:selfcheck     # harness self-test: fixtures, validators, scenarios
python3 tools/perf/gate.py --dry-run --runs <records.jsonl>  # validate saved measurements
```

The manual perf backtest workflow accepts the same `standard`/`all` aliases or
any comma-separated scenario list through its `scenarios` input.

Run the selfcheck whenever you touch `fixtures.py`, `fakellm.py`,
`sampler.py` or `scenarios.py`: it regenerates every fixture twice and
asserts byte-identical output, runs the product's own validators over the
aged fixture (`tools/perf/validate-fixture.ts`, needs bun), smoke-runs every
scenario. The ledger lanes assert the seeded records are imported and the
additive indexes are present, and the aged reporting queue actually engaged
(its state file is rewritten when the 413-rejected pass applies backoff).
The CI workflow runs it as its first step, before the timed scenarios.

Pass `--expect-version` (the workflow passes the built tree's package.json
version) to refuse measuring a binary whose self-reported version differs
— a stale re-exec presents a consistent version, so only an external
reference catches it.

Run one scenario by hand (results land in the given JSONL):

```sh
python3 tools/perf/scenarios.py --binary dist/bin/kimchi --scenario idle \
    --out runs.jsonl --reps 1 --idle 70
```

## Budgets

`budgets.json` holds one limit per metric from a calibration run on one
runner class, each with a `budget_note`. Headroom and the fail-closed
rules are described under [Metrics and thresholds](#metrics-and-thresholds).
Budget changes are explicit, reviewable commits — never hand-edit a failing
limit away. If the number legitimately moved (schema change, runtime bump,
deliberate feature cost, runner-class migration), regenerate via
`pnpm run perf:budgets` (or the workflow's calibrate dispatch) and put the
reason in the commit message.

Budgets are architecture- and runner-class-specific: the workflow pins the
Linux arm64 runner label, and `budgets.json` records the calibration
context (arch, commit, runner, counter tier). A gated work metric must
measure the same work on either SoC the pool serves: `resume` cuts its
phases at READY and `ledger_work` ends each batch on the completed pass for
that reason (`resume.work` measured 78.4-79.3G on Neoverse-N2 and
Neoverse-V3). The heavy `ledger` window sums do not — they move with how
many capped passes fit the window — which is why they are advisory. A
different runner class still needs its own budget set. The ratchet is
stricter by design and accepts only nights on the most common CPU model, so
a minority-SoC night is skipped rather than mixed into the week. The macOS
backend is for local runs only.

## Ratchet

Budgets only go down, and a weekly workflow proposes the change.

The perf gate runs every night on master at 02:43 UTC with all
scenarios. Each run uploads a `perf-gate-runs` artifact with one JSONL per
scenario, and the ratchet compares every gated scenario.

`perf-ratchet.yml` runs Mondays at 06:17 UTC. It reads the scheduled
master runs created in the exact 7 days before it starts. The window
uses a full UTC timestamp, not midnight. When a
budget can drop, it opens or updates the PR `perf/budget-ratchet` with
label `perf-ratchet`. When the week is skipped or nothing can drop, it
closes an open ratchet PR from an earlier week, deletes its branch and
leaves a comment with the week, the status and the reason. Those
numbers are no longer proven, for example because `budgets.json`
changed and reset the window. The next week that can lower a budget
opens a fresh PR.

To run it by hand, start it from master. On any other branch the job
fails at once. The nights always come from master, so on another branch
the budgets commit would not match any night.

A PR opened with `GITHUB_TOKEN` does not start CI by itself. A second
job, `start-ci`, starts `ci.yml` and `perf-gate.yml` on the branch. Only
that job may write to Actions, and it runs no third-party action.

The merge queue does not run the perf gate, so it does not check the new
limits. Merge the ratchet PR only when the `Perf gate` run on its branch
is green. If master changed since that run, update the branch from master
and wait for a new green run. The PR body says the same.

The PR title and the history line name the ISO week of the day before
the run. For the Monday run, that is the week the nights come from.

GitHub can start a scheduled run late. A night that started but has
not finished when the Monday job starts has no artifact yet. It counts
as invalid, and it is outside the next week's window too. With 5 of 7
nights needed, one late night alone does not skip the week. A night
that starts after the Monday job, more than about 3.5 hours late, is
not in this week's window. It is in the next week's window, so that
week reads 8 nights.

The rule:

- A night counts only if it is valid. A valid night:
  - ran on the same CPU architecture and counter tier as the budgets
    calibration, and on the same CPU model as most other nights;
  - was measured on a commit that includes the latest `budgets.json`
    change;
  - has every rep of every scenario, all `ok`, with unique rep IDs;
  - has a positive, finite value for every ratcheted metric in every rep;
  - for the ledger scenarios, matches the generation their budgets record.

  The run result itself is not checked. A night from a failed or
  cancelled run counts when its records meet these rules. A value over
  budget can only raise the week max. A failed scenario shows up as a
  failed or missing rep, and that night does not count.
- The CPU model of "most other nights" is counted among nights that
  pass the scenario, rep, value, counter tier and arch rules. On a tie,
  the earliest night wins.
- With fewer than 5 valid nights, the week is skipped.
- New limit = ceil(week max x headroom). Week max is the highest
  nightly median.
- The limit is lowered only if the new value is at least one step
  lower. Limits never rise.

Never ratcheted:

- `cold.keylat_max_ms`, `ledger.keylat_p95_ms`, `ledger.disk_w_mb`, `ledger.peak_mem_mb`, `session.think_instr`, `session.submit_echo_max_ms`, `idle.keylat_p95_ms`: fixed detectors, keyed to regression size and not to machine noise.
- `idle.pids_peak`: an exact discrete count.

To change a step, edit `RATCHET_STEP` in `gate.py` and the same values
in `StepTableChecks.test_exact_values` in `ratchet_checks.py`. Then run
`python3 tools/perf/ratchet_checks.py`. The test holds a copy of the
table on purpose, so a step cannot change by accident. A metric absent
from that table never ratchets. To give the PR reader a reason for an
excluded metric, add it to `RATCHET_EXCLUDED` next to it.

To run it locally on downloaded artifacts (`<dir>/<run_id>/<scenario>.jsonl`
plus an index JSON list of `run_id`, `head_sha`, `created_at`, `url`):

```sh
python3 tools/perf/ratchet.py --artifacts <dir> --index <index.json> \
  --budgets <copy-of-budgets.json> --history <tmp>/history.jsonl \
  --pr-body <tmp>/body.md --summary <tmp>/summary.md \
  --today 2026-12-07 --repo-root .
```

One-time setup:

- An org admin must enable "Allow GitHub Actions to create and approve
  pull requests" (Settings, Actions, General). Without it, the "Open or
  update PR" step fails. Check its log, or open the PR by hand from
  `perf/budget-ratchet`.
- The `perf-ratchet` label must exist. The stale step closes only a PR
  with this label, and the stale bot skips it.

The perf gate runs `ratchet_checks.py` on PRs, but not on the nightly
run, so a broken test does not cost a measurement. The weekly job runs
it again before it reads the nights.

## Fixtures

`fixtures.py` generates everything deterministically (seeded UUIDs, fixed
epoch): the multi-compaction session, small git repositories, and an aged
HOME whose record bodies and bookkeeping match the product's stored shapes.
The heavy ledger profile streams about 1.1M records into bounded SQL batches
across ~1,000 journals. The real application completes projections and cursors,
then exits. A separate native warm-up uses actual `buildEvents`/
`observeEvents`/frozen-ACK functions to produce about 600k events linked to
actual request/billing/test evidence. Current history is acknowledged, one
legacy batch is acknowledged, and the larger legacy backlog plus a small
foreign-account backlog remain pending (about 80% overall). A later actual
response must advance a request claim to revision 2 without forking it.

Every seeded HOME pre-installs placeholder `fd`/`rg` binaries in the agent
`bin/` directory (`seed_managed_tools`). At startup the TUI ensures both
tools and downloads them when they are missing, and that network download's
writes were only counted when a sample caught its short-lived `tar` child —
moving `session.disk_w_mb` by up to a third between runs. The scenarios
never call the grep/find tools, so the placeholders remove the download at
no measured cost.

Warm-home reuse is scoped by executable, harness source, repository/worktree,
API endpoint, and fixture generation. Every copy must have complete projections
and cursors, priced evidence, an exact summary of the seeded request sequence
and outbox counts, and three resolved production `effectiveClaim` reads.
Incomplete or differently shaped caches fail closed. The first journal holds 2%
of records and receives live appends, combining many small histories with a
large active prefix. No real user data is copied; when the underlying schemas change
(`src/extensions/pr-cost-reporting/ledger/schema.ts`, `queue.ts`
`ReportingState`, `snapshot.ts` `SnapshotContent`), regenerate and review.

The cold fixture uses the same generator at 35,040 records across eight
repositories. Every record has a `pending_translation` marker: the new
process has real-shaped captured history that has never had a first
translation pass, rather than a large set of already-settled rows. Its
selfcheck asserts both counts before launch. Idle homes retain the default
zero markers.

The skills fixture reuses the ordinary clean HOME and adds exactly 160 user
skill directories under `.config/kimchi/user-skills`, also named explicitly
in `skillPaths`. This deliberately uses the discovered tier, not the managed
harness/bundled roots excluded from the first-prompt command-derived registry
seed whose construction this lane measures. Every directory contains a real
`SKILL.md` whose `name` matches its directory and whose YAML frontmatter has
a nonempty `description`. The selfcheck asserts the exact names and contents,
the 160-skill count, discovery configuration, and byte-identical regeneration,
then smoke-runs the session lifecycle with one prompt and no tools or
thinking turns. The fake LLM retains the measured prompt's request body; the
rep fails unless that request advertises all 160 unique fixture skill names,
and selfcheck covers 160, 159, and a missing request body. Submit echo remains
advisory. Two work metrics are gated: `skills.instr` covers the whole session,
and `skills.prompt_instr` covers only the prompt, because startup dominates
the session total and would dilute a registry regression.

`SCHEMA_VERSION` in `fixtures.py` must track the store's: a mismatch makes
kimchi refuse to open the ledger, which fails the gate loudly — update the
transcription in the same PR that bumps the schema.

## Detection proof

Each detector was proven against the regression it exists for, by
calibrating budgets on the pre-regression binary and gating the
post-regression one (or, for the idle detector, a code-level fault):

| detector | calibration | measured against | result |
|---|---|---|---|
| resume | v1.10.1 | v1.11.0 | FAIL: load 7.9x, turn 9.9x over their then-current budgets (pre-READY boundary) |
| session writes | v1.21.6 | v1.22.5 | FAIL: disk_w 1.08x over budget (1.53x over median) |
| idle | master | master + reconcile tick 30s→10s | FAIL: instr 1.82x, reads 1.20x over budget |
| ledger_work | master | master + incremental-read index hint forced off (the `2eeebf69c` class) | FAIL: per-batch instr 2.76x over the healthy median (2.2x over budget) |
| skills | linear skill registry | quadratic skill registry | FAIL: prompt_instr 1.67x over budget (2.09x over median); instr 1.03x over budget |

The resume figures are historical: they were measured before the READY
boundary and have not been re-run against it.

The ledger_work figures are a local same-machine comparison (sampling tier):
forcing the index hint off raised the per-batch instruction median from
240M to 661M. `read_mb` stayed flat (~23.5 MB per batch, page cache) and the
passes still completed at that scale, so `instr` is the lane that fires.
The calibrated CI median is 3.75G instructions and 174 MB read per batch
on Neoverse-N2 (cgroup-instructions), with limits 4.68G and 218 MB.

The cold detector used [backtest run
46417307325](https://github.com/getkimchi/kimchi/actions/runs/46417307325)
on 2026-11-30 with four repetitions per tree on four-core Neoverse-N2
Linux ARM64 runners (`ubuntu24-arm64`, `cgroup-instructions`). Values below
are the per-repetition ranges of `keylat_max_ms` from `cold.jsonl`.

| tree | result | cold max echo range |
|---|---|---|
| `5f1262e2` (pre-#1769) | **FAIL**, gate 2.40x the 1,000 ms limit | 2,225.6-2,396.6 ms |
| `9d16df90` (#1769 fix) | PASS | 457.2-515.7 ms |
| `47ed46f5` current-a | PASS | 480.0-541.9 ms |
| `47ed46f5` current-b | PASS | 523.8-559.0 ms |

Every pre-fix rep stalled at 7.6-7.8 seconds after launch during the pending
first translation. This is separate from the small post-READY sample seen
in every build; that earlier sample remains below the 1,000 ms limit.

The 1,000 ms limit sits about 1.8x above the highest healthy maximum (559.0 ms)
and about 2.2x below the lowest pre-fix maximum (2,225.6 ms). The geometric
midpoint of these two maxima is about 1,115 ms. The gate includes the samples
right after READY on purpose. If the first pass ever runs earlier, because of a
shorter delay or a faster startup, the gate must still measure it. A false
failure needs one echo over one second, which is about twice the worst healthy
sample. If the lane fails on CI without a regression, recalibrate with new
data. Do not exclude samples.

A clean run of the same gate passes at ratio 0.65-0.78.

## Python

Stdlib only, Python 3.9+. No installs. The Linux backend uses
passwordless `sudo` to create its accounting cgroup (and the workflow for
the perf sysctl); without it, runs degrade to the sampling tier — fine
for local development, refused by the CI gate's tier check.
