#!/usr/bin/env python3
"""The perf gate: run scenarios, compare against budgets, fail loudly.

Gated metrics are kernel-exact counters, contention-insensitive by
construction: instructions/cycles aggregated over the tree's cgroup (short-
lived children counted, never sampled), whole-process-tree disk bytes
(`disk_tree_*`, with root fallback for legacy records), cgroup memory.peak,
and pids.peak. The one exception is keystroke echo latency, gated as a
coarse absolute blocker detector (under 50 ms p95; cold 1,000 ms max; submit
echo 250 ms max), not a calibrated budget: wall-clock can never be 100%
deterministic, but a 12x margin over observed noise makes pass/fail
insensitive to scheduling jitter. Budgets live in
tools/perf/budgets.json as median x headroom from a calibration run on one
runner class — regenerate deliberately with `pnpm run perf:budgets`, never
hand-tune a failing number away.

Usage:
  python3 tools/perf/gate.py --binary dist/kimchi            # run + compare
  python3 tools/perf/gate.py --calibrate                      # rewrite budgets.json
  python3 tools/perf/gate.py --dry-run --runs file.jsonl     # classify canned runs
"""
import argparse
import json
import math
import os
import re
import shutil
import statistics
import fixtures
import signal
import subprocess
import unittest.mock
from sampler import descendant_process_groups, reap_process_tree
from scenarios import scenario_timeout
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_BUDGETS = os.path.join(HERE, "budgets.json")

def _wu(instr, cycles, cpu_ms=0):
    """The gated work counter, tiered: instructions retired, else cycles, else
    CPU milliseconds. macOS 15's kernel reports zero for both hardware counters
    (they work on newer arm64 macOS); the tier is uniform within a runner class,
    and budgets are runner-class-pinned, so cross-tier comparison never happens.
    Zero on all three is a broken counter, caught by the zero-median guard."""
    return instr or cycles or cpu_ms


def _tree_disk_mb(record, direction, phase=1):
    """Whole-tree disk bytes over counted buckets. Prefer the additive
    disk_tree_* counter so worker children are included; legacy records without
    it fall back to root + last-seen descendant fields."""
    total = 0
    buckets = [b for b in record.get("buckets", []) if b.get("p", 1) == phase][1:]
    for b in buckets:
        tree = b.get(f"disk_tree_{direction}")
        if isinstance(tree, (int, float)):
            total += tree
        else:
            total += b.get(f"disk_{direction}", 0) + b.get(f"desc_disk_{direction}", 0)
    return total / 1e6


def _ledger_batches(record):
    return record.get("batches") or []


# The additive ledger indexes the post-run census must show.
LEDGER_REQUIRED_INDEXES = ("work_records_imported", "outbox_pending_cover", "outbox_batches_by_account")


def _ledger_indexes_missing(record):
    """How many required additive indexes the post-run census does not show.

    A record without the census returns None: an absent observation fails closed
    as a metric never measured, never as zero missing indexes."""
    indexes = record.get("ledger_indexes")
    if not isinstance(indexes, list):
        return None
    present = set(indexes)
    return sum(1 for name in LEDGER_REQUIRED_INDEXES if name not in present)


def _median_batch_work(record):
    """Median work units of one fixed-work ledger batch (tiered like _wu).

    Every batch must carry a positive reading: one zeroed counter is a broken
    measurement, not a batch to drop from the median."""
    values = [_wu(b.get("instr", 0), b.get("cycles", 0), b.get("cpu_ms", 0)) +
              _wu(b.get("desc_instr", 0), b.get("desc_cycles", 0), b.get("desc_cpu_ms", 0))
              for b in _ledger_batches(record)]
    if not values or any(v <= 0 for v in values):
        return None
    return statistics.median(values)


def _median_batch_read_mb(record):
    """Median whole-tree MB read per fixed-work ledger batch.

    Every batch must carry a positive reading (see _median_batch_work)."""
    values = []
    for b in _ledger_batches(record):
        tree = b.get("disk_tree_r")
        total = tree if isinstance(tree, (int, float)) else (b.get("disk_r", 0) or 0) + (b.get("desc_disk_r", 0) or 0)
        if total <= 0:
            return None
        values.append(total / 1e6)
    return statistics.median(values) if values else None


def zero_ok(scenario, metric):
    """An ABS counter detector whose limit is zero reads zero as the good state
    (e.g. failed passes); every other zero reading is a broken measurement."""
    mode, param = EXTRACTORS[scenario][metric][3]
    return mode == ABS and param <= 0


def _total_tree_disk_mb(record, direction):
    """Whole-tree session disk bytes; legacy totals without disk_tree_* use root."""
    total = record.get("total") or {}
    tree = total.get(f"disk_tree_{direction}")
    if isinstance(tree, (int, float)):
        return tree / 1e6
    return (total.get(f"disk_{direction}", 0) or 0) / 1e6


# metric name -> (extractor, unit, why it is gated, headroom)
# extractors receive one scenario's record and return a number or None.
# Headroom is measured, not chosen: with 4 samples per metric the budget
# must clear the observed run-to-run spread by ~3x. Measured spreads:
# session writes 0.1%, idle reads 4.5%, resume load 4.4%, session work
# 5.8%, idle work 15.1% (pass-period phase in the idle window), keystroke
# p95 142% (the one wall-clock metric). Headrooms follow: bytes tightest,
# wall-clock loosest.
BYTES = 1.1
WORK = 1.25
IDLE_WORK = 1.35
IDLE_READS = 1.25  # pass-phase shifts whole passes in/out of the window:
                   # measured same-SHA spread 8.4% (x3), vs 0.03% for session bytes
# Nightly perf-gate.yml runs pass no --reps, so they use this value, and the
# ratchet requires exactly this many reps per scenario.
NIGHTLY_REPS = 2

# Per-metric minimum ratchet step (fraction of budget). Read by the ratchet
# post-processor. A metric absent from the table never ratchets. Steps derive
# from measured run-to-run ranges.
RATCHET_STEP = {
    "session": {"instr": 0.03, "disk_w_mb": 0.02, "peak_mem_mb": 0.05},
    "skills": {"instr": 0.03, "prompt_instr": 0.03},
    # load is a small number with the widest spread (6.95-7.17G across runs and
    # both SoCs); turn is the large, stable side (71.7-72.1G).
    "resume": {"load_instr": 0.05, "turn_instr": 0.03, "peak_mem_mb": 0.05},
    "idle": {"instr": 0.05, "read_mb": 0.05, "stuck_instr": 0.03, "stuck_read_mb": 0.02},
    # The heavy ledger's work sums are advisory; its fixed-work view gates the
    # per-batch work (ledger_work): ~8% instruction and ~7% read spread.
    "ledger_work": {"instr": 0.05, "read_mb": 0.05},
}
# Why a RATIO metric outside RATCHET_STEP is kept, shown to ratchet PR readers.
# Empty today: no gated metric has an unstable floor. Resume's phases had one
# only while the load window was a fixed duration; cutting them at READY
# made both floors stable, so both ratchet.
RATCHET_EXCLUDED = {}
# Budget modes: ("ratio", h) → ceil(median × h); ("add", a) → max reps + a,
# for exact discrete counters where ratio-on-small-integers is meaningless;
# ("abs", c) → constant c regardless of calibration, for coarse detectors
# keyed to regression magnitude, never to machine noise.
RATIO, ADD, ABS = "ratio", "add", "abs"
EXTRACTORS = {
    "cold": {
        # A single first-pass hold is the regression class. A percentile over
        # the probe window would dilute it, so preserve the worst echo.
        "keylat_max_ms": (lambda r: r.get("keylat_max_ms"), "ms",
                          "maximum terminal echo latency through the first cold-ledger reconciliation pass; "
                          "isolated event-loop blocker detector", (ABS, 1000.0)),
    },
    "session": {
        "instr": (lambda r: _wu((r.get("total") or {}).get("instr"), (r.get("total") or {}).get("cycles"),
                                (r.get("total") or {}).get("cpu_ms")), "work units",
                  "whole-session work; catches per-turn blowups", (RATIO, WORK)),
        "disk_w_mb": (lambda r: _total_tree_disk_mb(r, "w"), "MB written",
                      "ledger/WAL/session churn (v1.22 wrote more; whole process tree)", (RATIO, BYTES)),
        "peak_mem_mb": (lambda r: ((r.get("total") or {}).get("peak_mem") or 0) / 1e6, "MB peak",
                        "memory ceiling of one ordinary session (whole tree)", (RATIO, WORK)),
        # Work units spent on the step-shaped ~360KB thinking turn (fakellm
        # THINK branch, expanded thinking view). The pre-#1645 renderer
        # re-derives the full accumulated thinking text on every streaming
        # delta; measured contrast on the same fixture: master-era ~172G vs
        # the #1645 fix ~5.8G think-turn work (+30ms-vs-46ms decile growth in
        # inter-output gaps, max ~375ms vs ~160ms). Keystroke-echo probes were
        # tried first and do NOT work here: during continuous output they time
        # background chunks, not the echo (flat ~30ms on both binaries).
        # INTERIM abs=500G: above the measured master-era ~172G (both local
        # tiers differ; generous head) so this branch's own lanes stay green
        # until #1645 lands; chunk 6 recalibrates to ratio limits from the
        # canonical runner.
        "think_instr": (lambda r: r.get("think_instr") or 0, "work units",
                        "renderer work for a streaming step-shaped thinking turn (#1645 class)", (ABS, 40e9)),
        # Enter to the user's message entering the session, from the
        # KIMCHI_SUBMIT_TIMING marks the binary itself writes (max across
        # the scenario's turns). Bounded pre-request legs (2s digest bound,
        # detached recall) keep healthy runs far below; reintroduced blocking
        # between Enter and the request lands here at its full duration —
        # the submit-latency PR class. ABS budget: keyed to regression
        # magnitude, not machine noise. BINARY-gated lane: a binary without
        # the instrument records submit_timing=false and the classifier
        # treats the empty lane as SKIP, not FAIL (the e2e locks the echo's
        # existence; this lane locks its timing once marks exist). The
        # scenario fails the rep if marks exist but no samples were parsed,
        # so the SKIP can never mask a measurement failure.
        "submit_echo_max_ms": (lambda r: r.get("submit_echo_max_ms"), "ms",
                                 "Enter to message-entry (blocking pre-request work)", (ABS, 250.0)),
    },
    "skills": {
        "instr": (lambda r: _wu((r.get("total") or {}).get("instr"), (r.get("total") or {}).get("cycles"),
                                (r.get("total") or {}).get("cpu_ms")), "work units",
                  "whole one-prompt session work with 160 user skills, startup included", (RATIO, WORK)),
        "prompt_instr": (lambda r: _wu((r.get("prompt") or {}).get("instr"), (r.get("prompt") or {}).get("cycles"),
                                       (r.get("prompt") or {}).get("cpu_ms")), "work units",
                         "first-prompt work with 160 user skills; catches superlinear skill-registry construction",
                         (RATIO, WORK)),
    },
    "resume": {
        # load ends at READY, so it covers the work of opening the session and
        # nothing else. A wall-clock boundary (a fixed settle window) charged
        # 30% more work to a faster core even though the work is the same, and
        # failed the load budget on runners no one had changed.
        "load_instr": (lambda r: _wu((r.get("load") or {}).get("instr"), (r.get("load") or {}).get("cycles"),
                                      (r.get("load") or {}).get("cpu_ms")), "work units",
                       "resume of a large compacted session, spawn to READY (v1.11 was 3-9x)", (RATIO, WORK)),
        # Everything after READY: the settling background passes plus the first
        # turn's render of pre-compaction history.
        "turn_instr": (lambda r: _wu((r.get("turn") or {}).get("instr"), (r.get("turn") or {}).get("cycles"),
                                      (r.get("turn") or {}).get("cpu_ms")), "work units",
                       "post-READY work through the first turn; render of pre-compaction history", (RATIO, WORK)),
        "peak_mem_mb": (lambda r: (r.get("peak_mem") or 0) / 1e6, "MB peak",
                        "retained-history memory (whole tree)", (RATIO, WORK)),
    },
    "idle": {
        # Skip the first bucket: it mixes startup with the first background pass.
        # Gating steady-state buckets only keeps a 1.5x per-pass regression at 1.5x
        # of the gated total, instead of being diluted by fixed startup work.
        # Buckets are phase-tagged ("p"); untagged buckets from older records are
        # phase 1 by definition (the stuck phase did not exist when they ran).
        "instr": (lambda r: sum(_wu(b.get("instr", 0), b.get("cycles", 0), b.get("cpu_ms", 0)) +
                                 _wu(b.get("desc_instr", 0), b.get("desc_cycles", 0), b.get("desc_cpu_ms", 0))
                                 for b in [b for b in r.get("buckets", []) if b.get("p", 1) == 1][1:]),
                  "work units", "idle background work over the window (v1.10 class)", (RATIO, IDLE_WORK)),
        "read_mb": (lambda r: _tree_disk_mb(r, "r", phase=1),
                    "MB read", "whole-tree per-pass re-reads of accumulated data", (RATIO, IDLE_READS)),
        # Phase 2: retry deadlines moved past the window — nothing is due, the
        # queue is still stuck, and the endpoint still refuses. The fix
        # (sleep-until-retry) shows a work collapse after the single pass that
        # absorbs the retire edit; the #1529 class keeps paying full passes on
        # its own timer regardless. Skip phase 2's first bucket: the absorbing
        # pass legitimately lives there.
        "stuck_instr": (lambda r: sum(_wu(b.get("instr", 0), b.get("cycles", 0), b.get("cpu_ms", 0)) +
                                       _wu(b.get("desc_instr", 0), b.get("desc_cycles", 0), b.get("desc_cpu_ms", 0))
                                       for b in [b for b in r.get("buckets", []) if b.get("p") == 2][1:]),
                        "work units", "background work with a stuck queue and no due retries (sleep-schedule class)", (RATIO, IDLE_WORK)),
        "stuck_read_mb": (lambda r: _tree_disk_mb(r, "r", phase=2),
                          "MB read", "whole-tree reads with a stuck queue and no due retries", (RATIO, IDLE_READS)),
        # pids.peak is the kernel's own record of the run's peak concurrency —
        # exact, unlike any sampled child count. The additive allowance covers
        # an occasional extra helper, not a ratio on a small integer.
        "pids_peak": (lambda r: (r.get("pids_peak") or 0), "procs peak",
                      "peak helper concurrency (git pollers, tar+gzip archiver)", (ADD, 2)),
        # Wall-clock, but gated as a coarse detector: ~75 probes per idle
        # window, normal p95 is ~4 ms (dead-stable across runs), and the
        # historical regressions stalled EVERY keystroke at 0.9-1.9 s. p95
        # keeps the gate immune to single-sample VM pauses (a lone >200 ms
        # host dip was observed once); the historical stall moves p95
        # wholesale past the threshold, 12x above noise and 18x below a
        # real regression.
        "keylat_p95_ms": (lambda r: r.get("keylat_p95_ms"), "ms p95",
                          "keystroke echo latency; absolute event-loop-blocker detector", (ABS, 50.0)),
    },
    "ledger": {
        # Production-scale ledger (LEDGER_RECORDS seeded records), idle timeline.
        # The work metrics (window instr/read_mb) are advisory: at this scale a
        # pass exceeds the product's 3 s pass budget on the slower CI CPU, so
        # their sums measure how many capped passes fit in the window, not fixed
        # work (the fixed-work view lives in `ledger_work`). The gated detectors
        # here are scale-only: the index census, keystroke holds, writes, memory.
        "indexes_missing": (lambda r: _ledger_indexes_missing(r), "indexes",
                            "additive ledger indexes the post-run census does not show "
                            "(pre-incremental re-scan class); an absent census fails closed",
                            (ABS, 0.0)),
        "keylat_p95_ms": (lambda r: r.get("keylat_p95_ms"), "ms p95",
                          "keystroke echo latency while reconcile passes run over the big ledger; "
                          "absolute event-loop-hold detector (the user-reported stall class)", (ABS, 50.0)),
        "disk_w_mb": (lambda r: _tree_disk_mb(r, "w"),
                      "MB written", "journal appends and ledger writes during heavy-install passes (whole process tree)", (ABS, 93.0)),
        "peak_mem_mb": (lambda r: (r.get("peak_mem") or 0) / 1e6, "MB peak",
                        "cgroup memory.peak usage high-water across the process tree", (ABS, 6123.0)),
    },
    "ledger_work": {
        # Fixed-work ledger: batches of appended receipts, each measured through
        # the completed reconcile pass that imports them. The boundary is the
        # data (not a clock), so the work per measurement does not move with
        # CPU speed or pass scheduling.
        "instr": (lambda r: _median_batch_work(r), "work units",
                  "work to reconcile one batch of appended ledger receipts (per-pass re-reads)", (RATIO, WORK)),
        "read_mb": (lambda r: _median_batch_read_mb(r), "MB read",
                    "whole-tree bytes read while reconciling one batch of appended receipts",
                    (RATIO, IDLE_READS)),
        "passes_failed": (lambda r: r.get("passes_failed"), "passes",
                          "reconcile passes that failed in the measured batches (budget or channel failure)",
                          (ABS, 0.0)),
    },
}

# Named scenario groups keep workflows, calibration and the ratchet on one list.
SCENARIO_GROUPS = {
    "standard": ("cold", "session", "skills", "resume", "idle"),
    "all": tuple(EXTRACTORS),
}
DEFAULT_SCENARIOS = "standard"


def parse_scenarios(spec):
    """Expand scenario groups/aliases and comma-separated names, preserving order."""
    selected = []
    for token in spec.split(","):
        token = token.strip()
        if not token:
            continue
        candidates = SCENARIO_GROUPS.get(token, (token,))
        for name in candidates:
            if name not in EXTRACTORS:
                raise SystemExit(f"unknown scenario(s): {name} (valid: {', '.join(EXTRACTORS)}; "
                                 f"groups: {', '.join(SCENARIO_GROUPS)})")
            if name not in selected:
                selected.append(name)
    if not selected:
        raise SystemExit("no scenarios selected")
    return selected


def budget_limit(sc, m, v):
    """Calculate a metric's limit from observations without changing ABS."""
    mode, param = EXTRACTORS[sc][m][3]
    if mode == RATIO:
        return math.ceil(statistics.median(v) * param)
    if mode == ADD:
        return max(v) + param
    return param  # ABS: constant detector, independent of observation


def aggregate(mode, values):
    """One run's value for a metric across its reps."""
    return statistics.median(values) if mode == RATIO else max(values)


def dump_budgets(budgets):
    """budgets.json text; one serializer so ratchet diffs touch only limits."""
    return json.dumps(budgets, indent=1) + "\n"


def tier_mismatch(recs, expected):
    """The counter tier(s) these records used vs the calibration tier, or
    None when they agree. Missing/None tiers never match — fail closed."""
    tiers = {r.get("counter") for r in recs}
    if tiers != {expected}:
        return sorted(tiers, key=str)
    return None


# Ledger scenarios build the heavy-install fixture family: scenario -> (the
# generation this harness builds, the budgets _meta key that pins it).
LEDGER_GENERATIONS = {
    "ledger": (fixtures.LEDGER_GENERATION, "ledger_generation"),
    "ledger_work": (fixtures.LEDGER_WORK_GENERATION, "ledger_work_generation"),
}
LEDGER_SCENARIOS = tuple(LEDGER_GENERATIONS)


def measured_generation_mismatch(records):
    for record in records:
        expected = LEDGER_GENERATIONS.get(record["scenario"], (None, None))[0]
        if expected is not None and record.get("fixture_generation") != expected:
            return (f"{record['scenario']} generation mismatch with this harness: "
                    f"{record.get('fixture_generation')!r}")
    return None


def generation_mismatch(records, budgets):
    meta = budgets.get("_meta", {})
    for scenario, (expected_const, meta_key) in LEDGER_GENERATIONS.items():
        expected = meta.get(meta_key)
        if expected != expected_const:
            return f"unsupported {scenario} budget generation {expected!r}"
        for record in records:
            if record["scenario"] == scenario and record.get("fixture_generation") != expected:
                return (f"{scenario} generation mismatch: record {record.get('fixture_generation')!r}, "
                        f"budgets {expected!r}")
    return None


def measurement_identity_mismatch(records):
    """Record complete, internally consistent measurement provenance."""
    for record in records:
        missing = [key for key in ("fixture_generation", "source_sha", "harness_sha")
                   if not record.get(key)]
        if missing:
            return f"missing measurement identity: {', '.join(missing)}"
    for key in ("source_sha", "harness_sha"):
        if any(record.get(key) != records[0].get(key) for record in records):
            return f"inconsistent {key} across reps"
    return None


def committed_generation_problems(committed, allow_stale_generations=False):
    """Whether the committed budgets' ledger generations block this run.

    A stale value is expected between a generation bump and its CI-measured
    recalibration: gate mode refuses to run against it and calibration
    re-baselines one. Ordinary selfchecks stay fatal, so a bump cannot merge
    without its recalibrated budgets; only the calibrate dispatch passes
    --allow-stale-generations. A missing key is structural, always fatal."""
    problems, stale = [], []
    meta = committed.get("_meta", {})
    for scenario, (expected_const, meta_key) in LEDGER_GENERATIONS.items():
        if meta_key not in meta:
            problems.append(f"committed budgets: missing {meta_key}")
        elif meta[meta_key] != expected_const:
            stale.append(f"{meta_key} = {meta[meta_key]!r}")
    if stale:
        note = "; ".join(stale)
        if allow_stale_generations:
            print(f"[selfcheck] calibrating against stale committed budgets ({note}); re-baselining them")
        else:
            problems.append(f"committed budgets: stale {note}; recalibrate via the perf-gate calibrate dispatch")
    return problems


def run_selfcheck(allow_stale_generations=False):
    """Contract test for the classifier: synthetic records + budgets through
    compare(), asserting every fail-closed branch fires. The gate has no
    other unit tests (no Python test infra in the repo); this is its suite."""
    rec_tpl = {
        "session": {"scenario": "session", "ok": True, "counter": "cgroup-instructions",
                    "total": {"instr": 100, "cycles": 0, "cpu_ms": 0, "disk_w": 2e6, "disk_r": 1e6,
                              "logical_w": 0, "peak_mem": 100e6},
                    "think_instr": 6e9, "submit_timing": False},
        "skills": {"scenario": "skills", "ok": True, "counter": "cgroup-instructions",
                   "total": {"instr": 100, "cycles": 0, "cpu_ms": 0},
                   "prompt": {"instr": 100, "cycles": 0, "cpu_ms": 0},
                   "submit_timing": True, "submit_echo_max_ms": 42.0},
        "resume": {"scenario": "resume", "ok": True, "counter": "cgroup-instructions",
                   "load": {"instr": 100, "cycles": 0, "cpu_ms": 0, "disk_r": 5e6},
                   "turn": {"instr": 100, "cycles": 0, "cpu_ms": 0}, "peak_mem": 100e6},
        "idle": {"scenario": "idle", "ok": True, "counter": "cgroup-instructions",
                 # Skip bucket zero; unsettled startup is not steady-state work.
                 "buckets": [{"instr": 0, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                              "desc_cpu_ms": 0, "disk_r": 0, "desc_disk_r": 0, "disk_w": 0, "desc_disk_w": 0},
                             {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                              "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_w": 1e6, "desc_disk_w": 0},
                             {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                              "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_w": 1e6, "desc_disk_w": 0, "p": 2},
                             {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                              "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "p": 2}],
                 "pids_peak": 4, "keylat_p95_ms": 5.0},
        "cold": {"scenario": "cold", "ok": True, "counter": "cgroup-instructions",
                 "keylat_max_ms": 10.0, "ready_s": 1.25, "first_upload_s": 6.0,
                 "keylat_p50_ms": 4.0, "keylat_p95_ms": 8.0},
        "ledger": {"scenario": "ledger", "ok": True, "counter": "cgroup-instructions",
                   "buckets": [{"instr": 0, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                                "desc_cpu_ms": 0, "disk_r": 0, "desc_disk_r": 0, "disk_w": 0, "desc_disk_w": 0},
                               {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                                "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_w": 1e6, "desc_disk_w": 0, "p": 1},
                               {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                                "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_w": 1e6, "desc_disk_w": 0, "p": 1}],
                   "fixture_generation": fixtures.LEDGER_GENERATION,
                   "keylat_p95_ms": 5.0, "keylat_max_ms": 6.0, "peak_mem": 300e6,
                   "ledger_indexes": ["work_records_imported", "outbox_pending_cover", "outbox_batches_by_account"],
                   "passes": [{"t": 2.0, "outcome": "completed"}],
                   "passes_completed": 1, "passes_failed": 0, "passes_canceled": 0},
        "ledger_work": {"scenario": "ledger_work", "ok": True, "counter": "cgroup-instructions",
                        "batches": [
                            {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 10, "desc_cycles": 0,
                             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_tree_r": 2e6,
                             "outcome": "completed", "elapsed_s": 10.0},
                            {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 10, "desc_cycles": 0,
                             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_tree_r": 4e6,
                             "outcome": "completed", "elapsed_s": 10.0},
                            {"instr": 200, "cycles": 0, "cpu_ms": 0, "desc_instr": 10, "desc_cycles": 0,
                             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 0, "disk_tree_r": 6e6,
                             "outcome": "completed", "elapsed_s": 10.0}],
                        "fixture_generation": fixtures.LEDGER_WORK_GENERATION,
                        "passes": [{"t": 2.0, "outcome": "completed"}],
                        "passes_completed": 1, "passes_failed": 0, "passes_canceled": 0},
    }

    def budgets_for(over=None):
        b = {"_meta": {"counter": "cgroup-instructions", "ledger_generation": fixtures.LEDGER_GENERATION,
                       "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION}}
        for sc, metrics in EXTRACTORS.items():
            b[sc] = {}
            for m, meta in metrics.items():
                default = meta[3][1] if meta[3][0] == ABS else 1000
                b[sc][m] = {"limit": (over or {}).get((sc, m), default)}
        return b

    def classify(sc, rec, budgets):
        metrics, _ = collect([rec])
        return compare(sc, metrics, budgets)

    problems = []
    committed = json.load(open(os.path.join(HERE, "budgets.json")))
    problems.extend(committed_generation_problems(committed, allow_stale_generations))
    for scenario, metrics in EXTRACTORS.items():
        if set(metrics) != set(committed.get(scenario, {})):
            missing = sorted(set(metrics) - set(committed.get(scenario, {})))
            unknown = sorted(set(committed.get(scenario, {})) - set(metrics))
            problems.append(f"selfcheck: {scenario} extractor/budget mismatch (missing={missing}, unknown={unknown})")
    good = budgets_for()
    # 1. In-budget records pass.
    if generation_mismatch([rec_tpl["ledger"]], good) is not None:
        problems.append("generation guard: matching generation flagged")
    if generation_mismatch([rec_tpl["ledger"]], {"_meta": {}}) is None:
        problems.append("generation guard: missing metadata was not rejected")
    mismatched = dict(rec_tpl["ledger"])
    mismatched["fixture_generation"] = "ledger-heavy-scaled:2400:2:1440"
    if generation_mismatch([mismatched], good) is None:
        problems.append("generation guard: scaled profile was not rejected")
    for sc, rec in rec_tpl.items():
        _, fails = classify(sc, rec, good)
        if fails:
            problems.append(f"{sc}: in-budget record failed: {fails}")
    ledger_tree = dict(rec_tpl["ledger"], buckets=[
        rec_tpl["ledger"]["buckets"][0],
        {**rec_tpl["ledger"]["buckets"][1], "disk_r": 1_000_000, "disk_w": 2_000_000,
         "disk_tree_r": 5_000_000, "disk_tree_w": 6_000_000},
    ])
    ledger_tree_metrics, ledger_tree_adv = collect([ledger_tree])
    if ledger_tree_adv.get("window_read_mb") != [5.0] or ledger_tree_metrics.get("disk_w_mb") != [6.0]:
        problems.append("ledger: whole-tree disk counters did not take precedence over root-only fields")
    ledger_no_index = dict(rec_tpl["ledger"], ledger_indexes=["work_records_imported"])
    _, index_fail = classify("ledger", ledger_no_index, good)
    if not index_fail:
        problems.append("ledger: a missing additive index was accepted")
    ledger_no_census = dict(rec_tpl["ledger"])
    ledger_no_census.pop("ledger_indexes")
    _, census_fail = classify("ledger", ledger_no_census, good)
    if not census_fail:
        problems.append("ledger: an absent index census was accepted")
    _, ledger_adv = collect([rec_tpl["ledger"]])
    if (ledger_adv.get("passes_completed") != [1] or ledger_adv.get("passes_failed") != [0]
            or ledger_adv.get("passes_canceled") != [0]):
        problems.append("ledger: pass-count advisories were not collected")
    ledger_no_passes = dict(rec_tpl["ledger"])
    for field in ("passes_completed", "passes_failed", "passes_canceled"):
        ledger_no_passes.pop(field)
    _, ledger_no_adv = collect([ledger_no_passes])
    if any(m in ledger_no_adv for m in ("passes_completed", "passes_failed", "passes_canceled")):
        problems.append("ledger: absent pass counts must not be reported as zero")
    work_metrics, _ = collect([rec_tpl["ledger_work"]])
    if (work_metrics.get("instr") != [110] or work_metrics.get("read_mb") != [4.0]
            or work_metrics.get("passes_failed") != [0]):
        problems.append("ledger_work: batch median extractors did not read the batch values")
    work_mismatch = dict(rec_tpl["ledger_work"], fixture_generation="ledger-heavy-v3")
    if generation_mismatch([work_mismatch], good) is None:
        problems.append("generation guard: ledger_work generation mismatch not rejected")
    _, work_fail = classify("ledger_work", dict(rec_tpl["ledger_work"], passes_failed=1), good)
    if not work_fail:
        problems.append("ledger_work: a failed reconcile pass was accepted")
    work_no_batches = dict(rec_tpl["ledger_work"])
    work_no_batches.pop("batches")
    _, work_no_fail = classify("ledger_work", work_no_batches, good)
    if not work_no_fail:
        problems.append("ledger_work: a record without batches was accepted")
    zeroed = dict(rec_tpl["ledger_work"])
    zeroed["batches"] = [dict(b) for b in rec_tpl["ledger_work"]["batches"]]
    zeroed["batches"][1]["instr"] = 0
    zeroed["batches"][1]["disk_tree_r"] = 0
    _, zero_fail = classify("ledger_work", zeroed, good)
    if not zero_fail:
        problems.append("ledger_work: a zeroed batch was dropped from the median instead of failing closed")
    session_tree = dict(rec_tpl["session"], total={
        **rec_tpl["session"]["total"], "disk_w": 2_000_000, "disk_tree_w": 7_000_000})
    session_tree_metrics, _ = collect([session_tree])
    if session_tree_metrics.get("disk_w_mb") != [7.0]:
        problems.append("session: whole-tree disk counter did not take precedence")
    idle_tree = dict(rec_tpl["idle"], buckets=[
        rec_tpl["idle"]["buckets"][0],
        {**rec_tpl["idle"]["buckets"][1], "disk_r": 1_000_000, "disk_tree_r": 5_000_000},
        rec_tpl["idle"]["buckets"][2],
        {**rec_tpl["idle"]["buckets"][3], "disk_r": 1_000_000, "disk_tree_r": 7_000_000},
    ])
    idle_tree_metrics, _ = collect([idle_tree])
    if idle_tree_metrics.get("read_mb") != [5.0] or idle_tree_metrics.get("stuck_read_mb") != [7.0]:
        problems.append("idle: whole-tree disk counters did not take precedence")
    # 2. A breach fails with the ratio.
    _, fails = classify("session", rec_tpl["session"], budgets_for({("session", "instr"): 50}))
    if not any(f[1] == "instr" for f in fails):
        problems.append("session: a 2x instr breach did not fail")
    # The many-skills lane gates work but keeps wall-clock submit timing advisory.
    skills_metrics, skills_advisory = collect([rec_tpl["skills"]])
    if skills_metrics != {"instr": [100], "prompt_instr": [100]}:
        problems.append(f"skills: session and prompt work were not the only gated metrics: {skills_metrics}")
    if skills_advisory.get("submit_echo_max_ms") != [42.0]:
        problems.append(f"skills: submit echo was not advisory: {skills_advisory}")
    skills_budget = budgets_for({("skills", "instr"): 100, ("skills", "prompt_instr"): 100})
    for phase, metric in (("total", "instr"), ("prompt", "prompt_instr")):
        breach = dict(rec_tpl["skills"], **{phase: {"instr": 200, "cycles": 0, "cpu_ms": 0}})
        _, fails = classify("skills", breach, skills_budget)
        if [f[1] for f in fails] != [metric]:
            problems.append(f"skills: a 2x {phase} breach was not attributed to {metric}: {fails}")
    # 3. A zero counter reading fails as broken, never passes.
    zero = dict(rec_tpl["session"])
    zero["total"] = {"instr": 0, "cycles": 0, "cpu_ms": 0, "disk_w": 2e6, "disk_r": 1e6,
                     "logical_w": 0, "peak_mem": 100e6}
    rows, fails = classify("session", zero, good)
    if not any("counter reads zero" in r[-1] for r in rows):
        problems.append("session: zero counter reading was not flagged")
    # 4. A never-measured metric fails closed.
    nokeylat = dict(rec_tpl["idle"])
    nokeylat.pop("keylat_p95_ms")
    _, fails = classify("idle", nokeylat, good)
    if not any(f[1] == "keylat_p95_ms" for f in fails):
        problems.append("idle: missing keylat metric did not fail closed")
    # 5. A missing budget key fails closed; a flat/malformed budget value must
    #    not crash the classifier either.
    b5 = budgets_for()
    del b5["resume"]["load_instr"]
    _, fails = classify("resume", rec_tpl["resume"], b5)
    if not any(f[1] == "load_instr" for f in fails):
        problems.append("resume: missing budget key did not fail closed")
    b6 = budgets_for()
    b6["session"]["instr"] = 12345  # flat value, malformed
    rows, fails = classify("session", rec_tpl["session"], b6)
    if not any(f[1] == "instr" for f in fails):
        problems.append("session: malformed (flat) budget value did not fail closed")
    # 6. Unknown budget keys/scenarios and tier mismatches are flagged.
    b7 = budgets_for()
    b7["session"]["bogus_metric"] = {"limit": 1}
    rows, _ = classify("session", rec_tpl["session"], b7)
    if not any("unknown budget key" in r[-1] for r in rows):
        problems.append("session: unknown budget key not flagged")
    # 7. The submit-latency lane: absent instrument skips (dormant), a value
    #    gates, and a breach fails.
    absent = dict(rec_tpl["session"])
    absent["submit_timing"] = False
    rows, fails = classify("session", absent, good)
    if any(r[1] == "submit_echo_max_ms" and "SKIP" not in (r[5] or "") for r in rows) or any(
        f[1] == "submit_echo_max_ms" for f in fails
    ):
        problems.append("session: absent submit-timing instrument did not SKIP cleanly")
    present = dict(rec_tpl["session"])
    present.update({"submit_timing": True, "submit_echo_max_ms": 42.0})
    _, fails = classify("session", present, good)
    if any(f[1] == "submit_echo_max_ms" for f in fails):
        problems.append("session: in-budget submit_echo_max_ms failed")
    present["submit_echo_max_ms"] = 5000.0
    _, fails = classify("session", present, good)
    if not any(f[1] == "submit_echo_max_ms" for f in fails):
        problems.append("session: over-budget submit_echo_max_ms did not fail")
    # 8. Cold first-pass latency: one isolated stall must survive reduction.
    cold_budget = budgets_for()
    cold_budget["cold"] = {"keylat_max_ms": {"limit": 1000.0}}
    for value in (10.0, 999.0, 1000.0):
        cold = dict(rec_tpl["cold"], keylat_max_ms=value)
        rows, fails = classify("cold", cold, cold_budget)
        if fails or not any(r[1] == "keylat_max_ms" and r[5] == "PASS" for r in rows):
            problems.append(f"cold: in-budget max {value}ms did not pass cleanly")
    for value in (1001.0, 4176.0):
        cold = dict(rec_tpl["cold"], keylat_max_ms=value)
        _, fails = classify("cold", cold, cold_budget)
        if not any(f[1] == "keylat_max_ms" for f in fails):
            problems.append(f"cold: over-budget max {value}ms did not fail")
    cold_slow = dict(rec_tpl["cold"], keylat_max_ms=1001.0)
    cold_metrics, cold_adv = collect([rec_tpl["cold"], cold_slow])
    _, fails = compare("cold", cold_metrics, cold_budget)
    if not any(f[1] == "keylat_max_ms" and f[2] == 1001.0 for f in fails):
        problems.append("cold: multiple reps did not gate the maximum latency")
    if set(cold_metrics) != {"keylat_max_ms"} or cold_adv != {
        "ready_s": [1.25, 1.25], "first_upload_s": [6.0, 6.0],
        "keylat_p50_ms": [4.0, 4.0], "keylat_p95_ms": [8.0, 8.0],
    }:
        problems.append("cold: advisory timing fields leaked into gated metrics or were not collected")
    cold_missing_metric = dict(rec_tpl["cold"])
    del cold_missing_metric["keylat_max_ms"]
    rows, _ = classify("cold", cold_missing_metric, cold_budget)
    if not any(r[1] == "keylat_max_ms" and "metric never measured" in r[5] for r in rows):
        problems.append("cold: missing max latency did not fail closed")
    cold_zero = dict(rec_tpl["cold"], keylat_max_ms=0.0)
    rows, _ = classify("cold", cold_zero, cold_budget)
    if not any(r[1] == "keylat_max_ms" and "counter reads zero" in r[5] for r in rows):
        problems.append("cold: zero max latency did not fail as a broken measurement")
    cold_no_budget = budgets_for()
    cold_no_budget["cold"] = {}
    rows, _ = classify("cold", rec_tpl["cold"], cold_no_budget)
    if not any(r[1] == "keylat_max_ms" and "no budget" in r[5] for r in rows):
        problems.append("cold: missing max-latency budget did not fail closed")
    if budget_limit("cold", "keylat_max_ms", [1.0]) != 1000.0:
        problems.append("cold: calibration changed the absolute max-latency limit")
    # The gate reads ABS limits from budgets.json, so a hand edit there would
    # move the detector without touching the constant above.
    with open(DEFAULT_BUDGETS) as f:
        checked_in = json.load(f)
    for sc, metrics in EXTRACTORS.items():
        for m, meta in metrics.items():
            mode, constant = meta[3]
            if mode != ABS:
                continue
            limit = (checked_in.get(sc, {}).get(m) or {}).get("limit")
            if limit != constant:
                problems.append(f"{sc}: budgets.json {m} limit {limit} differs from ABS constant {constant}")
    # 9. Resume gates its two phases separately: the load phase (spawn to
    #    READY) and all work after READY. A breach is attributed to the phase
    #    that owns it, and a phase that reported nothing fails closed rather
    #    than hiding behind the half that did.
    resume_budget = budgets_for({("resume", "load_instr"): 100, ("resume", "turn_instr"): 100})
    if classify("resume", rec_tpl["resume"], resume_budget)[1]:
        problems.append("resume: in-budget phases failed")
    load_breach = dict(rec_tpl["resume"], load={"instr": 1000, "cycles": 0, "cpu_ms": 0})
    _, fails = classify("resume", load_breach, resume_budget)
    if [f[1] for f in fails] != ["load_instr"]:
        problems.append(f"resume: load-only breach not attributed to load_instr: {fails}")
    turn_breach = dict(rec_tpl["resume"], turn={"instr": 1000, "cycles": 0, "cpu_ms": 0})
    _, fails = classify("resume", turn_breach, resume_budget)
    if [f[1] for f in fails] != ["turn_instr"]:
        problems.append(f"resume: turn-only breach not attributed to turn_instr: {fails}")
    for missing in ("load", "turn"):
        partial = dict(rec_tpl["resume"])
        del partial[missing]
        _, fails = classify("resume", partial, resume_budget)
        metric = "load_instr" if missing == "load" else "turn_instr"
        if not any(f[1] == metric for f in fails):
            problems.append(f"resume: absent {missing} phase did not fail closed")
    # 10. No cold records is a CLI-level failure, not an empty green report.
    with tempfile.TemporaryDirectory(prefix="kimchi-gate-cold-selfcheck-") as tmp:
        runs = os.path.join(tmp, "cold.jsonl")
        open(runs, "w").close()
        budgets_path = os.path.join(tmp, "budgets.json")
        with open(budgets_path, "w") as f:
            json.dump(cold_budget, f)
        proc = subprocess.run(
            [sys.executable, os.path.abspath(__file__), "--dry-run", "--scenarios", "cold",
             "--runs", runs, "--budgets", budgets_path],
            capture_output=True, text=True, check=False)
        if proc.returncode == 0 or "FAIL (no records)" not in proc.stdout:
            problems.append("cold: empty cold.jsonl did not fail the dry-run with no records")
    if tier_mismatch([rec_tpl["session"]], "cgroup-instructions") is not None:
        problems.append("tier guard: matching tier flagging as mismatch")
    if tier_mismatch([{"counter": "cpu_ms"}], "cgroup-instructions") is None:
        problems.append("tier guard: cpu_ms vs cgroup-instructions not flagged")
    if tier_mismatch([{}], "cgroup-instructions") is None:
        problems.append("tier guard: missing counter tier not flagged")
    # 11. A rep that reconciled in a different implementation than the one
    #     requested measures a different system: its numbers are not
    #     comparable to the budgets, so the lane must not pass on it.
    worker_rep = dict(rec_tpl["ledger"], reconcile_mode_requested="worker",
                       reconcile_mode="worker", reconcile_mode_observation="current-process-status")
    if reconcile_mode_mismatch([worker_rep]) is not None:
        problems.append("reconcile-mode guard: matching mode flagged as mismatch")
    inline_fallback = dict(rec_tpl["ledger"], reconcile_mode_requested="worker",
                            reconcile_mode="inline", reconcile_mode_observation="current-process-status")
    if reconcile_mode_mismatch([inline_fallback]) is None:
        problems.append("reconcile-mode guard: inline fallback not flagged")
    unobserved = dict(rec_tpl["ledger"], reconcile_mode_requested="worker",
                       reconcile_mode=None, reconcile_mode_observation="FileNotFoundError")
    if reconcile_mode_mismatch([unobserved]) is None:
        problems.append("reconcile-mode guard: unobserved mode not flagged")
    if reconcile_mode_mismatch([dict(rec_tpl["ledger"], reconcile_mode="worker")]) is not None:
        problems.append("reconcile-mode guard: rep without a requested mode flagged as mismatch")
    if problems:
        print("GATE SELFCHECK FAILED:\n- " + "\n- ".join(problems), file=sys.stderr)
        return 1
    calibration = subprocess.run([sys.executable, os.path.join(HERE, "calibration_checks.py")])
    if calibration.returncode:
        return calibration.returncode
    runtime = subprocess.run([sys.executable, os.path.join(HERE, "runtime_checks.py")])
    if runtime.returncode:
        return runtime.returncode
    print("gate selfcheck OK: classifier, calibration, and process cleanup fail closed")
    return 0


ADVISORY = {  # reported, never gated: wall-clock is contention noise
    "cold": {
        "ready_s": lambda r: r.get("ready_s"),
        "first_upload_s": lambda r: r.get("first_upload_s"),
        "keylat_p50_ms": lambda r: r.get("keylat_p50_ms"),
        "keylat_p95_ms": lambda r: r.get("keylat_p95_ms"),
    },
    "session": {
        "ready_s": lambda r: r.get("ready_s"),
        "startup_instr": lambda r: ((r.get("startup") or {}).get("instr")
                                    or (r.get("startup") or {}).get("cycles")
                                    or (r.get("startup") or {}).get("cpu_ms")),
        "startup_rss_mb": lambda r: ((r.get("startup") or {}).get("rss") or 0) / 1e6,
        "home_mb": lambda r: ((r.get("home_bytes") or {}).get("total") or 0) / 1e6,
    },
    "skills": {
        "ready_s": lambda r: r.get("ready_s"),
        "startup_instr": lambda r: ((r.get("startup") or {}).get("instr")
                                    or (r.get("startup") or {}).get("cycles")
                                    or (r.get("startup") or {}).get("cpu_ms")),
        "startup_rss_mb": lambda r: ((r.get("startup") or {}).get("rss") or 0) / 1e6,
        "home_mb": lambda r: ((r.get("home_bytes") or {}).get("total") or 0) / 1e6,
        "submit_echo_max_ms": lambda r: r.get("submit_echo_max_ms"),
    },
    "resume": {"ready_s": lambda r: r.get("ready_s"), "turn_s": lambda r: r.get("turn_s"),
               "home_mb": lambda r: ((r.get("home_bytes") or {}).get("total") or 0) / 1e6},
    "idle": {"ready_s": lambda r: r.get("ready_s"),
              "keylat_p50_ms": lambda r: r.get("keylat_p50_ms"),
              "keylat_max_ms": lambda r: r.get("keylat_max_ms"),
              "keylat_over_100ms": lambda r: r.get("keylat_over_100ms"),
              "home_mb": lambda r: ((r.get("home_bytes") or {}).get("total") or 0) / 1e6,
              "state_json_mb": lambda r: (r.get("state_json_bytes") or 0) / 1e6},
    "ledger": {"keylat_max_ms": lambda r: r.get("keylat_max_ms"),
               # Reconcile passes the scenario observed through worker-status.json
               # rewrites; a 3 s budget overrun lands in passes_failed. Reported
               # only: the window work sums move with how many capped passes fit
               # the window (the fixed-work view is ledger_work).
               "passes_completed": lambda r: r.get("passes_completed"),
               "passes_failed": lambda r: r.get("passes_failed"),
               "passes_canceled": lambda r: r.get("passes_canceled"),
               "window_instr": lambda r: sum(
                   _wu(b.get("instr", 0), b.get("cycles", 0), b.get("cpu_ms", 0)) +
                   _wu(b.get("desc_instr", 0), b.get("desc_cycles", 0), b.get("desc_cpu_ms", 0))
                   for b in [b for b in r.get("buckets", []) if b.get("p", 1) == 1][1:]),
               "window_read_mb": lambda r: _tree_disk_mb(r, "r")}
}


def collect(records):
    """records for one scenario -> {metric: [values per rep]}, plus advisory means."""
    out, adv = {}, {}
    for r in records:
        for m, ex in EXTRACTORS.get(r["scenario"], {}).items():
            if m == "submit_echo_max_ms" and r.get("submit_timing") is False:
                continue
            v = ex[0](r)
            if isinstance(v, (int, float)):
                out.setdefault(m, []).append(v)
        for m, fn in ADVISORY.get(r["scenario"], {}).items():
            v = fn(r)
            if isinstance(v, (int, float)):
                adv.setdefault(m, []).append(v)
    return out, adv


def compare(scenario, metrics, budgets, only=None):
    rows, failures = [], []
    for m in sorted(EXTRACTORS.get(scenario, {})):
        if only is not None and m not in only:
            continue
        values = metrics.get(m, [])
        mode = EXTRACTORS[scenario][m][3][0]
        if not values:
            if m == "submit_echo_max_ms":
                rows.append((scenario, m, None, None, None, "SKIP (submit-timing marks absent from binary)"))
                continue
            # Fail closed for an unmeasured gated metric too (e.g. keystroke
            # probing never produced a sample): an absent observation is not
            # evidence of health.
            rows.append((scenario, m, None, None, None, "FAIL (metric never measured)"))
            failures.append((scenario, m, None, None, None))
            continue
        measured = aggregate(mode, values)
        # Flat/non-object budget values (malformed file, hand edit) fail
        # closed as "no budget" instead of crashing with AttributeError.
        spec = budgets.get(scenario, {}).get(m)
        limit = spec.get("limit") if isinstance(spec, dict) else None
        if limit is None:
            # Fail closed: a metric with no budget entry is ungated, and the
            # sanctioned escape hatch is regenerating budgets deliberately —
            # never a silent pass because a key went missing or was renamed.
            rows.append((scenario, m, measured, None, None, "FAIL (no budget; run pnpm run perf:budgets)"))
            failures.append((scenario, m, measured, None, None))
            continue
        ratio = measured / limit if limit else float("inf")
        status = "PASS" if measured <= limit else f"FAIL ({ratio:.2f}x limit)"
        if measured <= 0 and not zero_ok(scenario, m):
            # Zero means the backend did not report a gated metric. Do not
            # convert a broken sampler into a passing measurement.
            status = "FAIL (counter reads zero; runner/kernel does not report it)"
            failures.append((scenario, m, measured, limit, None))
        elif measured > limit:
            failures.append((scenario, m, measured, limit, ratio))
        rows.append((scenario, m, measured, limit, ratio, status))
    # Budget keys this gate does not know: rename drift in the other direction.
    # Keys are validated before rendering: budgets.json is PR-controlled, and
    # its keys reach the CI step summary — a hostile key never prints raw.
    for m in budgets.get(scenario, {}):
        if m not in EXTRACTORS.get(scenario, {}) and not str(m).startswith("_"):
            safe = re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", str(m))
            label = m if safe else "<invalid budget key>"
            rows.append((scenario, label, None, budgets[scenario][m].get("limit"), None, "FAIL (unknown budget key)"))
            failures.append((scenario, label, None, budgets[scenario][m].get("limit"), None))
    return rows, failures


def load_runs(path, out_dir):
    """Parse a scenario's JSONL, tolerating a truncated final line from a killed run."""
    records = []
    if not os.path.exists(path):
        return records
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                print(f"[gate] warning: truncated record at end of {path}", file=sys.stderr)
    return records


def reconcile_mode_mismatch(records):
    """Return a reason when a rep reconciled in a different mode than requested.

    The ledger budgets are calibrated against one reconciliation
    implementation. A rep that fell back to the other one measures a
    different system, so its numbers are not comparable to the budgets even
    when they fit: the lane would pass without exercising what it gates.
    An unobserved mode is a mismatch too — the rep cannot prove it ran the
    requested implementation.
    """
    for record in records:
        requested = record.get("reconcile_mode_requested")
        if not requested:
            continue
        observed = record.get("reconcile_mode")
        if observed != requested:
            observation = record.get("reconcile_mode_observation") or "unobserved"
            return (f"requested {requested} reconciliation but observed "
                    f"{observed or 'none'} ({observation})")
    return None


def _calibration_mode(records_by_scenario):
    """The reconciliation mode these records were measured in, or None.

    A run that requested no mode leaves this unknown: the records predate the
    mode contract, so nothing can be asserted about how they reconciled.
    """
    modes = set()
    for records in records_by_scenario.values():
        for record in records:
            requested = record.get("reconcile_mode_requested")
            if requested:
                modes.add(requested)
    if len(modes) == 1:
        return modes.pop()
    return None


def run_scenarios(binary, scenarios, args, out_dir):
    """Run each scenario; a failed scenario does not abort the others.

    The gate's whole point is diagnosing failures, so one broken scenario
    must not discard the report or the measurements of the rest. A scenario
    whose subprocess exited non-zero (or that recorded a failed rep) is
    reported as failed even when its surviving reps pass budgets — a failed
    rep never hides behind a green median.
    """
    by_scenario, failed = {}, set()
    for sc in scenarios:
        runs = os.path.join(out_dir, f"{sc}.jsonl")
        if os.path.exists(runs):
            os.remove(runs)
        cmd = [sys.executable, os.path.join(HERE, "scenarios.py"), "--binary", binary,
               "--scenario", sc, "--out", runs, "--reps", str(args.reps),
               "--idle", str(args.idle), "--stuck", str(args.stuck), "--session-mb", str(args.session_mb),
               "--workroot", os.path.join(out_dir, f"root-{sc}")]
        if args.expect_version:
            cmd += ["--expect-version", args.expect_version]
        print(f"[gate] {sc}: {' '.join(cmd)}", flush=True)
        def cancel(signum, _frame):
            signal.signal(signum, signal.SIG_DFL)
            raise SystemExit("perf gate cancelled")
        previous = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
        for sig in previous:
            signal.signal(sig, cancel)
        driver = None
        owned = set()
        try:
            driver = subprocess.Popen(cmd, start_new_session=True)
            owned = {driver.pid}
            owned.update(descendant_process_groups(driver.pid))
            returncode = reap_process_tree(driver, scenario_timeout(sc, args.reps), owned)
        finally:
            if driver is not None:
                reap_process_tree(driver, 0, owned, force=True)
            for sig, handler in previous.items():
                signal.signal(sig, handler)
        records = load_runs(runs, out_dir)
        if returncode != 0 or any(not r.get("ok", False) for r in records):
            failed.add(sc)
            failed_recs = [r for r in records if not r.get("ok", False)]
            detail = failed_recs[-1].get("error") if failed_recs else f"exit code {returncode}"
            print(f"[gate] {sc} FAILED: {detail}", file=sys.stderr)
        by_scenario[sc] = records
    return by_scenario, failed


def _meta(binary_version, git_binary, reps):
    """Calibration context: what machine and tree produced these budgets."""
    import platform
    import subprocess as sp
    meta = {"headroom": "per-metric, from measured run-to-run spread (see gate.py)", "calibrated": binary_version,
            "git": git_binary, "reps": reps,
            "arch": platform.machine(), "macos": platform.mac_ver()[0],
            "note": "regenerated by pnpm run perf:budgets; review the diff"}
    try:
        meta["commit"] = sp.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True,
                                 cwd=HERE, timeout=10).stdout.strip()
    except Exception:
        pass
    for env in ("RUNNER_NAME", "ImageOS", "RUNNER_ARCH"):
        if os.environ.get(env):
            meta[env.lower()] = os.environ[env]
    return meta


def markdown(rows, advisory, ctx):
    import re as _re

    def clean(v):
        # Every cell that can carry a string from outside the gate (version,
        # git, budget keys) goes through here: control chars (incl. newlines)
        # strip, backticks and pipes neutralise code spans and table breaks.
        return (_re.sub(r"[\x00-\x1f\x7f]", "", str(v))
                .replace("`", "'").replace("|", "/").replace("<", "\u2039").replace(">", "\u203a"))[:120]

    lines = ["## Perf gate", "", f"binary `{clean(ctx.get('version', '?'))}` — `{clean(ctx.get('git', '?'))}`", ""]
    lines += ["| scenario | metric | measured | limit | ratio | status |", "|---|---|---|---|---|---|"]
    for sc, m, measured, limit, ratio, status in rows:
        def fmt(v):
            return "—" if v is None else (f"{v:,.0f}" if abs(v or 0) >= 1000 else f"{v:,.2f}")
        lines.append(f"| {clean(sc)} | {clean(m)} | {fmt(measured)} | {fmt(limit)} | "
                     f"{'—' if ratio is None else f'{ratio:.2f}'} | {clean(status)} |")
    if advisory:
        lines += ["", "Advisory (never gated):"]
        for sc, ms in advisory.items():
            for m, v in ms.items():
                lines.append(f"- {sc}.{m}: {v:,.2f} (median)")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", default=os.path.join(os.path.dirname(HERE), "..", "dist", "bin", "kimchi"))
    ap.add_argument("--budgets", default=DEFAULT_BUDGETS)
    ap.add_argument("--out", default=None, help="runs directory (default: <temp>/kimchi-perf-gate; must be outside any kimchi project)")
    ap.add_argument("--reps", type=int, default=NIGHTLY_REPS)
    ap.add_argument("--scenarios", default=DEFAULT_SCENARIOS,
                    help="comma list or group alias: standard, all")
    ap.add_argument("--idle", type=float, default=90.0)  # whole 30s pass periods
    ap.add_argument("--stuck", type=float, default=60.0,
                    help="idle stuck-queue phase window (s): retries retired past the window, work must collapse")
    ap.add_argument("--session-mb", type=int, default=31)
    ap.add_argument("--calibrate", action="store_true", help="rewrite budgets.json from this run")
    ap.add_argument("--allow-budget-increase", action="store_true",
                    help="explicitly approve previously reviewed limit increases (otherwise refused)")
    ap.add_argument("--allow-stale-generations", action="store_true",
                    help="with --selfcheck: report, but do not fail on, a stale committed budget generation "
                         "(the calibrate dispatch replaces it; ordinary checks stay fatal)")
    ap.add_argument("--dry-run", action="store_true", help="classify --runs JSONL files, no execution")
    ap.add_argument("--runs", default=None, help="with --dry-run: comma list of JSONL files")
    ap.add_argument("--expect-version", default=None, help="passed to scenarios.py; refuse other self-reported versions")
    ap.add_argument("--selfcheck", action="store_true",
                    help="contract-test the classifier on synthetic records (no binary needed)")
    args = ap.parse_args()
    if args.selfcheck:
        sys.exit(run_selfcheck(args.allow_stale_generations))
    scenarios = parse_scenarios(args.scenarios)

    if args.dry_run and args.calibrate:
        raise SystemExit("refusing --calibrate on --dry-run: calibration requires an exact source measurement")
    if args.dry_run:
        records = []
        for f in (args.runs or "").split(","):
            if f:
                records += load_runs(f, None)
        budgets = json.load(open(args.budgets))
        if any(sc in scenarios for sc in LEDGER_SCENARIOS):
            ledger_records = [r for r in records if r.get("scenario") in LEDGER_SCENARIOS]
            mismatch = generation_mismatch(ledger_records, budgets)
            if mismatch is None and ledger_records:
                mismatch = measurement_identity_mismatch(ledger_records)
            if mismatch is not None:
                raise SystemExit(mismatch)
        expected_tier = budgets.get("_meta", {}).get("counter")
        if not expected_tier:
            raise SystemExit("budgets lack _meta.counter; refusing to classify without a counter tier")
        all_rows, all_adv, failures = [], {}, []
        for sc in scenarios:
            recs = [r for r in records if r.get("scenario") == sc and r.get("ok", False)]
            if not recs:
                failures.append((sc, "records", None, None, None))
                all_rows.append((sc, "records", None, None, None, "FAIL (no records)"))
                continue
            tiers = tier_mismatch(recs, expected_tier)
            if tiers is not None:
                failures.append((sc, "counter-tier", None, None, None))
                all_rows.append((sc, "counter-tier", None, None, None,
                                 f"FAIL (measured {tiers} but budgets calibrated on {expected_tier})"))
                continue
            mode_mismatch = reconcile_mode_mismatch(recs)
            if mode_mismatch is not None:
                failures.append((sc, "reconcile-mode", None, None, None))
                all_rows.append((sc, "reconcile-mode", None, None, None,
                                 f"FAIL ({mode_mismatch})"))
                continue
            metrics, adv = collect(recs)
            rows, fails = compare(sc, metrics, budgets)
            all_rows += rows
            failures += fails
            if adv:
                all_adv[sc] = {m: statistics.median(v) for m, v in adv.items()}
        print(markdown(all_rows, all_adv, {}))
        sys.exit(1 if failures else 0)

    binary = os.path.abspath(args.binary)
    if not os.path.isfile(binary):
        raise SystemExit(f"binary not found: {binary} (run pnpm run build:binary)")
    # Never inside a project: an ancestor directory holding .kimchi triggers
    # the project-trust prompt and the ready marker never appears. That includes
    # this repo itself, and a shared fixed dir would let two concurrent local
    # runs delete each other's workroots — hence a unique dir per invocation.
    out_dir = os.path.abspath(args.out or tempfile.mkdtemp(prefix="kimchi-perf-gate-"))
    probe = out_dir
    while True:
        if os.path.exists(os.path.join(probe, ".kimchi")):
            raise SystemExit(f"runs directory is inside a kimchi project (trust prompt): {out_dir}")
        if os.path.dirname(probe) == probe:
            break
        probe = os.path.dirname(probe)
    os.makedirs(out_dir, exist_ok=True)
    print(f"[gate] runs directory: {out_dir}", flush=True)

    ledger_scenarios = [sc for sc in scenarios if sc in LEDGER_SCENARIOS]
    if ledger_scenarios and not args.calibrate:
        mismatch = generation_mismatch([], json.load(open(args.budgets)))
        if mismatch is not None:
            raise SystemExit(mismatch)
    if ledger_scenarios:
        missing_identity = [key for key in ("KIMCHI_PERF_SOURCE_SHA", "KIMCHI_PERF_HARNESS_SHA")
                            if not os.environ.get(key)]
        if missing_identity:
            raise SystemExit(f"missing measurement identity environment: {', '.join(missing_identity)}; "
                             "set these before running the ledger scenarios")
    by_scenario, failed_scenarios = run_scenarios(binary, scenarios, args, out_dir)
    if ledger_scenarios and not args.calibrate and any(by_scenario.get(sc) for sc in ledger_scenarios):
        with open(args.budgets) as f:
            budget = json.load(f)
        for sc in ledger_scenarios:
            recs = by_scenario.get(sc) or []
            if not recs:
                continue
            mismatch = generation_mismatch(recs, budget)
            if mismatch is None:
                mismatch = measurement_identity_mismatch(recs)
            if mismatch is not None:
                raise SystemExit(mismatch)

    ctx = {}
    versions = set()
    for recs in by_scenario.values():
        for r in recs:
            if r.get("version"):
                versions.add(r["version"])
        if recs and not ctx:
            ctx = {"version": recs[0].get("version"), "git": recs[0].get("git")}
    if len(versions) > 1:
        print(f"PERF GATE FAILED: binary reported different versions across runs: {sorted(versions)}",
              file=sys.stderr)
        sys.exit(1)

    if args.calibrate:
        for sc in ledger_scenarios:
            if sc in by_scenario:
                mismatch = measured_generation_mismatch(by_scenario[sc])
                if mismatch is not None:
                    raise SystemExit(mismatch)
        # A failed rep (scenario crashed, cgroup join failed, ...) must never
        # be folded into budgets: its partial counters would silently lower
        # every limit. Calibrate from a fully green run only.
        if failed_scenarios:
            raise SystemExit(f"refusing to calibrate: failed scenario(s): {', '.join(sorted(failed_scenarios))}; "
                             "fix the failure before regenerating budgets")
        ok_by_scenario = {sc: [r for r in recs if r.get("ok", False)]
                          for sc, recs in by_scenario.items()}
        empty = [sc for sc, recs in ok_by_scenario.items() if not recs]
        if empty:
            raise SystemExit(f"refusing to calibrate: no passing records for {', '.join(empty)}; "
                             "fix the scenario before regenerating budgets")
        if args.reps != 2 or any(len(recs) != args.reps for recs in ok_by_scenario.values()):
            raise SystemExit("refusing to calibrate: require exactly two complete passing repetitions per scenario")
        tiers = {r.get("counter") for recs in ok_by_scenario.values() for r in recs}
        if len(tiers) > 1:
            raise SystemExit(f"refusing to calibrate: runs mixed work-counter tiers {sorted(tiers)}; "
                             "fix the sampler before regenerating budgets")
        if not tiers or None in tiers:
            raise SystemExit("refusing to calibrate: records lack a work-counter tier; "
                             "a hidden sampler regression must not stamp a bogus _meta.counter")
        previous = json.load(open(args.budgets))
        # A scenario whose budgets were calibrated on an older measurement
        # generation is not comparable against those limits: the whole point
        # of bumping a generation is that the old limits no longer describe
        # the measurement, so comparing would deadlock the recalibration the
        # bump exists to request. Skip them here; the write below replaces
        # their limits and stamps the new generation, where --allow-budget-
        # increase and review still gate any raise.
        re_baselined = {}
        for sc, recs in ok_by_scenario.items():
            generation = LEDGER_GENERATIONS.get(sc)
            if generation is not None and previous.get("_meta", {}).get(generation[1]) != generation[0]:
                # Stale limits describe a different measurement, so comparing
                # RATIO work/read budgets against them would deadlock the
                # recalibration the bump exists to request. The scenario is
                # not dropped wholesale, though: every rep must still produce
                # a complete measurement, and the generation-independent ABS
                # detectors (failed passes, missing indexes, resource
                # ceilings) still gate before anything is written.
                re_baselined[sc] = generation[1]
                abs_only = {m for m, meta in EXTRACTORS[sc].items() if meta[3][0] == ABS}
                for record in recs:
                    metrics, _ = collect([record])
                    missing = sorted(m for m in EXTRACTORS[sc]
                                     if m != "submit_echo_max_ms" and m not in metrics)
                    if missing:
                        raise SystemExit(f"refusing to calibrate {sc}: a rep never measured {missing}")
                    failures = compare(sc, metrics, previous, only=abs_only)[1]
                    if failures:
                        raise SystemExit(f"refusing to calibrate because the exact source failed its guards: {sc}: {failures}")
                continue
            for record in recs:
                metrics, _ = collect([record])
                failures = compare(sc, metrics, previous)[1]
                if failures:
                    raise SystemExit(f"refusing to calibrate because the exact source failed its guards: {sc}: {failures}")
        if re_baselined:
            print("[gate] re-baselining scenarios with stale budget generations: "
                  + ", ".join(f"{sc} (budgets pinned to an older {key})" for sc, key in sorted(re_baselined.items())),
                  flush=True)
        # A rep that reconciled in a different implementation than the one
        # requested measures a different system. Stamping its numbers into
        # the budgets would calibrate the limits against the wrong
        # implementation, so the calibration refuses it.
        mode_mismatch = reconcile_mode_mismatch(
            [record for recs in ok_by_scenario.values() for record in recs])
        if mode_mismatch is not None:
            raise SystemExit(f"refusing to calibrate: {mode_mismatch}")
        budgets = {"_meta": _meta(ctx.get("version", "?"), ctx.get("git", "?"), args.reps)}
        budgets["_meta"]["counter"] = sorted(tiers)[0]
        ledger_records = [r for sc in LEDGER_SCENARIOS for r in by_scenario.get(sc, [])]
        if ledger_records:
            mismatch = measurement_identity_mismatch(ledger_records)
            if mismatch is not None:
                raise SystemExit(f"refusing to calibrate: {mismatch}")
        # The budgets record the reconciliation mode they were calibrated
        # against. A calibration that measured a different implementation
        # would replace limits every later run is compared against, so it is
        # refused rather than written and reviewed by eye.
        calibration_mode = _calibration_mode(ok_by_scenario)
        previous_mode = previous.get("_meta", {}).get("reconcile_mode")
        if calibration_mode is not None and previous_mode is not None and calibration_mode != previous_mode:
            raise SystemExit(
                f"refusing to calibrate: measured {calibration_mode} reconciliation but the budgets "
                f"were calibrated against {previous_mode}; recalibrating would replace limits that "
                f"were measured against a different implementation")
        if calibration_mode is None and previous_mode is not None:
            # The run requested no mode, so nothing is known about how it
            # reconciled. Rewriting mode-labelled budgets with unlabelled
            # ones would drop the label and disarm the check for every
            # later calibration, so the label is carried forward.
            budgets["_meta"]["reconcile_mode"] = previous_mode
        ledger_record = ledger_records[0] if ledger_records else {}
        if calibration_mode is not None:
            budgets["_meta"]["reconcile_mode"] = calibration_mode
        for sc, (_, meta_key) in LEDGER_GENERATIONS.items():
            recs = by_scenario.get(sc, [])
            if recs:
                budgets["_meta"][meta_key] = recs[0]["fixture_generation"]
            elif meta_key in previous.get("_meta", {}):
                budgets["_meta"][meta_key] = previous["_meta"][meta_key]
        if ledger_records:
            budgets["_meta"]["source_sha"] = ledger_record["source_sha"]
            budgets["_meta"]["harness_sha"] = ledger_record["harness_sha"]
        else:
            for key in ("source_sha", "harness_sha", "reconcile_mode"):
                if key in previous.get("_meta", {}):
                    budgets["_meta"][key] = previous["_meta"][key]
        for sc, recs in ok_by_scenario.items():
            metrics, _ = collect(recs)
            missing = [m for m in EXTRACTORS[sc]
                       if not metrics.get(m) and not (m == "submit_echo_max_ms" and all(
                           not record.get("submit_timing") for record in recs))]
            if missing:
                raise SystemExit(f"refusing to calibrate: {sc} never measured {', '.join(missing)}")
            # A zero reading means the counter did not fire (broken backend
            # that still produced ok records): calibrating a zero limit would
            # fail every subsequent run with a misleading signal. Refuse.
            zero = [m for m in EXTRACTORS[sc]
                    if metrics.get(m) and max(metrics[m]) <= 0 and m != "keylat_over_100ms"
                    and not zero_ok(sc, m)]
            if zero:
                raise SystemExit(f"refusing to calibrate: {sc} read zero for {', '.join(zero)}; "
                                 "fix the counter before regenerating budgets")
            section = {}
            for m in EXTRACTORS[sc]:
                if m in metrics:
                    section[m] = {"limit": budget_limit(sc, m, metrics[m]),
                                  "budget_note": EXTRACTORS[sc][m][2]}
                elif m == "submit_echo_max_ms":
                    prior = previous.get(sc, {}).get(m)
                    section[m] = prior if isinstance(prior, dict) else {
                        "limit": EXTRACTORS[sc][m][3][1],
                        "budget_note": EXTRACTORS[sc][m][2],
                    }
            budgets[sc] = section
        # Rewrite every measured scenario; unmeasured scenarios keep their limits.
        written = {**previous, "_meta": budgets["_meta"]}
        for sc in ok_by_scenario:
            written[sc] = budgets[sc]
        budgets = written
        increases = []
        for sc, metrics in budgets.items():
            if sc == "_meta":
                continue
            for metric, body in metrics.items():
                previous_limit = previous.get(sc, {}).get(metric, {}).get("limit")
                if isinstance(previous_limit, (int, float)) and body["limit"] > previous_limit:
                    increases.append(f"{sc}.{metric}: {previous_limit} -> {body['limit']}")
        if increases and not args.allow_budget_increase:
            raise SystemExit("refusing to increase budgets without --allow-budget-increase:\n  " +
                             "\n  ".join(increases))
        with open(args.budgets, "w", encoding="utf-8") as f:
            f.write(dump_budgets(budgets))
        print(f"[gate] calibrated budgets written to {args.budgets}")
        return

    budgets = json.load(open(args.budgets))
    all_rows, all_adv, failures = [], {}, []
    # The tier guard compares this run's counter against the one the budgets
    # were calibrated on; a budgets file without a tier would let the guard
    # pass vacuously, so its absence is a failure, not a skip.
    expected_tier = budgets.get("_meta", {}).get("counter")
    if not expected_tier:
        raise SystemExit("budgets lack _meta.counter; refusing to compare without a counter tier")
    for bsc in budgets:
        if bsc != "_meta" and bsc not in EXTRACTORS:
            all_rows.append((bsc, "-", None, None, None, "FAIL (unknown budget scenario)"))
            failures.append((bsc, "-", None, None, None))
    for sc in scenarios:
        recs = [r for r in by_scenario[sc] if r.get("ok", False)]
        if not recs:
            failures.append((sc, "records", None, None, None))
            all_rows.append((sc, "records", None, None, None, "FAIL (no records; scenario did not complete)"))
            continue
        metrics, adv = collect(recs)
        rows, fails = compare(sc, metrics, budgets)
        all_rows += rows
        failures += fails
        if adv:
            all_adv[sc] = {m: statistics.median(v) for m, v in adv.items()}
        if sc in failed_scenarios:
            failures.append((sc, "reps", None, None, None))
            all_rows.append((sc, "reps", None, None, None,
                             "FAIL (a rep failed; surviving reps are advisory until fixed)"))
        tiers = tier_mismatch(recs, expected_tier)
        if tiers is not None:
            # The budgets were calibrated on one work counter and this run
            # measured another — the numbers are not comparable; that is a
            # broken counter (perf_event_paranoid?), never a pass.
            failures.append((sc, "counter-tier", None, None, None))
            all_rows.append((sc, "counter-tier", None, None, None,
                             f"FAIL (measured {tiers} but budgets calibrated on {expected_tier})"))
        mode_mismatch = reconcile_mode_mismatch(recs)
        if mode_mismatch is not None:
            # The rep reconciled in a different implementation than the one
            # the budgets were calibrated against: passing it would gate a
            # lane that never ran the measured path.
            failures.append((sc, "reconcile-mode", None, None, None))
            all_rows.append((sc, "reconcile-mode", None, None, None,
                             f"FAIL ({mode_mismatch})"))
    report = markdown(all_rows, all_adv, ctx)
    print(report)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as f:
            f.write(report + "\n")
    if failures:
        print(f"\nPERF GATE FAILED: {len(failures)} metric(s) over budget", file=sys.stderr)
        sys.exit(1)
    print("\nPERF GATE PASSED")


if __name__ == "__main__":
    main()
