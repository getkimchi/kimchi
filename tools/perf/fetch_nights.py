"""Download the perf-gate-runs artifact of each nightly run in the index.

A run without the artifact (never uploaded, or expired) is skipped and
the ratchet counts it as an invalid night. Any other gh failure stops the
job: if an API error looked like a missing artifact, the week could be
skipped and the stale-PR step would close a valid ratchet PR.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

ARTIFACT = "perf-gate-runs"


class FetchError(Exception):
    pass


def _gh(*args: str) -> str:
    result = subprocess.run(["gh", *args], capture_output=True, encoding="utf-8")
    if result.returncode != 0:
        raise FetchError(f"gh {' '.join(args)} failed ({result.returncode}): {result.stderr.strip()}")
    return result.stdout


def has_artifact(run_id: str) -> bool:
    """True if the run holds an unexpired perf-gate-runs artifact."""
    # {owner}/{repo} is filled in by gh from GH_REPO.
    raw = _gh("api", f"repos/{{owner}}/{{repo}}/actions/runs/{run_id}/artifacts?name={ARTIFACT}")
    artifacts = json.loads(raw).get("artifacts") or []
    return any(a.get("name") == ARTIFACT and not a.get("expired") for a in artifacts)


def fetch(index: list[dict], out_dir: str) -> list[str]:
    """Download each run's artifact into out_dir/<run_id>. Return skipped run IDs."""
    skipped = []
    for entry in index:
        run_id = entry["run_id"]
        if not has_artifact(run_id):
            print(f"[fetch-nights] run {run_id}: no {ARTIFACT} artifact (missing or expired), skipped")
            skipped.append(run_id)
            continue
        _gh("run", "download", run_id, "-n", ARTIFACT, "-D", os.path.join(out_dir, run_id))
        print(f"[fetch-nights] run {run_id}: downloaded")
    return skipped


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", required=True, help="index.json with run_id per night")
    parser.add_argument("--out", required=True, help="directory for the downloaded artifacts")
    args = parser.parse_args(argv)

    with open(args.index, encoding="utf-8") as f:
        index = json.load(f)
    os.makedirs(args.out, exist_ok=True)
    try:
        fetch(index, args.out)
    except FetchError as exc:
        print(f"[fetch-nights] error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
