#!/usr/bin/env python3
"""Unit tests for the perf budget ratchet step table and nightly run loader."""
from __future__ import annotations

import copy
import datetime
import json
import math
import os
import statistics
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

# Import gate and ratchet from the same directory.
sys.path.insert(0, os.path.dirname(__file__))
import fixtures
import gate
import ratchet as _ratchet
import stale_pr

_SCENARIOS = _ratchet.SCENARIOS

# ---------------------------------------------------------------------------
# Synthetic record builders
# ---------------------------------------------------------------------------

def _deep_update(base: dict, patch: dict) -> dict:
    """Return a copy of base with patch applied recursively."""
    result = dict(base)
    for k, v in patch.items():
        if isinstance(v, dict) and isinstance(result.get(k), dict):
            result[k] = _deep_update(result[k], v)
        else:
            result[k] = v
    return result


def _base_record(scenario: str, ok: bool, counter: str, arch: str, cpu: str) -> dict:
    """Return a minimal valid JSONL record for the given scenario.

    The record shape matches what gate.EXTRACTORS expects so night_values
    produces nonzero output without needing a real binary run.
    """
    host = {"arch": arch, "cpu_model": cpu}
    if scenario in ("session", "skills"):
        return {
            "scenario": scenario,
            "ok": ok,
            "counter": counter,
            "host": host,
            "total": {
                "instr": 1_000_000,
                "cycles": 0,
                "cpu_ms": 0,
                "disk_w": 2_000_000,
                "disk_r": 1_000_000,
                "logical_w": 0,
                "peak_mem": 100_000_000,
            },
            "think_instr": 6_000_000_000,
            "prompt": {"instr": 1_000_000, "cycles": 0, "cpu_ms": 0},
        }
    if scenario == "resume":
        return {
            "scenario": "resume",
            "ok": ok,
            "counter": counter,
            "host": host,
            "load": {"instr": 1_000_000, "cycles": 0, "cpu_ms": 0},
            "turn": {"instr": 1_000_000, "cycles": 0, "cpu_ms": 0},
            "peak_mem": 100_000_000,
        }
    if scenario == "cold":
        return {
            "scenario": "cold",
            "ok": ok,
            "counter": counter,
            "host": host,
            "keylat_max_ms": 10.0,
        }
    if scenario == "ledger":
        return {
            "scenario": "ledger",
            "ok": ok,
            "counter": counter,
            "host": host,
            "fixture_generation": fixtures.LEDGER_GENERATION,
            "buckets": [
                # First bucket is skipped by every ledger extractor.
                {"instr": 0, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 0, "desc_disk_r": 0, "disk_tree_r": 0,
                 "disk_w": 0, "desc_disk_w": 0, "disk_tree_w": 0, "p": 1},
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0,
                 "disk_tree_r": 2_000_000, "disk_w": 1_000_000, "desc_disk_w": 0,
                 "disk_tree_w": 1_000_000, "p": 1},
            ],
            "keylat_p95_ms": 5.0,
            "keylat_max_ms": 6.0,
            "peak_mem": 100_000_000,
            "ledger_indexes": list(gate.LEDGER_REQUIRED_INDEXES),
        }
    if scenario == "ledger_work":
        return {
            "scenario": "ledger_work",
            "ok": ok,
            "counter": counter,
            "host": host,
            "fixture_generation": fixtures.LEDGER_WORK_GENERATION,
            "batches": [
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0, "disk_tree_r": 2_000_000,
                 "disk_w": 1_000_000, "desc_disk_w": 0, "disk_tree_w": 1_000_000, "outcome": "completed"},
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0, "disk_tree_r": 2_000_000,
                 "disk_w": 1_000_000, "desc_disk_w": 0, "disk_tree_w": 1_000_000, "outcome": "completed"},
            ],
            "passes_failed": 0,
        }
    if scenario == "idle":
        return {
            "scenario": "idle",
            "ok": ok,
            "counter": counter,
            "host": host,
            "buckets": [
                # Phase 1, bucket 0: skipped by the instr/read_mb extractors.
                {"instr": 0, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 0, "desc_disk_r": 0},
                # Phase 1, bucket 1: counted.
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0},
                # Phase 2, bucket 0: skipped by stuck_instr/stuck_read_mb.
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0, "p": 2},
                # Phase 2, bucket 1: counted.
                {"instr": 100, "cycles": 0, "cpu_ms": 0, "desc_instr": 0, "desc_cycles": 0,
                 "desc_cpu_ms": 0, "disk_r": 1_000_000, "desc_disk_r": 0, "p": 2},
            ],
            "pids_peak": 4,
            "keylat_p95_ms": 5.0,
        }
    raise AssertionError(f"unknown scenario {scenario!r}")


def make_night(
    tmp: str,
    run_id: str,
    sha: str,
    *,
    values: dict | None = None,
    ok: bool = True,
    counter: str = "cgroup-instructions",
    arch: str = "aarch64",
    cpu: str = "Neoverse-N2",
    scenarios: tuple = _SCENARIOS,
    created_at: str = "2024-01-01T00:00:00Z",
    url: str = "https://example.com",
    reps: int = 2,
) -> dict:
    """Write reps-rep JSONL files for run_id into tmp/run_id/.

    reps: how many records to write per scenario (default 2).
    values: {scenario: [dict_to_merge_into_rep0, ...]}.
    Patches are merged recursively into the base record so callers only need
    to specify the fields that differ from the defaults. rec["rep"] = i is set
    before the patch so a patch can override it (e.g. to inject a duplicate).
    Returns the index entry dict for this night.
    """
    run_dir = os.path.join(tmp, run_id)
    os.makedirs(run_dir, exist_ok=True)
    for sc in scenarios:
        path = os.path.join(run_dir, f"{sc}.jsonl")
        overrides = list((values or {}).get(sc, []))
        # Pad to reps entries so the caller only specifies overriding slots.
        while len(overrides) < reps:
            overrides.append({})
        with open(path, "w", encoding="utf-8") as f:
            for i in range(reps):
                rec = _base_record(sc, ok, counter, arch, cpu)
                # Set rep ID before the patch so the patch can override it.
                rec["rep"] = i
                patch = overrides[i]
                if patch:
                    rec = _deep_update(rec, patch)
                f.write(json.dumps(rec) + "\n")
    return {"run_id": run_id, "head_sha": sha, "created_at": created_at, "url": url}


def _write_index(tmp: str, entries: list[dict]) -> str:
    """Write an index JSON file and return its path."""
    path = os.path.join(tmp, "index.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(entries, f)
    return path


def _setup_git_repo(tmp: str):
    """Create a temp git repo with 3 commits: A, B (touches budgets.json), C.

    Returns (repo_path, sha_a, sha_c) where sha_a predates the budgets
    change and sha_c comes after it.
    """
    repo = os.path.join(tmp, "repo")
    os.makedirs(os.path.join(repo, "tools", "perf"))

    def git(*args):
        return subprocess.run(
            ["git"] + list(args), cwd=repo,
            capture_output=True, encoding="utf-8", check=True,
        )

    git("init")
    git("config", "user.email", "test@test.com")
    git("config", "user.name", "Test")

    # Commit A: does not touch budgets.json.
    with open(os.path.join(repo, "other.txt"), "w", encoding="utf-8") as f:
        f.write("A")
    git("add", ".")
    git("commit", "-m", "A")
    sha_a = git("rev-parse", "HEAD").stdout.strip()

    # Commit B: creates tools/perf/budgets.json (the ratchet change).
    with open(os.path.join(repo, "tools", "perf", "budgets.json"), "w", encoding="utf-8") as f:
        json.dump({"_meta": {}}, f)
    git("add", ".")
    git("commit", "-m", "B")

    # Commit C: touches something else; B is an ancestor of C.
    with open(os.path.join(repo, "other.txt"), "w", encoding="utf-8") as f:
        f.write("C")
    git("add", ".")
    git("commit", "-m", "C")
    sha_c = git("rev-parse", "HEAD").stdout.strip()

    return repo, sha_a, sha_c


# ---------------------------------------------------------------------------
# StepTableChecks: RATCHET_STEP table correctness
# ---------------------------------------------------------------------------

class StepTableChecks(unittest.TestCase):
    """Checks for RATCHET_STEP table correctness."""

    def test_exact_values(self):
        """Test that RATCHET_STEP has the exact required values."""
        self.assertEqual(gate.RATCHET_STEP, {
            "session": {"instr": 0.03, "disk_w_mb": 0.02, "peak_mem_mb": 0.05},
            "skills": {"instr": 0.03, "prompt_instr": 0.03},
            "resume": {"load_instr": 0.05, "turn_instr": 0.03, "peak_mem_mb": 0.05},
            "idle": {"instr": 0.05, "read_mb": 0.05, "stuck_instr": 0.03, "stuck_read_mb": 0.02},
            "ledger_work": {"instr": 0.05, "read_mb": 0.05},
        })

    def test_covers_every_gated_scenario(self):
        self.assertEqual(set(_ratchet.SCENARIOS), set(gate.EXTRACTORS))
        self.assertIn("ledger_work", gate.RATCHET_STEP)

    def test_keys_exist_and_are_ratio(self):
        """Test that all metrics in RATCHET_STEP exist in EXTRACTORS and are RATIO type."""
        for sc, steps in gate.RATCHET_STEP.items():
            for m in steps:
                self.assertIn(m, gate.EXTRACTORS[sc])
                self.assertEqual(gate.EXTRACTORS[sc][m][3][0], gate.RATIO)

    def test_steps_in_range(self):
        """Test that all step values are valid fractions between 0 and 1."""
        for steps in gate.RATCHET_STEP.values():
            for v in steps.values():
                self.assertTrue(0 < v < 1)

    def test_excluded_metrics(self):
        """Test that excluded metrics are not in RATCHET_STEP."""
        for sc, m in [("idle", "pids_peak"), ("idle", "keylat_p95_ms"),
                      ("session", "think_instr"), ("session", "submit_echo_max_ms")]:
            self.assertNotIn(m, gate.RATCHET_STEP.get(sc, {}))


# ---------------------------------------------------------------------------
# NightChecks: nightly run loader and validity classifier
# ---------------------------------------------------------------------------

class NightChecks(unittest.TestCase):
    """Checks for the nightly run loader and validity classifier."""

    # Default budgets meta used by most tests.
    _META = {"counter": "cgroup-instructions", "arch": "aarch64",
             "ledger_generation": fixtures.LEDGER_GENERATION,
             "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION}

    def test_loads_index_and_records(self):
        """load_nights returns 2 nights sorted by created_at with every scenario."""
        with tempfile.TemporaryDirectory() as tmp:
            e1 = make_night(tmp, "r1", "sha1", created_at="2024-01-02T00:00:00Z")
            e2 = make_night(tmp, "r2", "sha2", created_at="2024-01-01T00:00:00Z")
            # r2 has an earlier created_at so it must sort first.
            index = _write_index(tmp, [e1, e2])
            nights = _ratchet.load_nights(tmp, index)
            self.assertEqual(len(nights), 2)
            self.assertEqual(nights[0].run_id, "r2")
            self.assertEqual(nights[1].run_id, "r1")
            for n in nights:
                self.assertEqual(set(n.records.keys()), set(_SCENARIOS))
                for sc in _SCENARIOS:
                    self.assertEqual(len(n.records[sc]), 2)

    def test_missing_artifact_folder(self):
        """A run in the index with no artifact folder produces missing scenario reason."""
        with tempfile.TemporaryDirectory() as tmp:
            # Write no files for run_id "r1". The folder will not exist.
            entry = {"run_id": "r1", "head_sha": "sha1",
                     "created_at": "2024-01-01T00:00:00Z", "url": ""}
            index = _write_index(tmp, [entry])
            nights = _ratchet.load_nights(tmp, index)
            self.assertEqual(len(nights), 1)
            reason = _ratchet.invalid_reason(
                nights[0], self._META, None, True
            )
            self.assertEqual(reason, "missing scenario: session")

    def test_truncated_last_line(self):
        """A truncated final JSONL line is ignored; complete reps are used."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            # Append a half-cut line to session.jsonl.
            session_path = os.path.join(tmp, "r1", "session.jsonl")
            with open(session_path, "a", encoding="utf-8") as f:
                f.write('{"scenario": "session", "ok": tru')
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            # The night must be valid: truncated line skipped, 2 good reps remain.
            self.assertEqual(len(nights[0].records["session"]), 2)
            reason = _ratchet.invalid_reason(
                nights[0], self._META, None, True
            )
            self.assertIsNone(reason)

    def test_failed_rep(self):
        """A rep with ok=false in idle produces the expected reason string."""
        with tempfile.TemporaryDirectory() as tmp:
            # Second rep of idle has ok=false.
            e = make_night(tmp, "r1", "sha1",
                           values={"idle": [{}, {"ok": False}]})
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            reason = _ratchet.invalid_reason(
                nights[0], self._META, None, True
            )
            self.assertEqual(reason, "failed rep in idle")

    def test_missing_ok_is_failed_rep(self):
        """A rep with no ok field is not proven good: fail closed like gate.py."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            path = os.path.join(tmp, "r1", "resume.jsonl")
            with open(path, encoding="utf-8") as f:
                recs = [json.loads(l) for l in f if l.strip()]
            del recs[1]["ok"]
            with open(path, "w", encoding="utf-8") as f:
                f.write("".join(json.dumps(r) + "\n" for r in recs))
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "failed rep in resume")

    def test_non_true_ok_is_failed_rep(self):
        """ok must be exactly true; a truthy string does not count."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", values={"session": [{}, {"ok": "yes"}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "failed rep in session")

    def _append(self, tmp, run_id, sc, text):
        with open(os.path.join(tmp, run_id, f"{sc}.jsonl"), "a", encoding="utf-8") as f:
            f.write(text)

    def test_bad_json_mid_file(self):
        """Invalid JSON that is not the last line raises with the file and line."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            # Line 3 is broken, line 4 is a good rep after it.
            good = json.dumps(_base_record("session", True, "c", "a", "x"))
            self._append(tmp, "r1", "session", '{"scenario": "sess\n' + good + "\n")
            with self.assertRaises(_ratchet.RatchetError) as ctx:
                _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            msg = str(ctx.exception)
            self.assertIn(os.path.join(tmp, "r1", "session.jsonl"), msg)
            self.assertIn("line 3", msg)
            self.assertIn("not valid JSON", msg)

    def test_truncated_last_line_after_blank_lines(self):
        """Trailing blank lines do not turn a cut-off final record into an error."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            self._append(tmp, "r1", "idle", '{"scenario": "idle", "ok"\n\n\n')
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            self.assertEqual(len(nights[0].records["idle"]), 2)

    def test_non_object_line(self):
        """A JSON line that is not an object raises with the file and line."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            self._append(tmp, "r1", "idle", "[1, 2]\n")
            with self.assertRaises(_ratchet.RatchetError) as ctx:
                _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            msg = str(ctx.exception)
            self.assertIn(os.path.join(tmp, "r1", "idle.jsonl"), msg)
            self.assertIn("line 3", msg)
            self.assertIn("not a JSON object", msg)

    def test_wrong_or_missing_scenario(self):
        """A record for another scenario, or with none, raises with the file and line."""
        for patch, shown in [({"scenario": "idle"}, "'idle'"), (None, "None")]:
            with tempfile.TemporaryDirectory() as tmp:
                rec = _base_record("resume", True, "c", "a", "x")
                if patch is None:
                    del rec["scenario"]
                else:
                    rec.update(patch)
                e = make_night(tmp, "r1", "sha1")
                self._append(tmp, "r1", "resume", json.dumps(rec) + "\n")
                with self.assertRaises(_ratchet.RatchetError) as ctx:
                    _ratchet.load_nights(tmp, _write_index(tmp, [e]))
                msg = str(ctx.exception)
                self.assertIn(os.path.join(tmp, "r1", "resume.jsonl") + " line 3", msg)
                self.assertIn(f"has scenario {shown}, expected 'resume'", msg)

    def test_counter_mismatch(self):
        """A record whose counter differs from meta produces the right reason."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", counter="cpu_ms")
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            reason = _ratchet.invalid_reason(
                nights[0], self._META, None, True
            )
            self.assertEqual(reason, "counter cpu_ms, budgets use cgroup-instructions")

    def test_arch_mismatch(self):
        """A record whose arch differs from meta produces the right reason."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", arch="x86_64")
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            reason = _ratchet.invalid_reason(
                nights[0], self._META, None, True
            )
            self.assertEqual(reason, "arch x86_64, budgets use aarch64")

    def test_cpu_outlier(self):
        """6 Neoverse-N2 nights and 1 Neoverse-V2 night: only the V2 is invalid."""
        with tempfile.TemporaryDirectory() as tmp:
            entries = []
            for i in range(6):
                entries.append(make_night(
                    tmp, f"r{i}", f"sha{i}", cpu="Neoverse-N2",
                    created_at=f"2024-01-{i + 1:02d}T00:00:00Z",
                ))
            entries.append(make_night(
                tmp, "r6", "sha6", cpu="Neoverse-V2",
                created_at="2024-01-07T00:00:00Z",
            ))
            index = _write_index(tmp, entries)
            nights = _ratchet.load_nights(tmp, index)
            valid, invalid = _ratchet.split_nights(
                nights, self._META, lambda _: True
            )
            self.assertEqual(len(valid), 6)
            self.assertEqual(len(invalid), 1)
            night, reason = invalid[0]
            self.assertEqual(reason, "cpu Neoverse-V2, most nights use Neoverse-N2")
            self.assertEqual(night.run_id, "r6")

    def _split_cpus(self, tmp, cpus, current_shas=None):
        """Write one night per cpu in order and split them."""
        entries = [
            make_night(tmp, f"r{i}", f"sha{i}", cpu=cpu,
                       created_at=f"2024-01-{i + 1:02d}T00:00:00Z")
            for i, cpu in enumerate(cpus)
        ]
        nights = _ratchet.load_nights(tmp, _write_index(tmp, entries))
        is_current = (lambda _: True) if current_shas is None \
            else (lambda sha: sha in current_shas)
        return _ratchet.split_nights(nights, self._META, is_current)

    def test_cpu_tie_earliest_night_wins(self):
        """On a 2:2 tie the cpu of the earliest night is the common one."""
        with tempfile.TemporaryDirectory() as tmp:
            valid, invalid = self._split_cpus(
                tmp, ["Neoverse-V2", "Neoverse-N2", "Neoverse-N2", "Neoverse-V2"],
            )
        self.assertEqual([n.head_sha for n in valid], ["sha0", "sha3"])
        self.assertEqual(
            [(n.head_sha, reason) for n, reason in invalid],
            [("sha1", "cpu Neoverse-N2, most nights use Neoverse-V2"),
             ("sha2", "cpu Neoverse-N2, most nights use Neoverse-V2")],
        )

    def test_git_skipped_for_bad_nights(self):
        """A night that fails a cheap check never reaches git, so its sha
        cannot fail the job (git exits 128 on an unknown commit)."""
        with tempfile.TemporaryDirectory() as tmp:
            entries = [
                make_night(tmp, "r0", "shaA", created_at="2024-01-01T00:00:00Z"),
                make_night(tmp, "r1", "shaB", ok=False,
                           created_at="2024-01-02T00:00:00Z"),
            ]
            nights = _ratchet.load_nights(tmp, _write_index(tmp, entries))
            asked = []

            def is_current(sha):
                asked.append(sha)
                return True

            valid, invalid = _ratchet.split_nights(nights, self._META, is_current)
        self.assertNotIn("shaB", asked)
        self.assertEqual([n.head_sha for n in valid], ["shaA"])
        self.assertEqual([n.head_sha for n, _ in invalid], ["shaB"])

    def test_before_budgets_change(self):
        """Nights whose sha predates the latest budgets change are marked invalid."""
        with tempfile.TemporaryDirectory() as tmp:
            entries = []
            current_shas = {"sha2", "sha3"}
            for i in range(4):
                entries.append(make_night(
                    tmp, f"r{i}", f"sha{i}",
                    created_at=f"2024-01-{i + 1:02d}T00:00:00Z",
                ))
            index = _write_index(tmp, entries)
            nights = _ratchet.load_nights(tmp, index)
            is_current = lambda sha: sha in current_shas
            valid, invalid = _ratchet.split_nights(
                nights, self._META, is_current
            )
            self.assertEqual(len(valid), 2)
            self.assertEqual(len(invalid), 2)
            invalid_shas = {n.head_sha for n, _ in invalid}
            self.assertEqual(invalid_shas, {"sha0", "sha1"})
            for _, reason in invalid:
                self.assertEqual(reason, "measured before the latest budgets.json change")

    def test_ledger_generation_must_match(self):
        """A ledger night from another fixture generation cannot lower budgets."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            self.assertIsNone(_ratchet.invalid_reason(nights[0], self._META, None, True))
            old_meta = dict(self._META, ledger_generation="old-generation")
            reason = _ratchet.invalid_reason(nights[0], old_meta, None, True)
            self.assertIn("ledger generation", reason)

    def test_night_values_median(self):
        """RATIO metrics use median across reps; ADD metrics use max."""
        with tempfile.TemporaryDirectory() as tmp:
            # disk_w_mb = total.disk_w / 1e6; reps 10 MB and 20 MB -> median 15.0
            # pids_peak is ADD mode; reps 16 and 17 -> max 17
            e = make_night(
                tmp, "r1", "sha1",
                values={
                    "session": [
                        {"total": {"disk_w": 10_000_000}},
                        {"total": {"disk_w": 20_000_000}},
                    ],
                    "idle": [
                        {"pids_peak": 16},
                        {"pids_peak": 17},
                    ],
                },
            )
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            vals = _ratchet.night_values(nights[0])
            self.assertAlmostEqual(vals[("session", "disk_w_mb")], 15.0)
            self.assertEqual(vals[("idle", "pids_peak")], 17)

    def test_invalid_reason_check6_bool(self):
        """invalid_reason check 6 fires on False and clears on True."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            index = _write_index(tmp, [e])
            nights = _ratchet.load_nights(tmp, index)
            night = nights[0]
            # is_current=False triggers check 6.
            reason = _ratchet.invalid_reason(night, self._META, None, False)
            self.assertEqual(reason, "measured before the latest budgets.json change")
            # is_current=True: night is otherwise valid so None is returned.
            reason = _ratchet.invalid_reason(night, self._META, None, True)
            self.assertIsNone(reason)

    def test_git_is_current_true_false(self):
        """is_current(sha) returns True when sha descends from the budgets commit."""
        with tempfile.TemporaryDirectory() as tmp:
            repo, sha_a, sha_c = _setup_git_repo(tmp)
            is_current = _ratchet.git_is_current(repo, "tools/perf/budgets.json")
            # sha_a predates commit B so B is not an ancestor of A.
            self.assertFalse(is_current(sha_a))
            # sha_c comes after B so B is an ancestor of C.
            self.assertTrue(is_current(sha_c))

    def test_git_is_current_shallow(self):
        """An unknown commit (shallow history) raises RatchetError with fetch-depth hint."""
        with tempfile.TemporaryDirectory() as tmp:
            repo, _sha_a, _sha_c = _setup_git_repo(tmp)
            is_current = _ratchet.git_is_current(repo, "tools/perf/budgets.json")
            unknown_sha = "a" * 40
            with self.assertRaises(_ratchet.RatchetError) as ctx:
                is_current(unknown_sha)
            self.assertIn("fetch-depth: 0", str(ctx.exception))
            self.assertIn("history rewrite", str(ctx.exception))
            self.assertNotIn("too shallow", str(ctx.exception))

    def test_git_is_current_git_log_fails(self):
        """A failing git log raises RatchetError with git's own error text."""
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(_ratchet.RatchetError) as ctx:
                _ratchet.git_is_current(tmp, "tools/perf/budgets.json")
            self.assertIn("git log exited", str(ctx.exception))
            self.assertIn("not a git repository", str(ctx.exception))
            self.assertNotIn("is the file tracked", str(ctx.exception))

    def test_git_is_current_untracked_file(self):
        """git log with no commit for the file raises RatchetError naming the file."""
        with tempfile.TemporaryDirectory() as tmp:
            repo, _sha_a, _sha_c = _setup_git_repo(tmp)
            with self.assertRaises(_ratchet.RatchetError) as ctx:
                _ratchet.git_is_current(repo, "tools/perf/missing.json")
            self.assertIn("'tools/perf/missing.json'", str(ctx.exception))
            self.assertIn("is the file tracked", str(ctx.exception))


    # --- Check 2a: rep completeness ---

    def test_one_rep(self):
        """A night with only 1 rep fails check 2a: got [0], want 2."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", reps=1)
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in session: got [0], want 2")

    def test_duplicate_rep_ids(self):
        """Two reps with the same ID fail check 2a: got [0, 0], want 2."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", values={"session": [{}, {"rep": 0}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in session: got [0, 0], want 2")

    def test_missing_rep_field(self):
        """A rep whose 'rep' field is None fails check 2a: got [0, None], want 2."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", values={"resume": [{}, {"rep": None}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in resume: got [0, None], want 2")

    def test_three_reps(self):
        """Three reps fail check 2a: got [0, 1, 2], want 2."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", reps=3)
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in session: got [0, 1, 2], want 2")

    def test_eleven_reps_valid(self):
        """Rep IDs sort as numbers, so 0..10 is complete when NIGHTLY_REPS is 11."""
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(_ratchet, "NIGHTLY_REPS", 11):
            e = make_night(tmp, "r1", "sha1", reps=11)
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            self.assertIsNone(_ratchet.invalid_reason(nights[0], self._META, None, True))

    def test_twelve_reps_message_in_numeric_order(self):
        """A missing rep among 12 is reported with the IDs in numeric order."""
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(_ratchet, "NIGHTLY_REPS", 12):
            e = make_night(tmp, "r1", "sha1", reps=11)
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(
                reason,
                "incomplete reps in session: got [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], want 12",
            )

    def test_bool_rep_id(self):
        """rep=True is not rep 1, even though True == 1 in Python."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", values={"session": [{}, {"rep": True}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in session: got [0, True], want 2")

    def test_string_rep_id(self):
        """rep="1" is not rep 1."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1", values={"idle": [{}, {"rep": "1"}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "incomplete reps in idle: got [0, '1'], want 2")

    # --- Check 2b: positive finite values in ratcheted metrics ---

    def test_zero_counter(self):
        """Both reps have instr=0 (counter broken): bad value for session.instr."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"session": [{"total": {"instr": 0}},
                                               {"total": {"instr": 0}}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "bad value for session.instr: 0")

    def test_zero_in_one_rep(self):
        """Only rep 1 has instr=0: bad value for session.instr."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"session": [{}, {"total": {"instr": 0}}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "bad value for session.instr: 0")

    def test_nan_value(self):
        """NaN is truthy so _wu keeps it; it is not finite: bad value."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"session": [{"total": {"instr": float("nan")}}, {}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "bad value for session.instr: nan")

    def test_negative_value(self):
        """A negative counter value is not positive: bad value."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"session": [{"total": {"instr": -1}}, {}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "bad value for session.instr: -1")

    def test_absent_memory_reading_is_zero(self):
        """peak_mem=None turns into 0.0 via the extractor: bad value."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"session": [{}, {"total": {"peak_mem": None}}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "bad value for session.peak_mem_mb: 0.0")

    def test_ratcheted_metric_missing_in_one_rep(self):
        """Extractor returning None for one rep triggers the missing-count branch."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            # Patch the extractor to return None when rep == 1.
            orig = gate.EXTRACTORS["session"]["peak_mem_mb"]
            patched_fn = lambda r: None if r.get("rep") == 1 else 100.0
            with mock.patch.dict(gate.EXTRACTORS["session"],
                                 {"peak_mem_mb": (patched_fn,) + orig[1:]}):
                reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertEqual(reason, "missing session.peak_mem_mb in some reps")

    def test_zero_unratcheted_metric_still_valid(self):
        """idle.pids_peak=0 is not ratcheted (ADD mode): night stays valid."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1",
                           values={"idle": [{"pids_peak": 0}, {"pids_peak": 0}]})
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertIsNone(reason)

    def test_good_night_still_valid(self):
        """Default make_night (2 good reps, positive finite metrics) is valid."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r1", "sha1")
            nights = _ratchet.load_nights(tmp, _write_index(tmp, [e]))
            reason = _ratchet.invalid_reason(nights[0], self._META, None, True)
            self.assertIsNone(reason)


# ---------------------------------------------------------------------------
# DecideChecks: Decision and decide
# ---------------------------------------------------------------------------

class DecideChecks(unittest.TestCase):
    """Checks for the ratchet decision rule (Decision and decide)."""

    # Base budgets that cover every EXTRACTORS metric with slack so that
    # individual tests only need to override the limits they care about.
    _BUDGETS = {
        "_meta": {"counter": "cgroup-instructions", "arch": "aarch64",
                  "ledger_generation": fixtures.LEDGER_GENERATION,
                  "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION},
        "cold": {"keylat_max_ms": {"limit": 1000.0}},
        "ledger": {
            "indexes_missing": {"limit": 0.0},
            "keylat_p95_ms": {"limit": 100.0},
            "disk_w_mb": {"limit": 93.0},
            "peak_mem_mb": {"limit": 6123.0},
        },
        "ledger_work": {
            "instr": {"limit": 1000},
            "read_mb": {"limit": 10.0},
            "passes_failed": {"limit": 0.0},
        },
        "session": {
            "instr": {"limit": 2_000_000},
            "disk_w_mb": {"limit": 5.0},
            "peak_mem_mb": {"limit": 200.0},
            "think_instr": {"limit": 40e9},
            "submit_echo_max_ms": {"limit": 1000.0},
        },
        "skills": {
            "instr": {"limit": 2_000_000},
            "prompt_instr": {"limit": 2_000_000},
        },
        "resume": {
            "load_instr": {"limit": 2_000_000},
            "turn_instr": {"limit": 2_000_000},
            "peak_mem_mb": {"limit": 200.0},
        },
        "idle": {
            "instr": {"limit": 500},
            "read_mb": {"limit": 5.0},
            "stuck_instr": {"limit": 500},
            "stuck_read_mb": {"limit": 5.0},
            "pids_peak": {"limit": 10},
            "keylat_p95_ms": {"limit": 100.0},
        },
    }

    def _budgets(self, overrides=None):
        """Return a deep copy of base budgets with per-metric limit overrides.

        overrides: dict of {(scenario, metric): limit} pairs.
        """
        b = copy.deepcopy(self._BUDGETS)
        for (sc, m), limit in (overrides or {}).items():
            b.setdefault(sc, {})[m] = {"limit": limit}
        return b

    def _load(self, tmp, entries):
        """Load Night objects from entries written to tmp."""
        return _ratchet.load_nights(tmp, _write_index(tmp, entries))

    def _get(self, decisions, sc, m):
        """Find one Decision by scenario and metric; fail if absent."""
        return next(d for d in decisions if d.scenario == sc and d.metric == m)

    def test_lowers_clear_improvement(self):
        """week_max=24.1 with current=41 lowers to ceil(24.1*1.1)=27, change=-0.341."""
        with tempfile.TemporaryDirectory() as tmp:
            e1 = make_night(tmp, "r0", "s0", created_at="2024-01-01T00:00:00Z",
                            values={"session": [{"total": {"disk_w": 24_000_000}},
                                                {"total": {"disk_w": 24_000_000}}]})
            e2 = make_night(tmp, "r1", "s1", created_at="2024-01-02T00:00:00Z",
                            values={"session": [{"total": {"disk_w": 24_100_000}},
                                                {"total": {"disk_w": 24_100_000}}]})
            nights = self._load(tmp, [e1, e2])
            budgets = self._budgets({("session", "disk_w_mb"): 41.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            self.assertEqual(d.reason, "lowered")
            self.assertEqual(d.new, 27.0)
            self.assertTrue(d.lowered)
            self.assertAlmostEqual(d.change, (27 - 41) / 41)

    def test_below_min_step(self):
        """proposed=99 is 1% below current=100 but step is 2%: below min step."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"disk_w": 89_900_000}},
                                               {"total": {"disk_w": 89_900_000}}]})
            nights = self._load(tmp, [e])
            budgets = self._budgets({("session", "disk_w_mb"): 100.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            # ceil(89.9 * 1.1) = ceil(98.89) = 99; 99 > 100*0.98=98 -> below min step
            self.assertEqual(d.reason, "below min step")
            self.assertEqual(d.new, 100.0)
            self.assertFalse(d.lowered)

    def test_no_room(self):
        """proposed equals current: no room to lower."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"disk_w": 36_500_000}},
                                               {"total": {"disk_w": 36_500_000}}]})
            nights = self._load(tmp, [e])
            budgets = self._budgets({("session", "disk_w_mb"): 41.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            # ceil(36.5 * 1.1) = ceil(40.15) = 41 >= 41 -> no room
            self.assertEqual(d.reason, "no room")
            self.assertEqual(d.new, 41.0)
            self.assertFalse(d.lowered)

    def test_exact_step_boundary(self):
        """proposed == current*(1-step) is exactly at the boundary: lowered (<=)."""
        with tempfile.TemporaryDirectory() as tmp:
            # session.instr: headroom=WORK=1.25, step=0.03
            # week_max=77.6 -> ceil(77.6*1.25)=ceil(97.0)=97; 97<=100*0.97=97 -> lowered
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"instr": 0, "cycles": 0, "cpu_ms": 77.6}},
                                               {"total": {"instr": 0, "cycles": 0, "cpu_ms": 77.6}}]})
            nights = self._load(tmp, [e])
            budgets = self._budgets({("session", "instr"): 100.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "instr")
            self.assertEqual(d.reason, "lowered")
            self.assertEqual(d.new, 97.0)
            self.assertTrue(d.lowered)

    def test_never_raises(self):
        """When week_max exceeds current, proposed >= current and new stays at current."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"disk_w": 50_000_000}},
                                               {"total": {"disk_w": 50_000_000}}]})
            nights = self._load(tmp, [e])
            budgets = self._budgets({("session", "disk_w_mb"): 41.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            # ceil(50.0 * 1.1) = 55 >= 41 -> no room
            self.assertEqual(d.reason, "no room")
            self.assertEqual(d.new, 41.0)
            self.assertFalse(d.lowered)

    def test_max_not_mean(self):
        """week_max is used, not the mean: one spike night prevents lowering."""
        with tempfile.TemporaryDirectory() as tmp:
            entries = []
            for i in range(6):
                entries.append(make_night(
                    tmp, f"r{i}", f"s{i}", created_at=f"2024-01-{i+1:02d}T00:00:00Z",
                    values={"session": [{"total": {"disk_w": 24_000_000}},
                                        {"total": {"disk_w": 24_000_000}}]},
                ))
            entries.append(make_night(
                tmp, "r6", "s6", created_at="2024-01-07T00:00:00Z",
                values={"session": [{"total": {"disk_w": 37_000_000}},
                                    {"total": {"disk_w": 37_000_000}}]},
            ))
            nights = self._load(tmp, entries)
            budgets = self._budgets({("session", "disk_w_mb"): 41.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            # week_max=37.0, proposed=ceil(37.0*1.1)=ceil(40.7)=41 >= 41 -> no room
            self.assertEqual(d.reason, "no room")
            self.assertAlmostEqual(d.week_max, 37.0)
            self.assertAlmostEqual(d.week_median, 24.0)

    def test_own_step_per_metric(self):
        """The same 4% proposed drop lowers disk_w_mb (step 2%) but not read_mb (step 5%)."""
        # read_mb = 76.5 MB comes from the phase-1 non-first bucket.
        idle_buckets = copy.deepcopy(_base_record("idle", True, "cgroup-instructions", "aarch64", "Neoverse-N2")["buckets"])
        idle_buckets[1]["disk_r"] = 76_500_000
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0", values={
                "session": [{"total": {"disk_w": 87_000_000}},
                             {"total": {"disk_w": 87_000_000}}],
                "idle": [{"buckets": idle_buckets}, {"buckets": idle_buckets}],
            })
            nights = self._load(tmp, [e])
            budgets = self._budgets({
                ("session", "disk_w_mb"): 100.0,
                ("idle", "read_mb"): 100.0,
            })
            decisions = _ratchet.decide(nights, budgets)
            # disk_w_mb: ceil(87.0*1.1)=ceil(95.7)=96 <= 100*0.98=98 -> lowered
            dw = self._get(decisions, "session", "disk_w_mb")
            self.assertEqual(dw.reason, "lowered")
            self.assertEqual(dw.new, 96.0)
            # read_mb: ceil(76.5*1.25)=ceil(95.625)=96 > 100*0.95=95 -> below min step
            dr = self._get(decisions, "idle", "read_mb")
            self.assertEqual(dr.reason, "below min step")
            self.assertEqual(dr.new, 100.0)

    def test_not_ratcheted_metrics(self):
        """Non-ratcheting metrics get mode-based reasons regardless of data."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0")
            nights = self._load(tmp, [e])
            decisions = _ratchet.decide(nights, self._BUDGETS)
            # ADD mode.
            pp = self._get(decisions, "idle", "pids_peak")
            self.assertEqual(pp.reason, "discrete count")
            self.assertEqual(pp.new, pp.current)
            # ABS mode.
            kl = self._get(decisions, "idle", "keylat_p95_ms")
            self.assertEqual(kl.reason, "fixed detector")
            self.assertEqual(kl.new, kl.current)

    def test_unlisted_ratio_metric_reason(self):
        """A RATIO metric with no step and no known cause reads 'not ratcheted'."""
        steps = copy.deepcopy(_ratchet.RATCHET_STEP)
        del steps["idle"]["instr"]
        with tempfile.TemporaryDirectory() as tmp:
            nights = self._load(tmp, [make_night(tmp, "r0", "s0")])
            with mock.patch.dict(_ratchet.RATCHET_STEP, steps):
                decisions = _ratchet.decide(nights, self._BUDGETS)
        d = self._get(decisions, "idle", "instr")
        self.assertEqual(d.reason, "not ratcheted")
        self.assertEqual(d.new, d.current)

    def test_step_boundary_float_error(self):
        """500*(1-0.07) is 464.99999999999994 in floats; proposed 465 must still lower."""
        self.assertLess(500.0 * (1 - 0.07), 465)  # guards the premise
        steps = copy.deepcopy(_ratchet.RATCHET_STEP)
        steps["session"]["disk_w_mb"] = 0.07
        with tempfile.TemporaryDirectory() as tmp:
            # ceil(422.5 * 1.1) = ceil(464.75) = 465
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"disk_w": 422_500_000}}] * 2})
            nights = self._load(tmp, [e])
            budgets = self._budgets({("session", "disk_w_mb"): 500})
            with mock.patch.dict(_ratchet.RATCHET_STEP, steps):
                decisions = _ratchet.decide(nights, budgets)
        d = self._get(decisions, "session", "disk_w_mb")
        self.assertEqual(d.reason, "lowered")
        self.assertEqual(d.new, 465.0)

    def test_missing_budget_entry(self):
        """Missing or bare-number budget entry gives 'no budget'; budgets unchanged."""
        with tempfile.TemporaryDirectory() as tmp:
            e = make_night(tmp, "r0", "s0",
                           values={"session": [{"total": {"disk_w": 24_000_000}},
                                               {"total": {"disk_w": 24_000_000}}]})
            nights = self._load(tmp, [e])

            # Case 1: key absent.
            budgets = self._budgets()
            del budgets["session"]["disk_w_mb"]
            before = copy.deepcopy(budgets)
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            self.assertEqual(d.reason, "no budget")
            self.assertIsNone(d.current)
            self.assertIsNone(d.new)
            self.assertFalse(d.lowered)
            self.assertIsNone(d.change)
            self.assertEqual(budgets, before)

            # Case 2: entry is a bare number, not a dict with a numeric limit.
            budgets2 = self._budgets()
            budgets2["session"]["disk_w_mb"] = 41
            before2 = copy.deepcopy(budgets2)
            decisions2 = _ratchet.decide(nights, budgets2)
            d2 = self._get(decisions2, "session", "disk_w_mb")
            self.assertEqual(d2.reason, "no budget")
            self.assertEqual(budgets2, before2)

    def test_same_sha_two_nights(self):
        """Two nights sharing a head_sha both contribute to week_max."""
        with tempfile.TemporaryDirectory() as tmp:
            e1 = make_night(tmp, "r0", "same-sha", created_at="2024-01-01T00:00:00Z",
                            values={"session": [{"total": {"disk_w": 24_000_000}},
                                                {"total": {"disk_w": 24_000_000}}]})
            e2 = make_night(tmp, "r1", "same-sha", created_at="2024-01-02T00:00:00Z",
                            values={"session": [{"total": {"disk_w": 37_000_000}},
                                                {"total": {"disk_w": 37_000_000}}]})
            nights = self._load(tmp, [e1, e2])
            budgets = self._budgets({("session", "disk_w_mb"): 41.0})
            decisions = _ratchet.decide(nights, budgets)
            d = self._get(decisions, "session", "disk_w_mb")
            # Both nights count: week_max=37.0, proposed=ceil(37.0*1.1)=ceil(40.7)=41 >= 41 -> no room
            self.assertAlmostEqual(d.week_max, 37.0)
            self.assertEqual(d.reason, "no room")

    def test_formula_matches_calibrate(self):
        """With one valid night, decide lowers each stepped metric to gate's calibrate limit."""
        with tempfile.TemporaryDirectory() as tmp:
            # Uneven reps so the night median differs from either rep.
            e = make_night(tmp, "r0", "s0", values={
                "session": [{"total": {"cpu_ms": 77.6, "disk_w": 24_100_000,
                                       "peak_mem": 300_000_000}},
                            {"total": {"cpu_ms": 80.0, "disk_w": 24_300_000,
                                       "peak_mem": 310_000_000}}],
                "resume": [{"peak_mem": 150_000_000}, {"peak_mem": 160_000_000}],
            })
            nights = self._load(tmp, [e])
            # Raw per-rep values as gate.collect sees them for calibration.
            per_rep = {sc: gate.collect(nights[0].records[sc])[0] for sc in _SCENARIOS}
            # Limits far above any proposal so every stepped metric can lower.
            budgets = self._budgets({(sc, m): 1e12
                                     for sc, steps in gate.RATCHET_STEP.items()
                                     for m in steps})
            decisions = _ratchet.decide(nights, budgets)
        checked = 0
        for sc, steps in gate.RATCHET_STEP.items():
            for m in steps:
                mode, h = gate.EXTRACTORS[sc][m][3]
                self.assertEqual(mode, gate.RATIO)
                vals = per_rep[sc][m]
                self.assertTrue(vals, f"{sc}.{m} has no data")
                expected = math.ceil(statistics.median(vals) * h)
                d = self._get(decisions, sc, m)
                self.assertAlmostEqual(d.week_max, statistics.median(vals), msg=f"{sc}.{m}")
                self.assertEqual(d.reason, "lowered", f"{sc}.{m}")
                self.assertEqual(d.new, expected, f"{sc}.{m}")
                checked += 1
        self.assertEqual(checked, sum(len(s) for s in gate.RATCHET_STEP.values()))


# ---------------------------------------------------------------------------
# OutputChecks and CliChecks: budgets/history/PR body writers and the CLI
# ---------------------------------------------------------------------------

_REAL_BUDGETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "budgets.json")
_CALIBRATED = {
    "_meta": {"counter": "cgroup-instructions", "arch": "aarch64",
              "ledger_generation": fixtures.LEDGER_GENERATION,
              "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION},
    "session": {
        "instr": {"limit": 2_000_000, "budget_note": "n"},
        "disk_w_mb": {"limit": 41, "budget_note": "n"},
        "peak_mem_mb": {"limit": 492, "budget_note": "n"},
        "think_instr": {"limit": 40e9},
        "submit_echo_max_ms": {"limit": 1000.0},
    },
    "resume": {
        "load_instr": {"limit": 2_000_000},
        "turn_instr": {"limit": 2_000_000},
        "peak_mem_mb": {"limit": 200},
    },
    "idle": {
        "instr": {"limit": 500},
        "read_mb": {"limit": 5.0},
        "stuck_instr": {"limit": 500},
        "stuck_read_mb": {"limit": 5.0},
        "pids_peak": {"limit": 10},
        "keylat_p95_ms": {"limit": 100.0},
    },
}


def _write_json(path: str, obj, indent=1) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(obj, indent=indent) + "\n")


class OutputChecks(unittest.TestCase):
    """Checks for apply_limits, dump_budgets, history_line and pr_body."""

    def _decisions(self, tmp, mb_week=(24_000_000, 24_100_000), nights=6, invalid=0):
        """Return (valid, invalid, decisions) with disk_w and peak_mem lowered."""
        entries = []
        for i in range(nights):
            entries.append(make_night(
                tmp, f"r{i}", f"sha{i}abcdef", created_at=f"2024-01-0{i + 1}T00:00:00Z",
                url=f"https://example.com/{i}",
                values={"session": [{"total": {"disk_w": mb_week[i % 2],
                                               "peak_mem": 300_000_000}}] * 2}))
        for j in range(invalid):
            entries.append(make_night(
                tmp, f"bad{j}", f"bad{j}abcdef", ok=False,
                created_at=f"2024-01-0{nights + j + 1}T00:00:00Z",
                url=f"https://example.com/bad{j}"))
        index = _write_index(tmp, entries)
        budgets = copy.deepcopy(_CALIBRATED)
        nights_ = _ratchet.load_nights(tmp, index)
        valid, inv = _ratchet.split_nights(nights_, budgets["_meta"], lambda s: True)
        return valid, inv, _ratchet.decide(valid, budgets)

    def test_roundtrip_identity(self):
        with open(_REAL_BUDGETS, encoding="utf-8") as f:
            raw = f.read()
        self.assertEqual(_ratchet.dump_budgets(json.loads(raw)), raw)

    def test_only_limits_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            _, _, decisions = self._decisions(tmp)
        old = copy.deepcopy(_CALIBRATED)
        snapshot = copy.deepcopy(old)
        new = _ratchet.apply_limits(old, decisions)
        self.assertEqual(old, snapshot)
        import difflib
        diff = [l for l in difflib.unified_diff(
            _ratchet.dump_budgets(old).splitlines(),
            _ratchet.dump_budgets(new).splitlines(), lineterm="", n=0)
            if l[:1] in "+-" and l[:3] not in ("+++", "---")]
        changed = {(d.scenario, d.metric) for d in decisions if d.lowered}
        self.assertEqual(len(diff), 2 * len(changed))
        self.assertTrue(all('"limit"' in l for l in diff), diff)
        self.assertEqual(new["session"]["disk_w_mb"]["limit"], 27)

    def test_one_lowered_changes_exactly_one_line(self):
        d = _ratchet.Decision("session", "disk_w_mb", 41.0, 27.0, 24.1, 24.1, "lowered")
        old = copy.deepcopy(_CALIBRATED)
        new = _ratchet.apply_limits(old, [d])
        a = _ratchet.dump_budgets(old).splitlines()
        b = _ratchet.dump_budgets(new).splitlines()
        self.assertEqual(len(a), len(b))
        diff = [(x, y) for x, y in zip(a, b) if x != y]
        self.assertEqual(diff, [('   "limit": 41,', '   "limit": 27,')])

    def test_no_key_added(self):
        d = _ratchet.Decision("session", "ghost_mb", None, None, 5.0, 5.0, "no budget")
        old = copy.deepcopy(_CALIBRATED)
        new = _ratchet.apply_limits(old, [d])
        self.assertEqual(_ratchet.dump_budgets(new), _ratchet.dump_budgets(old))
        self.assertIsNot(new, old)

    def test_history_line_shape(self):
        with tempfile.TemporaryDirectory() as tmp:
            valid, _, decisions = self._decisions(tmp)
        line = _ratchet.history_line("2026-W49", valid, decisions, "cgroup-instructions")
        self.assertNotIn(" ", line)
        obj = json.loads(line)
        self.assertEqual(list(obj), ["week", "from_sha", "to_sha", "nights", "valid",
                                     "counter", "metrics"])
        self.assertEqual(obj["from_sha"], "sha0abc")
        self.assertEqual(obj["to_sha"], "sha5abc")
        self.assertEqual((obj["nights"], obj["valid"]), (6, 6))
        lowered = {f"{d.scenario}.{d.metric}" for d in decisions if d.lowered}
        self.assertEqual(set(obj["metrics"]), lowered)
        m = obj["metrics"]["session.disk_w_mb"]
        self.assertEqual(list(m), ["before", "after", "week_max", "week_median"])
        self.assertEqual((m["before"], m["after"], m["week_max"]), (41, 27, 24.1))
        self.assertEqual(m["week_median"], 24.1)

    def test_history_nights_counts_invalid(self):
        with tempfile.TemporaryDirectory() as tmp:
            valid, _, decisions = self._decisions(tmp)
        obj = json.loads(_ratchet.history_line("w", valid, decisions, "c", total_nights=9))
        self.assertEqual((obj["nights"], obj["valid"]), (9, 6))

    def test_history_rounding_non_mb(self):
        d = _ratchet.Decision("session", "instr", 30e9, 21735347634.0,
                              19_759_407_849.0, 19_000_000_001.0, "lowered")
        n = _ratchet.Night("r", "abcdef123", "2024-01-01T00:00:00Z", "u")
        obj = json.loads(_ratchet.history_line("w", [n], [d], "c"))
        m = obj["metrics"]["session.instr"]
        self.assertEqual((m["week_max"], m["week_median"]), (19_800_000_000, 19_000_000_000))

    def test_history_rounded_counters_are_ints(self):
        """A rounded counter is written as 19800000000, not 19800000000.0."""
        d = _ratchet.Decision("session", "instr", 30e9, 21735347634.0,
                              19_759_407_849.0, 19_000_000_001.0, "lowered")
        n = _ratchet.Night("r", "abcdef123", "2024-01-01T00:00:00Z", "u")
        line = _ratchet.history_line("w", [n], [d], "c")
        self.assertIn('"week_max":19800000000,', line)
        self.assertIn('"week_median":19000000000}', line)

    def test_history_whole_mb_is_int_fractional_stays(self):
        d = _ratchet.Decision("session", "disk_w_mb", 41, 27, 24.0, 23.46, "lowered")
        n = _ratchet.Night("r", "abcdef123", "2024-01-01T00:00:00Z", "u")
        line = _ratchet.history_line("w", [n], [d], "c")
        self.assertIn('"week_max":24,', line)
        self.assertIn('"week_median":23.5}', line)

    def test_pr_body_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            valid, inv, decisions = self._decisions(tmp)
        body = _ratchet.pr_body(valid, inv, decisions, "cgroup-instructions")
        lines = body.splitlines()
        self.assertTrue(lines[0].startswith("Master got cheaper. This PR lowers"))
        self.assertIn("No limit goes up.", body)
        # The merge queue does not run the perf gate, so the reader is told
        # to merge only on a green run against current master.
        self.assertIn("**Before merging:** the merge queue does not run the perf gate.", body)
        self.assertIn("Merge only when the `Perf gate` run on this branch is green.", body)
        self.assertIn("update the branch from master", body)
        self.assertLess(body.index("Before merging"), body.index("| metric |"))
        for l in lines[:10]:
            if not l.startswith("|"):
                self.assertLessEqual(len(l), 80, l)
        head, _, tail = body.partition("<summary>Unchanged metrics")
        rows = [l for l in head.splitlines() if l.startswith("| ") and "." in l.split("|")[1]]
        want = [f"{d.scenario}.{d.metric}"
                for d in sorted((d for d in decisions if d.lowered), key=lambda d: d.change)]
        self.assertGreaterEqual(len(want), 3)
        self.assertEqual(want[-1], "session.peak_mem_mb")
        self.assertEqual([r.split("|")[1].strip() for r in rows], want)
        self.assertIn("| session.disk_w_mb | 41 | 27 | \u221234% | 24.1 |", head)
        self.assertNotIn("| idle.pids_peak |", head)
        self.assertIn("| idle.pids_peak |", tail)
        self.assertIn("| resume.load_instr | 2.00M | 1.25M | \u221238% | 1.00M |", head)
        self.assertNotIn("step table", body)
        self.assertIn("6/6 nights valid \u00b7 master sha0abc..sha5abc \u00b7 cgroup-instructions", body)
        self.assertNotIn("\u2014", body)

    def test_run_week_names_the_week_before(self):
        # The Monday run reads the nights of the week before.
        self.assertEqual(_ratchet.run_week(datetime.date(2026, 12, 7)), "2026-W49")
        # A dispatch later in the week names that same week.
        self.assertEqual(_ratchet.run_week(datetime.date(2026, 12, 9)), "2026-W50")
        # Across the year boundary: Mon 2027-01-04 reads 2026-W53.
        self.assertEqual(_ratchet.run_week(datetime.date(2027, 1, 4)), "2026-W53")

    def test_pr_body_large_number_suffix(self):
        d = _ratchet.Decision("session", "instr", 30e9, 21735347634.0,
                              19_759_407_849.0, 19e9, "lowered")
        n = _ratchet.Night("r", "abcdef123", "2024-01-01T00:00:00Z", "u")
        body = _ratchet.pr_body([n], [], [d], "c")
        self.assertIn("| session.instr | 30.00G | 21.74G | \u221228% | 19.76G |", body)
        self.assertIn("lowers 1 limit.", body)

    def test_pr_body_lists_invalid_nights(self):
        with tempfile.TemporaryDirectory() as tmp:
            valid, inv, decisions = self._decisions(tmp, invalid=1)
        self.assertEqual(len(inv), 1)
        body = _ratchet.pr_body(valid, inv, decisions, "c")
        self.assertIn("[2024-01-07](https://example.com/bad0) (skipped: failed rep in session)", body)
        self.assertEqual(body.count("- [2024-"), 7)
        self.assertIn("6/7 nights valid", body)


class CliChecks(unittest.TestCase):
    """Checks for main on synthetic artifacts."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = self._tmp.name
        self.art = os.path.join(self.tmp, "art")
        os.makedirs(self.art)
        self.out = os.path.join(self.tmp, "out")
        os.makedirs(self.out)
        self.budgets = os.path.join(self.out, "budgets.json")
        _write_json(self.budgets, _CALIBRATED)
        self.gh = os.path.join(self.out, "gh_output")
        self.addCleanup(os.environ.pop, "GITHUB_OUTPUT", None)
        os.environ["GITHUB_OUTPUT"] = self.gh

    def _p(self, name):
        return os.path.join(self.out, name)

    def _nights(self, good, bad=0, low=True):
        entries = []
        for i in range(good):
            vals = {"session": [{"total": {"disk_w": 24_000_000}}] * 2} if low else None
            entries.append(make_night(self.art, f"g{i}", f"sha{i}", values=vals,
                                      created_at=f"2024-01-0{i + 1}T00:00:00Z"))
        for j in range(bad):
            entries.append(make_night(self.art, f"b{j}", f"bad{j}", ok=False,
                                      created_at=f"2024-01-{j + 11}T00:00:00Z"))
        path = os.path.join(self.tmp, "index.json")
        _write_json(path, entries)
        return path

    def _run(self, index):
        return _ratchet.main([
            "--artifacts", self.art, "--index", index, "--budgets", self.budgets,
            "--history", self._p("history.jsonl"), "--pr-body", self._p("body.md"),
            "--summary", self._p("summary.md"), "--today", "2026-12-07",
            "--repo-root", self.tmp,
        ], is_current=lambda sha: True)

    def _gh(self):
        with open(self.gh, encoding="utf-8") as f:
            return f.read()

    def _written(self):
        return sorted(n for n in os.listdir(self.out) if n != "gh_output")

    def test_changed(self):
        self.assertEqual(self._run(self._nights(7)), 0)
        self.assertEqual(self._gh(), "status=changed\nweek=2026-W49\nreason=\n")
        self.assertEqual(self._written(),
                         ["body.md", "budgets.json", "history.jsonl", "summary.md"])
        with open(self.budgets, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["session"]["disk_w_mb"]["limit"], 27)
        with open(self._p("history.jsonl"), encoding="utf-8") as f:
            lines = f.read().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0])["nights"], 7)

    def test_unchanged(self):
        index = self._nights(7, low=False)
        # Current limits sit right at the week's level, so nothing lowers.
        b = copy.deepcopy(_CALIBRATED)
        for sc in b:
            for m in b[sc] if sc != "_meta" else []:
                b[sc][m]["limit"] = 1
        _write_json(self.budgets, b)
        with open(self.budgets, "rb") as f:
            before = f.read()
        self.assertEqual(self._run(index), 0)
        self.assertIn("status=unchanged", self._gh())
        with open(self.budgets, "rb") as f:
            self.assertEqual(f.read(), before)
        self.assertEqual(self._written(), ["budgets.json", "summary.md"])
        with open(self._p("summary.md"), encoding="utf-8") as f:
            text = f.read()
        self.assertIn("| metric | limit | new | week max | week median | reason |", text)
        row = [l for l in text.splitlines() if l.startswith("| session.disk_w_mb |")]
        self.assertEqual(len(row), 1)
        self.assertEqual(len(row[0].split("|")) - 2, 6)
        self.assertIn("| no room |", row[0])
        self.assertIn("| resume.turn_instr |", text)
        self.assertIn("| no room |", text)
        self.assertIn("reason=no metric has room to drop this week\n", self._gh())

    def test_skipped_four_nights(self):
        self.assertEqual(self._run(self._nights(4, bad=3)), 0)
        self.assertIn("status=skipped", self._gh())
        with open(self._p("summary.md"), encoding="utf-8") as f:
            self.assertIn("4 valid nights, need 5", f.read())
        self.assertEqual(self._written(), ["budgets.json", "summary.md"])
        self.assertIn("reason=4 valid nights, need 5\n", self._gh())
        # Exactly one line per key, so the workflow can read it.
        self.assertEqual(self._gh().splitlines(),
                         ["status=skipped", "week=2026-W49", "reason=4 valid nights, need 5"])

    def test_exactly_five_nights(self):
        self.assertEqual(self._run(self._nights(5)), 0)
        self.assertNotIn("status=skipped", self._gh())

    def test_empty_index(self):
        self.assertEqual(self._run(self._nights(0)), 0)
        self.assertIn("status=skipped", self._gh())

    def test_malformed_index(self):
        path = os.path.join(self.tmp, "bad.json")
        _write_json(path, {"x": 1})
        self._assert_error(path)

    def _run_err(self, index):
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            rc = self._run(index)
        return rc, err.getvalue()

    def _assert_error(self, index, *parts):
        rc, err = self._run_err(index)
        self.assertEqual(rc, 1)
        self.assertTrue(err.startswith("[ratchet] error:"), err)
        self.assertEqual(len(err.strip().splitlines()), 1, err)
        self.assertNotIn("Traceback", err)
        for p in parts:
            self.assertIn(p, err)
        self.assertFalse(os.path.exists(self.gh))

    def _corrupt(self, sc, line):
        """Write 7 good nights, then put line into g3's scenario file, mid-file."""
        index = self._nights(7)
        path = os.path.join(self.art, "g3", f"{sc}.jsonl")
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
        lines.insert(1, line)
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        return index, path

    def test_cli_bad_json_mid_file(self):
        index, path = self._corrupt("session", '{"scenario": "session", "ok": tr')
        self._assert_error(index, path + " line 2", "not valid JSON")

    def test_cli_non_object_line(self):
        index, path = self._corrupt("idle", '"just a string"')
        self._assert_error(index, path + " line 2", "not a JSON object")

    def test_cli_wrong_scenario(self):
        rec = _base_record("idle", True, "cgroup-instructions", "aarch64", "Neoverse-N2")
        index, path = self._corrupt("resume", json.dumps(rec))
        self._assert_error(index, path + " line 2", "scenario 'idle', expected 'resume'")

    def test_cli_missing_scenario(self):
        rec = _base_record("resume", True, "cgroup-instructions", "aarch64", "Neoverse-N2")
        del rec["scenario"]
        index, path = self._corrupt("resume", json.dumps(rec))
        self._assert_error(index, path + " line 2", "scenario None, expected 'resume'")

    def test_cli_missing_meta_key(self):
        for key in ("counter", "arch"):
            b = copy.deepcopy(_CALIBRATED)
            del b["_meta"][key]
            _write_json(self.budgets, b)
            self._assert_error(self._nights(7), f"budgets.json _meta.{key} is missing",
                               "pnpm run perf:budgets")

    def test_cli_missing_meta(self):
        b = copy.deepcopy(_CALIBRATED)
        del b["_meta"]
        _write_json(self.budgets, b)
        self._assert_error(self._nights(7), "budgets.json _meta.counter is missing")

    def test_cli_zero_counters_skip(self):
        """Five nights with instr=0 are all invalid: status=skipped, budgets unchanged."""
        entries = []
        for i in range(5):
            entries.append(make_night(
                self.art, f"z{i}", f"sha{i}",
                values={"session": [{"total": {"instr": 0}},
                                    {"total": {"instr": 0}}]},
                created_at=f"2024-01-{i + 1:02d}T00:00:00Z",
            ))
        path = os.path.join(self.tmp, "index_z.json")
        _write_json(path, entries)
        with open(self.budgets, "rb") as f:
            before = f.read()
        self.assertEqual(self._run(path), 0)
        self.assertIn("status=skipped", self._gh())
        self.assertIn("reason=0 valid nights, need 5", self._gh())
        with open(self.budgets, "rb") as f:
            self.assertEqual(f.read(), before)
        self.assertEqual(self._written(), ["budgets.json", "summary.md"])
        with open(self._p("summary.md"), encoding="utf-8") as f:
            self.assertIn("bad value for session.instr: 0", f.read())

    def test_cli_one_rep_skip(self):
        """Five nights with only 1 rep are all invalid: status=skipped."""
        entries = []
        for i in range(5):
            entries.append(make_night(
                self.art, f"q{i}", f"sha{i}",
                reps=1,
                created_at=f"2024-01-{i + 1:02d}T00:00:00Z",
            ))
        path = os.path.join(self.tmp, "index_q.json")
        _write_json(path, entries)
        self.assertEqual(self._run(path), 0)
        self.assertIn("status=skipped", self._gh())
        self.assertIn("reason=0 valid nights, need 5", self._gh())
        self.assertEqual(self._written(), ["budgets.json", "summary.md"])
        with open(self._p("summary.md"), encoding="utf-8") as f:
            self.assertIn("incomplete reps in session", f.read())

    def test_non_utf8_locale(self):
        """ratchet must write non-ASCII characters (U+2212, U+00B7) under a non-UTF-8 locale."""
        index = self._nights(7)
        argv = [
            "--artifacts", self.art, "--index", index, "--budgets", self.budgets,
            "--history", self._p("history.jsonl"), "--pr-body", self._p("body.md"),
            "--summary", self._p("summary.md"), "--today", "2026-12-07",
            "--repo-root", self.tmp,
        ]
        code = (
            "import sys, json, ratchet; "
            f"sys.exit(ratchet.main(json.loads({json.dumps(json.dumps(argv))}),"
            " is_current=lambda sha: True))"
        )
        env = {
            **os.environ,
            "PYTHONUTF8": "0",
            "PYTHONCOERCECLOCALE": "0",
            "LC_ALL": "C",
            "LANG": "C",
            "GITHUB_OUTPUT": self.gh,
        }
        result = subprocess.run(
            [sys.executable, "-c", code],
            cwd=os.path.dirname(os.path.abspath(__file__)),
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        with open(self._p("body.md"), encoding="utf-8") as f:
            body = f.read()
        self.assertIn("\u2212", body)
        self.assertIn("\u00b7", body)
        with open(self._p("summary.md"), encoding="utf-8") as f:
            self.assertIn("status: changed", f.read())
        self.assertIn("status=changed", self._gh())


# ---------------------------------------------------------------------------
# RepoChecks: Git tracking of the ratchet history file
# ---------------------------------------------------------------------------

_REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
_COMMITTED_BUDGETS = os.path.join(os.path.dirname(__file__), "budgets.json")
_HISTORY_REL = "tools/perf/history.jsonl"


class RepoChecks(unittest.TestCase):
    """The ratchet PR commits history.jsonl, so git must not ignore it."""

    @classmethod
    def setUpClass(cls):
        # A source copy without its own .git (a tarball, or a copy inside
        # another repo) cannot answer these checks. CI always has a checkout.
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=_REPO_ROOT,
                             capture_output=True, encoding="utf-8").stdout.strip()
        if not top or os.path.realpath(top) != os.path.realpath(_REPO_ROOT):
            raise unittest.SkipTest(f"{_REPO_ROOT} is not a git checkout")

    def _git(self, *args):
        return subprocess.run(["git", *args], cwd=_REPO_ROOT, capture_output=True)

    def test_history_not_ignored(self):
        # check-ignore exits 1 when the path is not ignored.
        self.assertEqual(self._git("check-ignore", "-q", _HISTORY_REL).returncode, 1)

    def test_history_tracked(self):
        self.assertEqual(self._git("ls-files", "--error-unmatch", _HISTORY_REL).returncode, 0)


# ---------------------------------------------------------------------------
# WorkflowChecks: token scopes in perf-ratchet.yml
# ---------------------------------------------------------------------------

_WORKFLOW_PATH = os.path.join(_REPO_ROOT, ".github", "workflows", "perf-ratchet.yml")
_PERF_GATE_PATH = os.path.join(_REPO_ROOT, ".github", "workflows", "perf-gate.yml")


def _step(lines: list[str], name: str) -> list[str]:
    """Return the stripped lines of the step called name, from a job's lines."""
    start = lines.index(f"- name: {name}")
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith("- ")),
               len(lines))
    return lines[start:end]


def _workflow_jobs(text: str) -> dict[str, list[str]]:
    """Split a workflow into {job id: its lines}.

    The runner has no YAML parser, so this reads the fixed layout of
    perf-ratchet.yml: job ids sit at two spaces under a top-level "jobs:".
    """
    jobs: dict[str, list[str]] = {}
    current = None
    in_jobs = False
    for line in text.splitlines():
        if line and not line[0].isspace():
            in_jobs = line.rstrip() == "jobs:"
            current = None
            continue
        if in_jobs and line.startswith("  ") and not line.startswith("   ") \
                and line.rstrip().endswith(":") and not line.lstrip().startswith("#"):
            current = line.strip()[:-1]
            jobs[current] = []
        elif current is not None:
            jobs[current].append(line.strip())
    return jobs


class WorkflowChecks(unittest.TestCase):
    """The third-party PR action must not run in a job that has actions: write."""

    @classmethod
    def setUpClass(cls):
        with open(_WORKFLOW_PATH, encoding="utf-8") as f:
            cls.jobs = _workflow_jobs(f.read())

    def _job_with(self, needle: str) -> str:
        found = [name for name, lines in self.jobs.items()
                 if any(needle in line for line in lines)]
        self.assertEqual(len(found), 1, f"want one job with {needle!r}, got {found}")
        return found[0]

    def test_parser_finds_both_jobs(self):
        self.assertEqual(sorted(self.jobs), ["ratchet", "start-ci"])

    def test_pr_action_job_cannot_write_actions(self):
        lines = self.jobs[self._job_with("peter-evans/create-pull-request@")]
        self.assertIn("actions: read", lines)
        self.assertNotIn("actions: write", lines)

    def test_dispatch_job_runs_no_actions(self):
        name = self._job_with("gh workflow run")
        lines = self.jobs[name]
        self.assertIn("actions: write", lines)
        self.assertEqual([l for l in lines if l.startswith(("uses:", "- uses:"))], [])
        self.assertIn("needs: ratchet", lines)

    def test_only_dispatch_job_writes_actions(self):
        writers = [name for name, lines in self.jobs.items() if "actions: write" in lines]
        self.assertEqual(writers, [self._job_with("gh workflow run")])

    def test_download_step_uses_fetch_nights(self):
        # A bare `gh run download ... || echo` hid API errors as missing
        # artifacts. The step must go through fetch_nights.py, which fails.
        lines = self.jobs["ratchet"]
        self.assertTrue(any("tools/perf/fetch_nights.py" in line for line in lines))
        self.assertEqual([line for line in lines if "gh run download" in line], [])

    def test_nightly_gate_uses_default_reps(self):
        # The ratchet requires exactly NIGHTLY_REPS reps, the --reps default.
        with open(_PERF_GATE_PATH, encoding="utf-8") as f:
            calls = [line for line in f if "pnpm run perf:gate" in line]
        self.assertEqual(len(calls), 1)
        self.assertNotIn("--reps", calls[0])

    def test_ratchet_job_requires_master(self):
        # From another branch every night looks outdated, and the stale
        # step would close a valid ratchet PR. The guard must come first.
        lines = self.jobs["ratchet"]
        first_step = next(line for line in lines if line.startswith("- "))
        self.assertEqual(first_step, "- name: Require master")
        step = _step(lines, "Require master")
        self.assertIn("if: github.ref != 'refs/heads/master'", step)
        self.assertIn("exit 1", step)

    def test_write_job_pins_every_action_by_sha(self):
        uses = [line.split("uses:", 1)[1].strip() for line in self.jobs["ratchet"]
                if line.startswith(("uses:", "- uses:"))]
        self.assertEqual(len(uses), 2)
        for ref in uses:
            self.assertRegex(ref, r"^[\w.-]+/[\w.-]+@[0-9a-f]{40} # v\d")

    def test_nightly_gate_skips_ratchet_checks(self):
        # A broken ratchet test must not stop the nightly measurement.
        with open(_PERF_GATE_PATH, encoding="utf-8") as f:
            jobs = _workflow_jobs(f.read())
        step = _step(jobs["perf-gate"], "Ratchet checks")
        self.assertIn("if: github.event_name != 'schedule'", step)

    def test_heavy_ledger_runs_nightly_and_on_calibration(self):
        with open(_PERF_GATE_PATH, encoding="utf-8") as f:
            text = f.read()
        expected = ("SCENARIOS: ${{ (github.event_name == 'schedule' || "
                    "github.event.inputs.calibrate == 'true') && 'all' || 'standard' }}")
        self.assertIn(expected, text)
        self.assertEqual(text.count('--scenarios "$SCENARIOS"'), 2)

    def test_job_timeout_tracks_the_lane(self):
        # A pull request runs the standard group, which fits in the original
        # 15 minutes. The heavy lane only runs nightly or on a calibration
        # dispatch, so only those get the long timeout.
        with open(_PERF_GATE_PATH, encoding="utf-8") as f:
            text = f.read()
        expected = ("timeout-minutes: ${{ (github.event_name == 'schedule' || "
                    "github.event.inputs.calibrate == 'true') && 120 || 20 }}")
        self.assertIn(expected, text)

    def test_step_helper_on_fixture(self):
        lines = ["steps:", "- name: a", "run: x", "- name: b", "if: y", "run: z"]
        self.assertEqual(_step(lines, "a"), ["- name: a", "run: x"])
        self.assertEqual(_step(lines, "b"), ["- name: b", "if: y", "run: z"])

    def test_parser_on_fixture(self):
        text = (
            "name: x\n"
            "jobs:\n"
            "  # a comment\n"
            "  a:\n"
            "    permissions:\n"
            "      actions: read\n"
            "  b:\n"
            "    steps:\n"
            "      - uses: foo/bar@abc\n"
            "env:\n"
            "  c:\n"
        )
        self.assertEqual(_workflow_jobs(text), {
            "a": ["permissions:", "actions: read"],
            "b": ["steps:", "- uses: foo/bar@abc"],
        })


# ---------------------------------------------------------------------------
# BacktestWorkflowChecks: scenario selection in perf-backtest.yml
# ---------------------------------------------------------------------------

_BACKTEST_PATH = os.path.join(_REPO_ROOT, ".github", "workflows", "perf-backtest.yml")


class BacktestWorkflowChecks(unittest.TestCase):

    @classmethod
    def setUpClass(cls):
        with open(_BACKTEST_PATH, encoding="utf-8") as f:
            cls.text = f.read()
        cls.jobs = _workflow_jobs(cls.text)

    def _step(self, name):
        return "\n".join(_step(self.jobs["backtest"], name))

    def test_scenarios_input_accepts_free_form_values(self):
        # The dispatch input widened from a two-value choice to any
        # comma-separated scenario list or group alias.
        self.assertIn("scenarios:", self.text)
        self.assertNotIn('default: "standard"\n        required: false\n      gate_scenarios:', self.text)

    def test_legacy_gate_scenarios_input_is_still_accepted(self):
        # The pre-rename input stays dispatchable so existing callers do not
        # break; it is resolved as a fallback, not dropped.
        self.assertIn("gate_scenarios:", self.text)
        step = self._step("Resolve selected scenarios")
        self.assertIn("inputs.gate_scenarios", step)
        self.assertIn("LEGACY_SCENARIOS", step)

    def test_explicit_scenarios_wins_over_the_legacy_alias(self):
        step = self._step("Resolve selected scenarios")
        # The new input carries no default, so an empty value is what "not
        # supplied" looks like; an explicit value must win.
        self.assertIn('SELECTED="$SCENARIOS"', step)
        self.assertIn('if [ -z "$SELECTED" ]', step)

    def test_advisory_lanes_follow_the_resolved_selection(self):
        # The advisory step must key off the resolved scenario list, not the
        # raw dispatch string: a mixed list expands to a set that contains
        # idle even when the raw string does not name it.
        step = self._step("Resolve selected scenarios")
        self.assertIn("gate.parse_scenarios", step)
        self.assertIn('"idle" in gate.parse_scenarios', step)
        self.assertIn("steps.scenario_selection.outputs.advisory", self.text)
        self.assertNotIn("contains(inputs.scenarios, 'idle')", self.text)

    def test_selection_is_canonicalised_before_it_is_written(self):
        # The value written to the output file must be the parser's canonical
        # form: one newline-free line, so a crafted dispatch value cannot
        # inject extra output keys, and an unknown scenario fails here.
        step = self._step("Resolve selected scenarios")
        self.assertIn('print(",".join(gate.parse_scenarios(sys.argv[1])))', step)
        self.assertIn('echo "scenarios=$RESOLVED"', step)
        self.assertNotIn('echo "scenarios=$SELECTED"', step)

    def test_gate_runs_the_resolved_scenario_list(self):
        # The gate must measure what the selection step resolved.
        run = self._step("Run perf gate")
        self.assertIn("steps.scenario_selection.outputs.scenarios", run)
        self.assertIn('--scenarios "$GATE_SCENARIOS"', run)

    def test_resolved_selection_is_a_valid_scenario_list(self):
        # Every alias the dispatch accepts must parse; the resolution step
        # fails closed on an unknown one.
        for spec in ("standard", "all", "ledger", "standard,ledger", "ledger,standard",
                     "cold,session,resume,idle", "idle"):
            self.assertTrue(gate.parse_scenarios(spec))
        for spec in ("bogus", "standard,bogus", ""):
            with self.assertRaises(SystemExit):
                gate.parse_scenarios(spec)


# ---------------------------------------------------------------------------
# StalePrChecks: pick_stale_pr logic and CLI
# ---------------------------------------------------------------------------

def _pr(number, cross=False, owner="getkimchi", labels=("perf-ratchet",)):
    """Return the gh JSON shape for a PR used in stale-PR tests."""
    return {
        "number": number,
        "isCrossRepository": cross,
        "headRepositoryOwner": {"login": owner},
        "labels": [{"name": l} for l in labels],
    }


_STALE_PR_PATH = os.path.join(os.path.dirname(__file__), "stale_pr.py")


class ReconcileModeChecks(unittest.TestCase):
    """A rep that reconciled in a different implementation than requested
    measures a different system: its numbers are not comparable to the
    budgets, so the lane must not pass on it."""

    def _ledger(self, **overrides):
        record = _base_record("ledger", True, "cgroup-instructions", "aarch64", "Neoverse-V3")
        record.update({"source_sha": "a" * 40, "harness_sha": "a" * 40})
        record.update(overrides)
        return record

    def test_matching_mode_is_not_flagged(self):
        self.assertIsNone(gate.reconcile_mode_mismatch([
            self._ledger(reconcile_mode_requested="worker", reconcile_mode="worker",
                         reconcile_mode_observation="current-process-status")]))

    def test_inline_fallback_is_flagged(self):
        reason = gate.reconcile_mode_mismatch([
            self._ledger(reconcile_mode_requested="worker", reconcile_mode="inline",
                         reconcile_mode_observation="current-process-status")])
        self.assertIsNotNone(reason)
        self.assertIn("worker", reason)
        self.assertIn("inline", reason)

    def test_unobserved_mode_is_flagged(self):
        # The rep cannot prove it ran the requested implementation.
        reason = gate.reconcile_mode_mismatch([
            self._ledger(reconcile_mode_requested="worker", reconcile_mode=None,
                         reconcile_mode_observation="FileNotFoundError")])
        self.assertIsNotNone(reason)
        self.assertIn("none", reason)

    def test_explicit_inline_backtest_still_passes(self):
        # An inline run that asked for inline is the measured implementation.
        self.assertIsNone(gate.reconcile_mode_mismatch([
            self._ledger(reconcile_mode_requested="inline", reconcile_mode="inline",
                         reconcile_mode_observation="current-process-status")]))

    def test_rep_without_a_requested_mode_is_not_flagged(self):
        # A run that did not request a mode is not gated on one.
        self.assertIsNone(gate.reconcile_mode_mismatch([self._ledger(reconcile_mode="worker")]))

    def test_dry_run_fails_closed_on_a_mode_mismatch(self):
        with tempfile.TemporaryDirectory(prefix="kimchi-mode-check-") as tmp:
            runs = os.path.join(tmp, "ledger.jsonl")
            with open(runs, "w") as f:
                f.write(json.dumps(self._ledger(reconcile_mode_requested="worker",
                                               reconcile_mode="inline",
                                               reconcile_mode_observation="current-process-status")) + "\n")
            # Hermetic budgets: the committed file legitimately lags the harness
            # between a generation bump and its recalibration, and this test
            # gates on the mode check, not on generation staleness.
            budgets = os.path.join(tmp, "budgets.json")
            with open(_COMMITTED_BUDGETS, encoding="utf-8") as f:
                committed = json.load(f)
            committed["_meta"]["ledger_generation"] = fixtures.LEDGER_GENERATION
            committed["_meta"]["ledger_work_generation"] = fixtures.LEDGER_WORK_GENERATION
            with open(budgets, "w") as f:
                json.dump(committed, f)
            proc = subprocess.run(
                [sys.executable, os.path.join(os.path.dirname(__file__), "gate.py"),
                 "--dry-run", "--scenarios", "ledger", "--runs", runs, "--budgets", budgets],
                capture_output=True, text=True, check=False)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("reconcile-mode", proc.stdout)

    def _night(self, mode=None, requested=None):
        records = {}
        for scenario in _ratchet.SCENARIOS:
            base = _base_record(scenario, True, "cgroup-instructions", "aarch64", "Neoverse-V3")
            reps = []
            for rep in (0, 1):
                record = dict(base, rep=rep)
                if requested is not None:
                    record["reconcile_mode_requested"] = requested
                    record["reconcile_mode"] = mode
                    record["reconcile_mode_observation"] = "current-process-status"
                reps.append(record)
            records[scenario] = reps
        return _ratchet.Night(run_id="1", head_sha="a" * 40,
                              created_at="2026-12-17T02:45:38Z", url="https://example",
                              records=records)

    def _meta(self):
        return {"counter": "cgroup-instructions", "ledger_generation": fixtures.LEDGER_GENERATION,
                "ledger_work_generation": fixtures.LEDGER_WORK_GENERATION, "arch": "aarch64"}

    def test_ratchet_rejects_a_night_with_a_mode_mismatch(self):
        # A night whose reps reconciled in a different implementation than the
        # one requested must not inform a limit calibrated against that one.
        reason = _ratchet.invalid_reason(self._night("inline", "worker"), self._meta(), None, True)
        self.assertIsNotNone(reason)
        self.assertIn("reconcile mode mismatch", reason)

    def test_ratchet_rejects_a_night_with_an_unobserved_mode(self):
        reason = _ratchet.invalid_reason(self._night(None, "worker"), self._meta(), None, True)
        self.assertIsNotNone(reason)
        self.assertIn("reconcile mode mismatch", reason)

    def test_ratchet_accepts_a_matching_night(self):
        self.assertIsNone(_ratchet.invalid_reason(self._night("worker", "worker"), self._meta(), None, True))
        self.assertIsNone(_ratchet.invalid_reason(self._night(), self._meta(), None, True))

    def test_calibration_mode_is_read_from_the_records(self):
        # The mode a calibration measured in is what the budgets record.
        worker = self._ledger(reconcile_mode_requested="worker", reconcile_mode="worker")
        self.assertEqual(gate._calibration_mode({"ledger": [worker]}), "worker")
        inline = self._ledger(reconcile_mode_requested="inline", reconcile_mode="inline")
        self.assertEqual(gate._calibration_mode({"ledger": [inline]}), "inline")
        # A run that requested no mode proves nothing about how it reconciled.
        self.assertIsNone(gate._calibration_mode({"ledger": [self._ledger()]}))
        self.assertIsNone(gate._calibration_mode({}))

    def test_committed_budgets_record_their_reconciliation_mode(self):
        # Without this key a calibration in another mode would silently
        # replace limits that were measured against the worker.
        with open(os.path.join(os.path.dirname(__file__), "budgets.json"), encoding="utf-8") as f:
            committed = json.load(f)
        self.assertEqual(committed.get("_meta", {}).get("reconcile_mode"), "worker")

    def test_a_mode_less_calibration_keeps_the_committed_mode(self):
        # A run that requested no mode proves nothing about how it
        # reconciled. Rewriting mode-labelled budgets with unlabelled ones
        # would drop the label and disarm the check for every later
        # calibration, so the label is carried forward.
        with tempfile.TemporaryDirectory(prefix="kimchi-mode-less-cal-") as tmp:
            budgets = os.path.join(tmp, "budgets.json")
            with open(_COMMITTED_BUDGETS, encoding="utf-8") as f:
                committed = json.load(f)
            with open(budgets, "w") as f:
                json.dump(committed, f)
            records = []
            for rep in range(_ratchet.NIGHTLY_REPS):
                record = self._ledger(source_sha="a" * 40, harness_sha="a" * 40)
                record["rep"] = rep
                records.append(record)
            with mock.patch.dict(os.environ, {"KIMCHI_PERF_SOURCE_SHA": "a" * 40,
                                             "KIMCHI_PERF_HARNESS_SHA": "a" * 40}), \
                    mock.patch.object(gate, "run_scenarios", return_value=({"ledger": records}, set())), \
                    mock.patch.object(sys, "argv", ["gate.py", "--binary", sys.executable,
                                                     "--calibrate", "--budgets", budgets,
                                                     "--scenarios", "ledger", "--reps", "2"]):
                gate.main()
            with open(budgets, encoding="utf-8") as f:
                written = json.load(f)
            self.assertEqual(written["_meta"].get("reconcile_mode"), "worker")


class StalePrChecks(unittest.TestCase):
    """Checks for stale_pr.pick_stale_pr and the stale_pr CLI."""

    def test_null_owner_skipped(self):
        # gh can return null fields; a PR without a known owner is not ours.
        pr = dict(_pr(5), headRepositoryOwner=None)
        self.assertIsNone(stale_pr.pick_stale_pr([pr], "getkimchi"))

    def test_null_labels_skipped(self):
        pr = dict(_pr(5), labels=None)
        self.assertIsNone(stale_pr.pick_stale_pr([pr], "getkimchi"))

    def test_upstream_and_fork_same_branch(self):
        # Fork PR is cross-repository; only the owned PR matches.
        self.assertEqual(
            stale_pr.pick_stale_pr([_pr(7, cross=True, owner="someone"), _pr(5)], "getkimchi"),
            5,
        )

    def test_only_fork(self):
        # Cross-repository PR must not match.
        self.assertIsNone(
            stale_pr.pick_stale_pr([_pr(7, cross=True, owner="someone")], "getkimchi")
        )

    def test_cross_repo_with_our_owner(self):
        # isCrossRepository alone must reject the PR, even when the owner
        # and label match.
        self.assertIsNone(
            stale_pr.pick_stale_pr([_pr(7, cross=True)], "getkimchi")
        )

    def test_same_repo_without_label(self):
        # Owned PR without the perf-ratchet label must not match.
        self.assertIsNone(
            stale_pr.pick_stale_pr([_pr(5, labels=())], "getkimchi")
        )

    def test_other_owner_not_cross(self):
        # Defense in depth: different owner even if not flagged cross-repository.
        self.assertIsNone(
            stale_pr.pick_stale_pr([_pr(5, owner="someone")], "getkimchi")
        )

    def test_empty(self):
        # Empty list produces no match.
        self.assertIsNone(stale_pr.pick_stale_pr([], "getkimchi"))

    def test_owner_case_insensitive(self):
        # Owner comparison is case-insensitive.
        self.assertEqual(
            stale_pr.pick_stale_pr([_pr(5, owner="GetKimchi")], "getkimchi"),
            5,
        )

    def test_two_owned_raise(self):
        # More than one match must raise ValueError.
        with self.assertRaises(ValueError):
            stale_pr.pick_stale_pr([_pr(5), _pr(6)], "getkimchi")

    def test_cli_prints_number(self):
        # CLI prints the PR number followed by a newline when exactly one matches.
        result = subprocess.run(
            [sys.executable, _STALE_PR_PATH, "--owner", "getkimchi"],
            input=json.dumps([_pr(7, cross=True, owner="x"), _pr(5)]),
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "5\n")

    def test_cli_no_match_prints_nothing(self):
        # CLI prints nothing and exits 0 when there is no match.
        result = subprocess.run(
            [sys.executable, _STALE_PR_PATH, "--owner", "getkimchi"],
            input="[]",
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def test_cli_two_owned_fails(self):
        # CLI exits 1 and reports both PR numbers on stderr when multiple match.
        result = subprocess.run(
            [sys.executable, _STALE_PR_PATH, "--owner", "getkimchi"],
            input=json.dumps([_pr(5), _pr(6)]),
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("2 open ratchet PRs match: #5, #6", result.stderr)

    def test_cli_utf8_stdin_under_c_locale(self):
        # stdin must be read with explicit UTF-8, not the process locale encoding.
        # PYTHONIOENCODING=ascii:strict forces sys.stdin to use strict ASCII, so
        # sys.stdin.read() raises UnicodeDecodeError on non-ASCII bytes.
        # stdin.buffer.read().decode('utf-8') bypasses this and works under any locale.
        env = {
            **os.environ,
            "LANG": "C",
            "LC_ALL": "C",
            "PYTHONUTF8": "0",
            "PYTHONIOENCODING": "ascii:strict",
        }
        # The non-ASCII text is in a label, not the owner: on Linux the C
        # locale decodes argv as ASCII, so a non-ASCII --owner never matches.
        # GitHub logins are ASCII anyway.
        # ensure_ascii=False emits literal UTF-8 bytes; default json.dumps escapes
        # non-ASCII as \uXXXX (all ASCII), which would not trigger the bug.
        pr = _pr(5, labels=("perf-ratchet", "caf\u00e9"))
        raw = json.dumps([pr], ensure_ascii=False).encode("utf-8")
        result = subprocess.run(
            [sys.executable, _STALE_PR_PATH, "--owner", "getkimchi"],
            input=raw,
            capture_output=True,
            env=env,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"5\n")


# ---------------------------------------------------------------------------
# FetchNightsChecks: fetch_nights.py against a fake gh
# ---------------------------------------------------------------------------

_FETCH_NIGHTS_PATH = os.path.join(os.path.dirname(__file__), "fetch_nights.py")

# Replies come from FAKE_GH_SPEC: {run_id: {"artifacts": [...]} or
# {"api_error": true} or {"download_error": true}}. Every call is logged.
_FAKE_GH = r'''#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
with open(os.environ["FAKE_GH_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\n")
spec = json.loads(os.environ["FAKE_GH_SPEC"])
if args[0] == "api":
    run_id = args[1].split("/runs/")[1].split("/")[0]
    entry = spec[run_id]
    if entry.get("api_error"):
        sys.stderr.write("HTTP 502: Bad Gateway\n")
        sys.exit(1)
    print(json.dumps({"artifacts": entry.get("artifacts", [])}))
elif args[:2] == ["run", "download"]:
    run_id, out = args[2], args[args.index("-D") + 1]
    if spec[run_id].get("download_error"):
        sys.stderr.write("HTTP 403: rate limit exceeded\n")
        sys.exit(1)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "session.jsonl"), "w", encoding="utf-8") as f:
        f.write("{}\n")
else:
    sys.exit(2)
'''


def _art(name="perf-gate-runs", expired=False):
    return {"name": name, "expired": expired}


class FetchNightsChecks(unittest.TestCase):
    """Only a missing or expired artifact may skip a night; other errors fail."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = self._tmp.name
        bindir = os.path.join(self.tmp, "bin")
        os.makedirs(bindir)
        gh = os.path.join(bindir, "gh")
        with open(gh, "w", encoding="utf-8") as f:
            f.write(_FAKE_GH)
        os.chmod(gh, 0o755)
        self.bindir = bindir
        self.log = os.path.join(self.tmp, "gh.log")
        self.out = os.path.join(self.tmp, "artifacts")

    def _run(self, spec: dict):
        index = _write_index(self.tmp, [{"run_id": r} for r in spec])
        env = {
            **os.environ,
            "PATH": self.bindir + os.pathsep + os.environ.get("PATH", ""),
            "FAKE_GH_SPEC": json.dumps(spec),
            "FAKE_GH_LOG": self.log,
        }
        return subprocess.run(
            [sys.executable, _FETCH_NIGHTS_PATH, "--index", index, "--out", self.out],
            capture_output=True, encoding="utf-8", env=env,
        )

    def _calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as f:
            return [json.loads(line) for line in f]

    def _downloaded(self):
        return sorted(os.listdir(self.out)) if os.path.isdir(self.out) else []

    def test_downloads_present_artifacts(self):
        result = self._run({"1": {"artifacts": [_art()]}, "2": {"artifacts": [_art()]}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._downloaded(), ["1", "2"])
        self.assertIn("run 1: downloaded", result.stdout)

    def test_missing_artifact_skipped(self):
        result = self._run({"1": {"artifacts": []}, "2": {"artifacts": [_art()]}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._downloaded(), ["2"])
        self.assertIn("run 1: no perf-gate-runs artifact (missing or expired), skipped", result.stdout)
        self.assertNotIn(["run", "download", "1"], [c[:3] for c in self._calls()])

    def test_expired_artifact_skipped(self):
        result = self._run({"1": {"artifacts": [_art(expired=True)]}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._downloaded(), [])
        self.assertIn("missing or expired", result.stdout)

    def test_other_artifact_name_skipped(self):
        result = self._run({"1": {"artifacts": [_art(name="recalibrated-budgets")]}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._downloaded(), [])

    def test_api_error_fails(self):
        result = self._run({"1": {"api_error": True}, "2": {"artifacts": [_art()]}})
        self.assertEqual(result.returncode, 1)
        self.assertIn("HTTP 502: Bad Gateway", result.stderr)
        # It stops at the first error and does not go on to later runs.
        self.assertEqual(self._downloaded(), [])
        self.assertEqual(len(self._calls()), 1)

    def test_download_error_fails(self):
        result = self._run({"1": {"artifacts": [_art()], "download_error": True}})
        self.assertEqual(result.returncode, 1)
        self.assertIn("HTTP 403: rate limit exceeded", result.stderr)

    def test_empty_index(self):
        result = self._run({})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._calls(), [])
        self.assertEqual(self._downloaded(), [])

    def test_api_asks_for_this_run(self):
        self._run({"42": {"artifacts": []}})
        self.assertEqual(self._calls(), [
            ["api", "repos/{owner}/{repo}/actions/runs/42/artifacts?name=perf-gate-runs"],
        ])


if __name__ == "__main__":
    unittest.main()
