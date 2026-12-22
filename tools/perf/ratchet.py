#!/usr/bin/env python3
"""Weekly perf budget ratchet.

Loads the nightly perf-gate runs, drops invalid nights, and lowers the limits
in budgets.json when the week shows a clear improvement. It also writes the
history line, the PR body and the job summary.
"""
from __future__ import annotations

import argparse
import copy
import datetime
import json
import math
import os
import statistics
import subprocess
import sys
from collections import Counter
from dataclasses import dataclass, field
from typing import Callable

# Running the script puts its folder on sys.path, so gate imports directly.
from gate import (ABS, ADD, EXTRACTORS, NIGHTLY_REPS, RATCHET_EXCLUDED, RATCHET_STEP,
                  aggregate, collect, dump_budgets, budget_limit, reconcile_mode_mismatch)

# Cover every gated scenario; fixed detectors (cold, ABS metrics) stay unchanged.
SCENARIOS = ("session", "resume", "idle", "ledger") + tuple(
    sc for sc in EXTRACTORS if sc not in ("session", "resume", "idle", "ledger"))
MIN_VALID_NIGHTS = 5


class RatchetError(Exception):
    """Raised for fatal errors that should exit with code 1."""


@dataclass
class Night:
    run_id: str
    head_sha: str
    created_at: str         # ISO 8601 from the GitHub API
    url: str
    records: dict[str, list[dict]] = field(default_factory=dict)
    # records: scenario -> list of rep records; a missing key means no data


def load_nights(artifacts_dir: str, index_path: str) -> list[Night]:
    """Load nights from an index JSON and artifact directory.

    index_path contains a JSON list of {"run_id", "head_sha", "created_at", "url"}.
    Artifacts live at <artifacts_dir>/<run_id>/<scenario>.jsonl.
    Returns nights sorted ascending by created_at.
    A truncated final JSONL line is tolerated, like gate.load_runs does. Any
    other malformed line raises RatchetError naming the file and line.
    """
    with open(index_path, encoding="utf-8") as f:
        entries = json.load(f)

    nights = []
    for entry in entries:
        run_id = entry["run_id"]
        night = Night(
            run_id=run_id,
            head_sha=entry["head_sha"],
            created_at=entry["created_at"],
            url=entry["url"],
        )
        run_dir = os.path.join(artifacts_dir, run_id)
        for sc in SCENARIOS:
            path = os.path.join(run_dir, f"{sc}.jsonl")
            recs = _read_jsonl(path, sc)
            if recs:
                night.records[sc] = recs
        nights.append(night)

    nights.sort(key=lambda n: n.created_at)
    return nights


def _read_jsonl(path: str, scenario: str) -> list[dict]:
    """Parse a scenario file more strictly than gate.load_runs.

    gate.load_runs drops every unparsable line, but only a cut-off final line
    is expected (a killed run). Anything else means a broken artifact, and
    skipping it would quietly change the week's numbers.
    """
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        lines = [(i, ln.strip()) for i, ln in enumerate(f, 1) if ln.strip()]
    records = []
    for pos, (lineno, text) in enumerate(lines):
        where = f"{path} line {lineno}"
        try:
            rec = json.loads(text)
        except json.JSONDecodeError:
            if pos == len(lines) - 1:
                continue
            raise RatchetError(f"malformed artifact: {where} is not valid JSON")
        if not isinstance(rec, dict):
            raise RatchetError(f"malformed artifact: {where} is not a JSON object")
        if rec.get("scenario") != scenario:
            raise RatchetError(
                f"malformed artifact: {where} has scenario "
                f"{rec.get('scenario')!r}, expected {scenario!r}"
            )
        records.append(rec)
    return records


def night_values(night: Night) -> dict[tuple[str, str], float]:
    """Aggregate gated metrics for one night across its reps.

    Returns {(scenario, metric): float} for every metric EXTRACTORS knows
    about in SCENARIOS that produced at least one value.
    RATIO metrics: median across reps (central tendency, noise-resistant).
    ADD or ABS metrics: max across reps (conservative for discrete counters
    and coarse detectors).
    """
    result: dict[tuple[str, str], float] = {}
    for sc in SCENARIOS:
        if sc not in night.records:
            continue
        per_metric, _ = collect(night.records[sc])
        for metric, vals in per_metric.items():
            if not vals:
                continue
            result[(sc, metric)] = aggregate(EXTRACTORS[sc][metric][3][0], vals)
    return result


def _sorted_reps(reps: list) -> list:
    """Sort rep IDs for an error message: ints in numeric order, then the rest."""
    return sorted(reps, key=lambda r: (0, r, "") if type(r) is int else (1, 0, repr(r)))


def invalid_reason(
    night: Night,
    meta: dict,
    common_cpu: str | None,
    is_current: bool,
) -> str | None:
    """Return the first reason this night cannot be compared, or None if valid.

    Checks run in a fixed order; the first match wins.
    is_current is a plain bool: True when the night's sha descends from
    the latest budgets.json commit, False otherwise. common_cpu=None skips
    check 5.
    A valid night has exactly NIGHTLY_REPS reps per scenario with unique IDs
    (check 2a) and a finite positive value in every rep for each ratcheted
    metric (check 2b). Run conclusion is not checked. An over-budget value can
    only raise the week max, and a failed scenario already shows as a failed
    or missing rep.
    """
    # Check 1: every scenario must be present.
    for sc in SCENARIOS:
        if sc not in night.records:
            return f"missing scenario: {sc}"

    # Check 2: every rep must have succeeded. Fail closed like gate.py: a rep
    # without ok=true is not proven good.
    for sc in SCENARIOS:
        if any(rec.get("ok") is not True for rec in night.records[sc]):
            return f"failed rep in {sc}"

    # Check 2a: every scenario must have exactly NIGHTLY_REPS reps with unique
    # sequential IDs [0, 1, ..., NIGHTLY_REPS-1]. Covers missing reps,
    # duplicate IDs and a missing rep field. A bool is not a rep ID, even
    # though True == 1 in Python.
    for sc in SCENARIOS:
        reps = [rec.get("rep") for rec in night.records[sc]]
        if not all(type(r) is int for r in reps) or sorted(reps) != list(range(NIGHTLY_REPS)):
            return f"incomplete reps in {sc}: got {_sorted_reps(reps)}, want {NIGHTLY_REPS}"

    # The ledger profiles are generation-scoped, like the gate's own comparison.
    for scenario, meta_key in (("ledger", "ledger_generation"),
                               ("ledger_work", "ledger_work_generation")):
        expected_generation = meta.get(meta_key)
        for rec in night.records.get(scenario, []):
            if rec.get("fixture_generation") != expected_generation:
                return (f"{scenario} generation {rec.get('fixture_generation')!r}, "
                        f"budgets use {expected_generation!r}")

    # A rep that reconciled in a different implementation than the one
    # requested measures a different system, so its numbers cannot inform a
    # limit calibrated against the requested one. The gate refuses the same
    # rep; the ratchet must refuse the night for the same reason.
    mode_mismatch = reconcile_mode_mismatch([rec for sc in SCENARIOS for rec in night.records[sc]])
    if mode_mismatch is not None:
        return f"reconcile mode mismatch: {mode_mismatch}"

    # Check 2b: every ratcheted metric must be present and positive and finite
    # in every rep. Only RATCHET_STEP metrics are checked because they are the
    # only limits the ratchet lowers; ADD/ABS counts can legitimately be 0.
    for sc in SCENARIOS:
        per_metric, _ = collect(night.records[sc])
        for metric in RATCHET_STEP.get(sc, {}):
            vals = per_metric.get(metric, [])
            if len(vals) != NIGHTLY_REPS:
                return f"missing {sc}.{metric} in some reps"
            for v in vals:
                if not (math.isfinite(v) and v > 0):
                    return f"bad value for {sc}.{metric}: {v}"

    recs = [rec for sc in SCENARIOS for rec in night.records[sc]]

    # Check 3: counter tier must match the budgets calibration tier.
    expected_counter = meta.get("counter")
    for rec in recs:
        if rec.get("counter") != expected_counter:
            return f"counter {rec.get('counter')}, budgets use {expected_counter}"

    # Checks 4 and 5: CPU arch must match the calibration arch, and CPU model
    # the most common model across valid nights (skipped while unknown).
    hosts = [rec.get("host") or {} for rec in recs]
    expected_arch = meta.get("arch")
    for host in hosts:
        if host.get("arch") != expected_arch:
            return f"arch {host.get('arch')}, budgets use {expected_arch}"
    if common_cpu is not None:
        for host in hosts:
            if host.get("cpu_model") != common_cpu:
                return f"cpu {host.get('cpu_model')}, most nights use {common_cpu}"

    # Check 6: the night must have been measured after the latest budgets change.
    if not is_current:
        return "measured before the latest budgets.json change"

    return None


def split_nights(
    nights: list[Night],
    meta: dict,
    is_current: Callable[[str], bool],
) -> tuple[list[Night], list[tuple[Night, str]]]:
    """Partition nights into valid and invalid.

    common_cpu is derived from nights that pass checks 1-4 only, so cpu
    outliers are caught relative to the majority rather than a fixed value.
    Returns (valid_nights, [(night, reason), ...]) preserving input order.
    """
    # First pass: find nights that pass checks 1-4 to establish common_cpu.
    # Pass common_cpu=None to skip check 5, True to skip check 6.
    passing_1_to_4 = [
        n for n in nights
        if invalid_reason(n, meta, None, True) is None
    ]

    # One vote per night. Check 1 guarantees every scenario has records.
    cpu_counts = Counter(
        cpu for n in passing_1_to_4
        if (cpu := (n.records[SCENARIOS[0]][0].get("host") or {}).get("cpu_model"))
    )
    common_cpu = cpu_counts.most_common(1)[0][0] if cpu_counts else None

    valid: list[Night] = []
    invalid: list[tuple[Night, str]] = []
    for n in nights:
        # git runs only for nights that pass checks 1-5.
        reason = invalid_reason(n, meta, common_cpu, True)
        if reason is None:
            reason = invalid_reason(n, meta, common_cpu, is_current(n.head_sha))
        if reason is None:
            valid.append(n)
        else:
            invalid.append((n, reason))

    return valid, invalid


@dataclass
class Decision:
    """Ratchet decision for one (scenario, metric) pair."""

    scenario: str
    metric: str
    current: float | None      # None when budgets has no usable entry
    new: float | None          # equals current unless lowered
    week_max: float | None
    week_median: float | None
    reason: str

    @property
    def lowered(self) -> bool:
        """True only when new < current (both non-None)."""
        return self.new is not None and self.current is not None and self.new < self.current

    @property
    def change(self) -> float | None:
        """Relative change (new - current) / current, or None when current is None."""
        if self.current is None:
            return None
        return (self.new - self.current) / self.current


def decide(valid: list[Night], budgets: dict) -> list[Decision]:
    """Return one Decision per metric in EXTRACTORS for every gated scenario.

    Uses week_max (max over nightly values from valid nights) and the
    headroom from EXTRACTORS to propose a new limit. Lowers only when
    proposed <= current * (1 - step). Never mutates budgets.
    """
    # Collect per-(scenario, metric) values across all valid nights.
    nightly: dict[tuple[str, str], list[float]] = {}
    for night in valid:
        for (sc, metric), val in night_values(night).items():
            nightly.setdefault((sc, metric), []).append(val)

    decisions: list[Decision] = []
    for sc in SCENARIOS:
        for metric, extractor_info in EXTRACTORS[sc].items():
            mode = extractor_info[3][0]

            vals = nightly.get((sc, metric))
            week_max_val = max(vals) if vals else None
            week_median_val = statistics.median(vals) if vals else None

            # Read current without mutating budgets.
            entry = (budgets.get(sc) or {}).get(metric)
            if (
                isinstance(entry, dict)
                and isinstance(entry.get("limit"), (int, float))
                and not isinstance(entry.get("limit"), bool)
            ):
                current = float(entry["limit"])
            else:
                current = None

            # Mode checks come first because they describe the metric's
            # design, not the state of data or budgets.
            new = current
            if mode == ABS:
                reason = "fixed detector"
            elif mode == ADD:
                reason = "discrete count"
            elif metric not in RATCHET_STEP.get(sc, {}):
                reason = RATCHET_EXCLUDED.get(sc, {}).get(metric, "not ratcheted")
            elif current is None:
                reason = "no budget"
            elif week_max_val is None:
                reason = "no data"
            else:
                step = RATCHET_STEP[sc][metric]
                proposed = budget_limit(sc, metric, [week_max_val])
                if proposed >= current:
                    reason = "no room"
                # Rounding keeps an exact boundary such as 500*(1-0.07)=465
                # from losing to float error (464.99999999999994).
                elif proposed <= round(current * (1 - step), 9):
                    reason = "lowered"
                    new = float(proposed)
                else:
                    reason = "below min step"

            decisions.append(Decision(
                scenario=sc,
                metric=metric,
                current=current,
                new=new,
                week_max=week_max_val,
                week_median=week_median_val,
                reason=reason,
            ))

    return decisions


def git_is_current(
    repo_root: str,
    budgets_rel: str = "tools/perf/budgets.json",
) -> Callable[[str], bool]:
    """Return a predicate sha -> bool: True if sha descends from the budgets commit.

    Finds the latest commit that touched budgets_rel via git log, then uses
    git merge-base --is-ancestor to check ancestry.
    Exit 0 means the sha is current (True); exit 1 means it predates the
    budgets change (False). Any other exit, including exit 128 for an unknown
    commit in a shallow clone, raises RatchetError with a message mentioning
    fetch-depth: 0 so the caller knows how to fix it.
    """
    result = subprocess.run(
        ["git", "log", "-1", "--format=%H", "--", budgets_rel],
        cwd=repo_root,
        capture_output=True,
        encoding="utf-8",
    )
    if result.returncode != 0:
        raise RatchetError(f"git log exited {result.returncode} in {repo_root!r}: {result.stderr.strip()}")
    budgets_sha = result.stdout.strip()
    if not budgets_sha:
        raise RatchetError(
            f"git log found no commit for {budgets_rel!r} in {repo_root!r}; "
            "is the file tracked? A full clone may be needed: fetch-depth: 0"
        )

    def is_current(sha: str) -> bool:
        proc = subprocess.run(
            ["git", "merge-base", "--is-ancestor", budgets_sha, sha],
            cwd=repo_root,
            capture_output=True,
        )
        if proc.returncode == 0:
            return True
        if proc.returncode == 1:
            return False
        # Exit 128 means an unknown commit: a shallow clone, or a commit
        # that is no longer on master after a history rewrite.
        raise RatchetError(
            f"git merge-base exited {proc.returncode} while checking {sha!r}; "
            "the commit is not in this checkout. Check that the checkout uses "
            "fetch-depth: 0. If it does, the commit is no longer on master "
            "(history rewrite): wait until that night leaves the 7-day window."
        )

    return is_current


def run_week(today: datetime.date) -> str:
    """Return the ISO week label, e.g. 2026-W49, for a run started on today.

    The Monday run reads the nights of the week before, so the label names
    the week of the day before the run.
    """
    year, week, _ = (today - datetime.timedelta(days=1)).isocalendar()
    return f"{year}-W{week:02d}"


def apply_limits(budgets: dict, decisions: list[Decision]) -> dict:
    """Return a deep copy of budgets with only the lowered limits changed.

    Decisions without a usable budget entry never add a key, so the diff
    contains nothing but "limit" lines.
    """
    out = copy.deepcopy(budgets)
    for d in decisions:
        if d.lowered:
            entry = out[d.scenario][d.metric]
            # Keep the original number type so the diff stays one value.
            entry["limit"] = int(d.new) if isinstance(entry["limit"], int) else d.new
    return out


def _as_limit(v: float):
    # Keep integral limits as ints so the file diff shows 27, not 27.0.
    return int(v) if float(v).is_integer() else v


def _round_metric(metric: str, v: float) -> float:
    """1 decimal for MB metrics, 3 significant digits for the rest."""
    if metric.endswith("_mb"):
        return _as_limit(round(v, 1))
    if v == 0:
        return 0
    return _as_limit(round(v, 2 - int(math.floor(math.log10(abs(v))))))


def history_line(
    week: str,
    valid: list[Night],
    decisions: list[Decision],
    counter: str,
    total_nights: int | None = None,
) -> str:
    """One compact JSON object describing this week's lowered metrics."""
    metrics = {}
    for d in decisions:
        if d.lowered:
            metrics[f"{d.scenario}.{d.metric}"] = {
                "before": _as_limit(d.current),
                "after": _as_limit(d.new),
                "week_max": _round_metric(d.metric, d.week_max),
                "week_median": _round_metric(d.metric, d.week_median),
            }
    obj = {
        "week": week,
        "from_sha": valid[0].head_sha[:7],
        "to_sha": valid[-1].head_sha[:7],
        "nights": len(valid) if total_nights is None else total_nights,
        "valid": len(valid),
        "counter": counter,
        "metrics": metrics,
    }
    return json.dumps(obj, separators=(",", ":"))


def _fmt(metric: str, v: float | None) -> str:
    """Human-readable number: G/M suffix from 1e6, else a rounded plain number."""
    if v is None:
        return "n/a"
    if abs(v) >= 1e9:
        return f"{v / 1e9:.2f}G"
    if abs(v) >= 1e6:
        return f"{v / 1e6:.2f}M"
    return str(_round_metric(metric, v))


def _pct(change: float) -> str:
    n = round(change * 100)
    return f"\u2212{abs(n)}%" if n < 0 else f"{n}%"


def _night_lines(valid: list[Night], invalid: list[tuple[Night, str]]) -> list[str]:
    rows = [(n, None) for n in valid] + [(n, why) for n, why in invalid]
    rows.sort(key=lambda r: r[0].created_at)
    lines = []
    for n, why in rows:
        line = f"- [{n.created_at[:10]}]({n.url})"
        if why is not None:
            line += f" (skipped: {why})"
        lines.append(line)
    return lines


def pr_body(valid, invalid, decisions, counter) -> str:
    """PR description for a changed week."""
    lowered = sorted((d for d in decisions if d.lowered), key=lambda d: d.change)
    kept = [d for d in decisions if not d.lowered]
    n = len(lowered)
    total = len(valid) + len(invalid)
    out = [
        f"Master got cheaper. This PR lowers {n} limit{'' if n == 1 else 's'}. "
        "No limit goes up.",
        "",
        # Short lines: the merge queue does not run the perf gate, so this
        # note is the only check, and the reader must see all of it.
        "**Before merging:** the merge queue does not run the perf gate.",
        "Merge only when the `Perf gate` run on this branch is green.",
        "If master changed since that run, update the branch from master",
        "and wait for a new green run.",
        "",
        "| metric | limit | new | change | week max |",
        "|---|---:|---:|---:|---:|",
    ]
    for d in lowered:
        out.append(
            f"| {d.scenario}.{d.metric} | {_fmt(d.metric, d.current)} | "
            f"{_fmt(d.metric, d.new)} | {_pct(d.change)} | {_fmt(d.metric, d.week_max)} |"
        )
    out += [
        "",
        f"{len(valid)}/{total} nights valid \u00b7 master "
        f"{valid[0].head_sha[:7]}..{valid[-1].head_sha[:7]} \u00b7 {counter}",
        "",
        f"<details><summary>Unchanged metrics ({len(kept)})</summary>",
        "",
        "| metric | limit | week max | why kept |",
        "|---|---:|---:|---|",
    ]
    for d in kept:
        out.append(
            f"| {d.scenario}.{d.metric} | {_fmt(d.metric, d.current)} | "
            f"{_fmt(d.metric, d.week_max)} | {d.reason} |"
        )
    out += [
        "",
        "</details>",
        "",
        "<details><summary>How limits are computed</summary>",
        "",
        "new limit = ceil(week max \u00d7 headroom), only when it is lower than the "
        "current limit by at least the metric's step (`RATCHET_STEP` in "
        "`tools/perf/gate.py`). Week max is the highest nightly median over valid nights.",
        "Nights:",
    ]
    out += _night_lines(valid, invalid)
    out += ["</details>", ""]
    return "\n".join(out)


def summary(status, week, valid, invalid, decisions, counter, reason) -> str:
    """Short markdown summary for the job page."""
    out = [
        "## Perf budget ratchet",
        "",
        f"- status: {status}",
        f"- week: {week}",
        f"- nights: {len(valid)} valid of {len(valid) + len(invalid)}",
        f"- counter: {counter}",
    ]
    if status == "skipped":
        out.append(f"- skipped: {reason}")
    lowered = [d for d in decisions if d.lowered]
    if lowered:
        out += ["", "Lowered:"]
        for d in sorted(lowered, key=lambda d: d.change):
            out.append(
                f"- {d.scenario}.{d.metric}: {_fmt(d.metric, d.current)} -> "
                f"{_fmt(d.metric, d.new)} ({_pct(d.change)})"
            )
    if decisions:
        out += [
            "",
            "| metric | limit | new | week max | week median | reason |",
            "|---|---|---|---|---|---|",
        ]
        for d in decisions:
            out.append(
                f"| {d.scenario}.{d.metric} | {_fmt(d.metric, d.current)} | "
                f"{_fmt(d.metric, d.new)} | {_fmt(d.metric, d.week_max)} | "
                f"{_fmt(d.metric, d.week_median)} | {d.reason} |"
            )
    if invalid:
        out += ["", "Invalid nights:"]
        out += _night_lines([], invalid)
    return "\n".join(out) + "\n"


def _write(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def _run(args, is_current) -> None:
    """Do the work; raises RatchetError on bad input."""
    try:
        with open(args.budgets, encoding="utf-8") as f:
            budgets = json.load(f)
        nights = load_nights(args.artifacts, args.index)
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        raise RatchetError(f"cannot read inputs: {type(e).__name__}: {e}")
    # Without these every night fails the counter or arch check, and the
    # week would skip with a reason that hides the real cause.
    meta = budgets.get("_meta") if isinstance(budgets, dict) else None
    for key in ("counter", "arch"):
        if not isinstance(meta, dict) or not meta.get(key):
            raise RatchetError(
                f"budgets.json _meta.{key} is missing; "
                "recalibrate with pnpm run perf:budgets"
            )
    if is_current is None:
        is_current = git_is_current(args.repo_root)

    week = run_week(datetime.date.fromisoformat(args.today))
    counter = meta["counter"]
    valid, invalid = split_nights(nights, meta, is_current)

    decisions: list[Decision] = []
    reason = ""
    if len(valid) < MIN_VALID_NIGHTS:
        status = "skipped"
        reason = f"{len(valid)} valid nights, need {MIN_VALID_NIGHTS}"
    else:
        decisions = decide(valid, budgets)
        status = "changed" if any(d.lowered for d in decisions) else "unchanged"
        if status == "unchanged":
            reason = "no metric has room to drop this week"

    if status == "changed":
        _write(args.budgets, dump_budgets(apply_limits(budgets, decisions)))
        with open(args.history, "a", encoding="utf-8") as f:
            f.write(history_line(week, valid, decisions, counter, len(nights)) + "\n")
        _write(args.pr_body, pr_body(valid, invalid, decisions, counter))
    _write(args.summary,
           summary(status, week, valid, invalid, decisions, counter, reason))

    out_path = os.environ.get("GITHUB_OUTPUT")
    if out_path:
        with open(out_path, "a", encoding="utf-8") as f:
            # The workflow quotes reason in a PR comment; a newline would
            # start a new output key.
            one_line = " ".join(reason.split())
            f.write(f"status={status}\nweek={week}\nreason={one_line}\n")


def main(argv: list[str] | None = None, is_current=None) -> int:
    ap = argparse.ArgumentParser(description="Weekly perf budget ratchet")
    ap.add_argument("--artifacts", required=True)
    ap.add_argument("--index", required=True)
    ap.add_argument("--budgets", required=True)
    ap.add_argument("--history", required=True)
    ap.add_argument("--pr-body", required=True)
    ap.add_argument("--summary", required=True)
    ap.add_argument("--today", required=True)
    ap.add_argument("--repo-root", default=".")
    args = ap.parse_args(argv)
    try:
        _run(args, is_current)
    except (RatchetError, ValueError) as e:
        print(f"[ratchet] error: {' '.join(str(e).split())}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
