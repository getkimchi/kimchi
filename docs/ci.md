# CI

The build and test checks for pull requests run in one workflow,
`.github/workflows/ci.yml`. Other workflows are separate: the perf gate
(`perf-gate.yml`), MCP live checks for labeled PRs (`mcp-live.yml`), PR
labeling and welcome messages, and the release workflows.

## What blocks a merge

The "Master" ruleset requires one check: `master-checks`. It is a small gate
job that passes only when every job in its `needs` list passed, apart from the
conditional skip described below:

| Job | What it runs |
|---|---|
| `changes` | change detection for path-filtered suites |
| `lint` | `pnpm run check` (biome and typecheck) |
| `unit` | unit tests in 4 shards (`vitest --shard`) |
| `build` | proxy-helper tests, then the binary, uploaded as the `kimchi-build` artifact |
| `smoke` | script tests and smoke tests against the built binary |
| `windows-mcp-batch-launcher` | the real `.cmd` browser-launcher regression test on Windows |

To make another job block merges, add it to `needs` of `master-checks`. Do
not change the ruleset: the gate keeps the same name.

The gate uses `if: always()`. Without it, a failed job makes the gate
"skipped", and GitHub treats a skipped required check as passing.
The Windows launcher job runs when `changes` detects an MCP-affecting PR. Only
that job may report "skipped" to the gate on other PRs; `changes` itself must
succeed so a filtering failure cannot bypass the test. Merge queue and manual
runs do not filter the Windows job.

## Advisory suites

These jobs do not block merges, but a failure turns the CI run red. The
three e2e suites run after `build` and use its binary.

| Job | When it runs |
|---|---|
| `tui-e2e` | 6 shards. PRs whose change can affect the TUI, and every merge queue run |
| `acp-e2e` | PRs whose change can affect ACP, and every merge queue run |
| `mcp-conformance` | PRs whose change can affect the MCP client |
| `acp-wire-tripwire` | every PR |
| `documents-cross-os` | every PR, on macOS and Windows |

The `changes` job decides which suites a PR needs. The rules are in
`scripts/ci/changes.js`, with tests beside it. Docs-only changes skip all
three e2e suites. In the merge queue and in manual runs the `changes` job
does not filter, but `mcp-conformance` still skips the merge queue.

A suite result in the merge queue blocks nothing. The queue merges once
`master-checks` passes, so an `acp-e2e` failure there shows only in the
Actions tab.

## Changed-test reruns

On pull requests, the `changed-tests` job uses `scripts/changed-tests.js` to
diff the branch against the merge-base of `origin/$GITHUB_BASE_REF`. Added and
modified test files are split into unit (`src`, `scripts`, and `tests/setup`),
ACP E2E, and TUI E2E lists. Deleted tests and changes that only landed on the
base branch are excluded. Each suite is capped at 20 files; the job log names
any files dropped by the cap.

A suite with changed files gets an advisory `changed-unit`, `changed-acp`, or
`changed-tui` job; an empty suite is skipped. These jobs run only the listed
files for 10 passes with Vitest and TUI retries disabled, under a 60-minute
timeout. ACP and TUI use the shared `build` artifact. None of these jobs is in
`master-checks`, so they do not block merging.

Every pass uploads to TestOps with the `pr_changed` kind, without the
first-attempt signals-only filter. Because retries are disabled and all passes
are retained, passed and failed results for one test on the same commit are
trusted flake evidence in `flaky-triage.yml`.

## TestOps flake collection

The unit, ACP E2E, and TUI E2E suites upload to TestOps on every pull request
and merge queue run, tagged as `pr` and `merge_queue`. The merge queue already
tests the exact tree that lands on master, so a duplicate master-push CI run is
unnecessary; historical launches tagged `master` remain trusted. Uploads retain
the workflow run and attempt tags so retries of the same commit can be
compared. First-attempt PR uploads contain only failed, broken, and
retry-recovered results; reruns upload every result. A test missing from a
rerun is not a pass.

A plain PR failure is not flake evidence because the branch may contain broken
work in progress, and PR-only failures never appear as persistently failing.
PR data flags a flake only when a test passed after a retry, or failed in one
run or attempt and actually passed in another for the same commit, suite, and
shard. PR-only report rows omit failure rates because first-attempt plain
passes are intentionally filtered out.

## Nightly flaky soak

`flaky-soak.yml` runs at 03:17 UTC, before `flaky-triage.yml`, and uploads every
pass of the unit, ACP E2E, and TUI E2E suites to TestOps with the `nightly`
kind. A manual dispatch accepts 1–50 in-job repetitions (default 5); runs
outside master and pull requests use the `experiment` kind instead. All passes
run even if one fails, with Vitest and TUI retries disabled so retry recovery
cannot hide flakes. TestOps labels identify the pass and launches carry the
repeat count.

Repetition does not add jobs: the soak has 4 unit shards, 1 ACP job, and 6 TUI
shards. Per-suite timeouts grow with the repeat count and are capped at 360
minutes; TUI shards are budgeted at 7 minutes per pass plus 8 minutes of setup.

Pull requests do nothing unless they carry the `flaky-soak` label. Add that
label to exercise the workflow on a PR branch without polluting nightly flake
rates.

## Where to change what

`ci.yml` says what runs and when. How a suite runs lives next to the suite,
so most suite changes do not touch `ci.yml`.

| To change | Edit |
|---|---|
| A test | the test file. CI picks up new files by itself |
| How a suite runs its files | its config or script, and its `test:e2e:<suite>:ci` script in `package.json` |
| When a suite runs | `scripts/ci/changes.js` |
| Shard count, timeout, logs to keep | the suite's block in `ci.yml` |
| Setup for every suite | `.github/workflows/_test-suite.yml` or `.github/actions/setup` |
| What blocks a merge | `needs` of `master-checks` |

The `test:e2e:<suite>:ci` scripts run the suite against a binary that is
already built, the way CI does. They set `KIMCHI_PROXY_HELPER`, because
kimchi does not look for proxy-helper in the repo's `bin/` folder. To run
one locally, build both first, then run the script:

```bash
pnpm run build:binary
make -C tools/proxy-helper copy-for-dev   # puts proxy-helper in bin/
pnpm run test:e2e:tui:ci --shard 2/6
```

## Adding a test suite

Add a `test:e2e:<suite>:ci` script to `package.json`. Then call it from
`ci.yml` through the reusable workflow `.github/workflows/_test-suite.yml`.
That workflow checks out the repo, sets up the tools, optionally downloads
the build, runs the command and uploads logs when the command fails.

```yaml
my-suite:
  needs: build
  uses: ./.github/workflows/_test-suite.yml
  with:
    name: my-suite
    use-build: true           # download dist/ and bin/proxy-helper
    shards: "[1, 2]"          # optional, one job per entry
    command: pnpm run test:e2e:my-suite:ci --shard="$SHARD_INDEX/$SHARD_TOTAL"
    failure-artifacts: "*.my-suite.log"
```

The command gets `$SHARD_INDEX` and `$SHARD_TOTAL`. Each suite decides how
to split its files.

## TUI shards and timings

TUI files take from a few seconds to several minutes each. A split by file
count puts several slow files in one shard, and that shard decides when the
job ends. So `scripts/run-tui-e2e.js --shard k/N` splits by measured time:

1. It reads the seconds per file from `tests/e2e/tui/timings.json`. A file
   with no timing counts as the median.
2. It gives each file, slowest first, to the shard with the least work so
   far (`scripts/tui-e2e/shards.js`).

Every shard computes the same plan, so each file runs in exactly one shard.

### Refreshing the timings

Each TUI shard uploads its measured times as a `tui-e2e-report-*` artifact,
kept for 7 days. To update `timings.json` from CI:

```bash
pnpm run test:e2e:tui:timings
```

This needs the GitHub CLI (`gh auth login`). It takes the latest finished CI
run that has TUI reports, merges the times, and prints how many files
changed. Then commit `tests/e2e/tui/timings.json`, in any PR.

To use a given run, pass its ID: `pnpm run test:e2e:tui:timings 45685439335`.
You can also pass a folder with reports that you downloaded before.

**When:** when a shard log shows the warning "The TUI timings are out of
date". It appears when a shard runs more than 1.5 times its planned time and
at least one minute longer. A shard with failing tests can also show it,
because failures often wait for timeouts. Old timings never skip a file or
run it twice. They only make the shards less even.
