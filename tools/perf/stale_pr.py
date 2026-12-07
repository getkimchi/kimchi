"""Pick the repository's own stale ratchet PR from gh pr list output.

gh pr list --head matches by branch name only, so a fork PR named
perf/budget-ratchet would be incorrectly closed without this filter.
"""
from __future__ import annotations

import argparse
import json
import sys


def pick_stale_pr(prs: list[dict], owner: str) -> int | None:
    """Return the number of the single owned ratchet PR, or None.

    A PR matches when all three hold:
    - isCrossRepository is False
    - headRepositoryOwner.login matches owner (case-insensitive)
    - at least one label has name == "perf-ratchet"

    Raises ValueError when more than one PR matches.
    """
    matches = []
    for pr in prs:
        if pr.get("isCrossRepository"):
            continue
        login = (pr.get("headRepositoryOwner") or {}).get("login") or ""
        if login.casefold() != owner.casefold():
            continue
        label_names = {lbl.get("name") for lbl in pr.get("labels") or []}
        if "perf-ratchet" not in label_names:
            continue
        matches.append(pr["number"])

    if len(matches) > 1:
        listed = ", ".join(f"#{n}" for n in matches)
        raise ValueError(
            f"{len(matches)} open ratchet PRs match: {listed};"
            " close the extra ones by hand"
        )
    return matches[0] if matches else None


def main(argv=None) -> int:
    """CLI: read JSON list from stdin, print the stale PR number to stdout."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True, help="GitHub repository owner login")
    args = parser.parse_args(argv)

    raw = sys.stdin.buffer.read().decode("utf-8")
    prs = json.loads(raw)

    try:
        number = pick_stale_pr(prs, args.owner)
    except ValueError as exc:
        print(f"[stale-pr] error: {exc}", file=sys.stderr)
        return 1

    if number is not None:
        print(number)
    return 0


if __name__ == "__main__":
    sys.exit(main())
