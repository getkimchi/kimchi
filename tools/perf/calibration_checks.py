#!/usr/bin/env python3
"""Focused calibration/generation contract checks."""
import copy
import json
import os
import shutil
import sys
import tempfile
import unittest

import fixtures
import gate


def base_record(scenario, rep=0):
    row = {"scenario": scenario, "ok": True, "counter": "cgroup-instructions",
           "version": "fixture", "git": "fixture", "rep": rep,
           "keylat_p95_ms": 5.0, "keylat_max_ms": 7.0, "peak_mem": 100e6}
    if scenario == "session":
        row["total"] = {"instr": 100, "cycles": 0, "cpu_ms": 0, "disk_w": 2e6,
                        "disk_r": 1e6, "logical_w": 0, "peak_mem": 100e6}
        row["think_instr"] = 6e9
        row["submit_timing"] = False
    elif scenario == "skills":
        row["total"] = {"instr": 100, "cycles": 0, "cpu_ms": 0}
        row["prompt"] = {"instr": 100, "cycles": 0, "cpu_ms": 0}
    elif scenario == "resume":
        row["load"] = {"instr": 100, "cycles": 0, "cpu_ms": 0, "disk_r": 5e6}
        row["turn"] = {"instr": 100, "cycles": 0, "cpu_ms": 0}
    elif scenario in ("idle", "ledger"):
        row["buckets"] = [
            {"instr": 0, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
             "desc_cpu_ms": 0, "disk_r": 0, "desc_disk_r": 0, "disk_w": 0, "desc_disk_w": 0, "p": 0},
            {"instr": 100, "cycles": 0, "cpu_ms": 30, "desc_instr": 10, "desc_cycles": 0,
             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 1e6, "disk_w": 0, "desc_disk_w": 0, "p": 1},
            {"instr": 120, "cycles": 0, "cpu_ms": 30, "desc_instr": 10, "desc_cycles": 0,
             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 1e6, "disk_w": 1e6, "desc_disk_w": 1e6, "p": 1},
        ]
        if scenario == "idle":
            row["pids_peak"] = 4
            row["buckets"].extend([{**row["buckets"][0], "p": 2}, {**row["buckets"][1], "p": 2}])
        if scenario == "ledger":
            row.update({"fixture_generation": fixtures.LEDGER_GENERATION, "source_sha": "source-fixture",
                        "harness_sha": "harness-fixture",
                        "ledger_indexes": list(gate.LEDGER_REQUIRED_INDEXES)})
    elif scenario == "ledger_work":
        row["batches"] = [
            {"instr": 100, "cycles": 0, "cpu_ms": 30, "desc_instr": 10, "desc_cycles": 0,
             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 1e6, "disk_w": 0, "desc_disk_w": 0,
             "disk_tree_r": 1e6, "outcome": "completed"},
            {"instr": 120, "cycles": 0, "cpu_ms": 30, "desc_instr": 10, "desc_cycles": 0,
             "desc_cpu_ms": 0, "disk_r": 1e6, "desc_disk_r": 1e6, "disk_w": 1e6, "desc_disk_w": 1e6,
             "disk_tree_r": 2e6, "outcome": "completed"},
        ]
        row.update({"fixture_generation": fixtures.LEDGER_WORK_GENERATION, "source_sha": "source-fixture",
                    "harness_sha": "harness-fixture", "passes_failed": 0})
    return row


def test_root(generation):
    root = tempfile.mkdtemp(prefix="perf-calibration-check-")
    budgets = {"_meta": {"counter": "cgroup-instructions", "ledger_generation": generation,
                         "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION,
                         "source_sha": "source-fixture", "harness_sha": "harness-fixture"}}
    for scenario, metrics in gate.EXTRACTORS.items():
        budgets[scenario] = {metric: {"limit": meta[3][1] if meta[3][0] == gate.ABS else 1000}
                             for metric, meta in metrics.items()}
    # Distinct existing limits prove calibration replaces measured scenario
    # limits with the values computed from the calibration records.
    budgets["session"]["instr"]["limit"] = 12345
    budgets["resume"]["load_instr"]["limit"] = 23456
    budgets["idle"]["instr"]["limit"] = 34567
    path = os.path.join(root, "budgets.json")
    with open(path, "w") as f:
        json.dump(budgets, f)
    return root, path


def measurement_environment():
    return {"KIMCHI_PERF_SOURCE_SHA": "source-fixture", "KIMCHI_PERF_HARNESS_SHA": "harness-fixture"}


def invoke(binary, budget_path, records, reps=2, scenarios=None):
    groups = {}
    for record in records:
        groups.setdefault(record["scenario"], []).append(record)
    if scenarios is not None:
        groups = {scenarios: groups[scenarios]}
    for_scenario = ["--scenarios", scenarios] if scenarios is not None else []
    with unittest.mock.patch.dict(os.environ, measurement_environment()), \
            unittest.mock.patch.object(sys, "argv", ["gate.py", "--binary", binary, "--calibrate", "--budgets", budget_path,
                                               "--reps", str(reps), *for_scenario]), \
            unittest.mock.patch.object(gate, "run_scenarios", return_value=(groups, set())):
        gate.main()


def expect_rejection(fn, text):
    try:
        fn()
    except SystemExit as error:
        if text not in str(error):
            raise AssertionError(f"expected {text!r}, got {str(error)!r}") from error
    else:
        raise AssertionError(f"expected rejection {text!r}")


def expect_rejection_without_write(fn, budget_path, text):
    before = open(budget_path).read()
    expect_rejection(fn, text)
    if open(budget_path).read() != before:
        raise AssertionError(f"rejection {text!r} changed its budget file")


def check_cases():
    root, budget_path = test_root("definitely-old")
    records = [base_record(scenario) for scenario in gate.EXTRACTORS]
    records_path = os.path.join(root, "records.jsonl")
    with open(records_path, "w") as f:
        for scenario, record in enumerate(records):
            record["fixture_generation"] = "definitely-old"
            f.write(json.dumps(record) + "\n")
    with unittest.mock.patch.object(sys, "argv", ["gate.py", "--dry-run", "--runs", records_path, "--scenarios", "ledger", "--budgets", budget_path]):
        expect_rejection_without_write(lambda: gate.main(), budget_path, "unsupported ledger budget generation")
    with unittest.mock.patch.object(sys, "argv", ["gate.py", "--binary", sys.executable, "--scenarios", "ledger", "--budgets", budget_path]):
        expect_rejection_without_write(lambda: gate.main(), budget_path, "unsupported ledger budget generation")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with unittest.mock.patch.dict(os.environ, {"KIMCHI_PERF_SOURCE_SHA": "", "KIMCHI_PERF_HARNESS_SHA": ""}), \
            unittest.mock.patch.object(gate, "run_scenarios", return_value=({"ledger": [base_record("ledger")]}, set())) as run, \
            unittest.mock.patch.object(sys, "argv", ["gate.py", "--binary", sys.executable, "--scenarios", "ledger",
                                                    "--budgets", budget_path, "--out", os.path.join(root, "preflight-runs")]):
        expect_rejection_without_write(lambda: gate.main(), budget_path,
                                       "KIMCHI_PERF_SOURCE_SHA, KIMCHI_PERF_HARNESS_SHA")
        if run.called:
            raise AssertionError("missing measurement identity reached scenario execution")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    scaled = base_record("ledger")
    scaled["fixture_generation"] = "ledger-heavy-scaled:2400:2:1440"
    with unittest.mock.patch.dict(os.environ, measurement_environment()), \
            unittest.mock.patch.object(gate, "run_scenarios", return_value=({"ledger": [scaled]}, set())), \
            unittest.mock.patch.object(sys, "argv", ["gate.py", "--binary", sys.executable,
                                                    "--scenarios", "ledger", "--budgets", budget_path]):
        expect_rejection_without_write(lambda: gate.main(), budget_path, "ledger generation mismatch")
    anonymous = base_record("ledger")
    anonymous.pop("source_sha")
    anonymous_path = os.path.join(root, "anonymous.jsonl")
    with open(anonymous_path, "w") as f:
        f.write(json.dumps(anonymous) + "\n")
    with unittest.mock.patch.object(sys, "argv", ["gate.py", "--dry-run", "--runs", anonymous_path, "--scenarios", "ledger", "--budgets", budget_path]):
        expect_rejection_without_write(lambda: gate.main(), budget_path, "missing measurement identity: source_sha")
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    record = base_record("ledger")
    path = os.path.join(root, "new-source.jsonl")
    with open(path, "w") as f:
        f.write(json.dumps(record) + "\n")
    with open(budget_path) as f:
        budget = json.load(f)
    # A calibration commit is historical provenance, not an equality
    # constraint on later measurements. A budget-only commit must stay valid.
    budget["_meta"]["source_sha"] = "calibration-source"
    budget["_meta"]["harness_sha"] = "calibration-harness"
    with open(budget_path, "w") as f:
        json.dump(budget, f)
    before = open(budget_path).read()
    with unittest.mock.patch.object(sys, "argv", ["gate.py", "--dry-run", "--runs", path, "--scenarios", "ledger", "--budgets", budget_path]):
        try:
            gate.main()
        except SystemExit as error:
            assert error.code == 0, f"later source metadata was rejected: {error}"
    if open(budget_path).read() != before:
        raise AssertionError("ordinary comparison changed calibration provenance")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root("previous-generation")
    records = []
    for scenario in gate.EXTRACTORS:
        record = base_record(scenario)
        # A stale-generation scenario is re-baselined, not guard-compared, so
        # the budget failure must come from a scenario the guard still checks.
        if scenario == "session":
            record["total"]["instr"] = 9999999
        records.extend([record, copy.deepcopy(record)])
    before = json.load(open(budget_path))
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records), budget_path, "failed its guards")
    if json.load(open(budget_path)) != before:
        raise AssertionError("budget-failing source rewrote budgets")
    records = []
    for scenario in gate.EXTRACTORS:
        root_record = base_record(scenario)
        records.extend([root_record, copy.deepcopy(root_record)])
    invoke(sys.executable, budget_path, records)
    changed = json.load(open(budget_path))
    if changed["_meta"]["ledger_generation"] != fixtures.LEDGER_GENERATION:
        raise AssertionError("measured generation was not preserved")
    for scenario in gate.EXTRACTORS:
        metrics, _ = gate.collect([base_record(scenario)])
        for metric, values in metrics.items():
            expected = gate.budget_limit(scenario, metric, values)
            actual = changed[scenario][metric]["limit"]
            if actual != expected:
                raise AssertionError(
                    f"{scenario}.{metric} was not recalibrated from the run ({actual} != {expected})")
    if changed["session"]["instr"]["limit"] == before["session"]["instr"]["limit"]:
        raise AssertionError("session calibration preserved the old limit")
    if changed["session"].get("submit_echo_max_ms") != before["session"].get("submit_echo_max_ms"):
        raise AssertionError("dormant submit_echo_max_ms changed during calibration")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, [base_record("ledger")], reps=1),
                                   budget_path, "exactly two complete passing repetitions")
    shutil.rmtree(root, ignore_errors=True)
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    records = [base_record("ledger") for _ in range(3)]
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, reps=3, scenarios="ledger"),
                                   budget_path, "exactly two complete passing repetitions")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    records = [base_record("ledger"), base_record("ledger")]
    records[-1] = copy.deepcopy(records[-1])
    records[-1]["source_sha"] = "different-source"
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, scenarios="ledger"), budget_path, "inconsistent source_sha")
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        old = json.load(f)
    old["_meta"]["source_sha"] = "old-source"
    old["_meta"]["harness_sha"] = "old-harness"
    with open(budget_path, "w") as f:
        json.dump(old, f)
    before = json.load(open(budget_path))
    records = [base_record("session"), base_record("session")]
    invoke(sys.executable, budget_path, records, scenarios="session")
    changed = json.load(open(budget_path))
    if changed["session"] == before["session"]:
        raise AssertionError("session calibration did not rewrite session limits")
    for section in ("cold", "resume", "idle", "ledger", "ledger_work"):
        if changed[section] != before[section]:
            raise AssertionError(f"session calibration rewrote {section} limits")
    for key in ("ledger_generation", "ledger_work_generation", "source_sha", "harness_sha"):
        if changed["_meta"].get(key) != before["_meta"].get(key):
            raise AssertionError(f"session calibration rewrote {key}")
    if gate.generation_mismatch([], changed) is not None:
        raise AssertionError("session calibration produced an unusable ledger generation")
    shutil.rmtree(root, ignore_errors=True)

    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        raised = json.load(f)
    raised["session"]["instr"]["limit"] = 100
    with open(budget_path, "w") as f:
        json.dump(raised, f)
    records = [base_record("session"), base_record("session")]
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, scenarios="session"),
                                   budget_path, "refusing to increase budgets")
    shutil.rmtree(root, ignore_errors=True)
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        stale = json.load(f)
    # A generation bump is the explicit signal that the measurement changed:
    # the stale ledger_work limits no longer describe it, so calibration
    # re-baselines the scenario instead of refusing the over-budget source.
    stale["_meta"]["ledger_work_generation"] = "ledger-work-previous"
    for metric in stale["ledger_work"]:
        stale["ledger_work"][metric]["limit"] = 10 ** 12
    with open(budget_path, "w") as f:
        json.dump(stale, f)
    records = [base_record("ledger_work"), base_record("ledger_work")]
    invoke(sys.executable, budget_path, records, scenarios="ledger_work")
    changed = json.load(open(budget_path))
    if changed["_meta"]["ledger_work_generation"] != fixtures.LEDGER_WORK_GENERATION:
        raise AssertionError("stale-generation calibration did not stamp the measured generation")
    metrics, _ = gate.collect([base_record("ledger_work")])
    for metric, values in metrics.items():
        expected = gate.budget_limit("ledger_work", metric, values)
        if changed["ledger_work"][metric]["limit"] != expected:
            raise AssertionError(f"ledger_work was not re-baselined from the run ({metric})")
    shutil.rmtree(root, ignore_errors=True)

    # The increase backstop still covers re-baselined scenarios: a stale
    # generation unblocks the comparison, never the raise itself.
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        stale = json.load(f)
    stale["_meta"]["ledger_work_generation"] = "ledger-work-previous"
    stale["ledger_work"]["instr"]["limit"] = 1
    with open(budget_path, "w") as f:
        json.dump(stale, f)
    records = [base_record("ledger_work"), base_record("ledger_work")]
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, scenarios="ledger_work"),
                                   budget_path, "refusing to increase budgets")
    shutil.rmtree(root, ignore_errors=True)

    # A stale generation unblocks the ratio comparison, never the
    # generation-independent ABS detectors: a calibration whose source is
    # missing a required ledger index must not write budgets.
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        stale = json.load(f)
    stale["_meta"]["ledger_generation"] = "ledger-previous"
    with open(budget_path, "w") as f:
        json.dump(stale, f)
    broken = base_record("ledger")
    broken["ledger_indexes"] = []
    records = [base_record("ledger"), broken]
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, scenarios="ledger"),
                                   budget_path, "refusing to calibrate because the exact source failed its guards")
    shutil.rmtree(root, ignore_errors=True)

    # A stale generation does not lower the evidence bar either: every rep
    # must produce a complete measurement, so one zeroed batch cannot quietly
    # become the median the budgets are written from.
    root, budget_path = test_root(fixtures.LEDGER_GENERATION)
    with open(budget_path) as f:
        stale = json.load(f)
    stale["_meta"]["ledger_work_generation"] = "ledger-work-previous"
    with open(budget_path, "w") as f:
        json.dump(stale, f)
    zeroed = base_record("ledger_work")
    zeroed["batches"] = [
        {**batch, "instr": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cpu_ms": 0,
         "disk_r": 0, "desc_disk_r": 0, "disk_tree_r": 0}
        for batch in zeroed["batches"]]
    records = [base_record("ledger_work"), zeroed]
    expect_rejection_without_write(lambda: invoke(sys.executable, budget_path, records, scenarios="ledger_work"),
                                   budget_path, "refusing to calibrate ledger_work: a rep never measured")
    shutil.rmtree(root, ignore_errors=True)

    # Ordinary selfchecks treat a stale committed generation as fatal; only
    # the calibrate dispatch (--allow-stale-generations) downgrades it to a
    # notice, and a missing generation key stays fatal everywhere.
    committed = {"_meta": {"counter": "cgroup-instructions",
                           "ledger_generation": "ledger-previous",
                           "ledger_work_generation": "ledger-work-previous"}}
    problems = gate.committed_generation_problems(committed)
    if len(problems) != 1 or "stale" not in problems[0]:
        raise AssertionError(f"ordinary selfcheck must reject stale generations: {problems}")
    if gate.committed_generation_problems(committed, allow_stale_generations=True) != []:
        raise AssertionError("calibrate dispatch must tolerate stale generations")
    missing = {"_meta": {"ledger_generation": fixtures.LEDGER_GENERATION}}
    if gate.committed_generation_problems(missing, allow_stale_generations=True) == []:
        raise AssertionError("a missing generation key must stay fatal")
    print("calibration checks OK: every measured scenario is recalibrated, unmeasured ones preserved")


if __name__ == "__main__":
    check_cases()
