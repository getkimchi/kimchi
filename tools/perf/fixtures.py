#!/usr/bin/env python3
"""Deterministic synthetic fixtures for the kimchi perf gate.

Three generators, all seeded and reproducible:
  - write_big_session(): a large multi-compaction session JSONL for the resume gate.
  - make_repo(): a small git repository with real commits and reflog.
  - aged_home(): a kimchi HOME whose accumulated data (ledger, bookkeeping,
    reporting queue) matches the *shape* of a long-lived real install at a
    reduced, CI-sized scale.

No real user data is copied; the shapes are transcriptions of the product's
validators and must stay in lockstep with them (see README "Fixtures"):
  - src/extensions/pr-cost-reporting/ledger/schema.ts (LEDGER_SCHEMA, SCHEMA_VERSION)
  - src/extensions/pr-cost-reporting/queue.ts (ReportingState, validateEntry, FrozenSnapshot)
  - src/extensions/pr-cost-reporting/snapshot.ts (WireSnapshot/validateSnapshot)
  - src/extensions/work-attribution/summary.ts (record() journal validation)
  - src/extensions/work-attribution/file-transitions.ts (isTransition)
The `--selfcheck` mode of scenarios.py asserts the engagement of the parts
that drift silently (state.json loads, frozen notes scan, journals import).
"""
import contextlib
import time
import datetime
import hashlib
import json
import os
import sqlite3
import shutil
import subprocess
import uuid

NS = uuid.UUID("b3a1c0de-0000-4000-8000-000000000000")
BASE_MS = 1793232000000  # 2026-10-29T00:00:00Z: deterministic, within the current billing window
LEDGER_GENERATION = "ledger-heavy-v2"
# Fixed-work ledger view: the same retained outbox history and a smaller record/
# journal profile whose reconcile passes fit the product's 3 s pass budget on
# the slower CI CPU. Its own generation so its budgets stay separate.
# v2: the batch sampler now flushes before each batch boundary, so the
# completed pass lands inside its batch instead of leaking into the next one;
# per-batch instruction counts rose accordingly and the v1 budgets no longer
# describe this measurement.
LEDGER_WORK_GENERATION = "ledger-work-v2"

LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS journal_cursor (
	path TEXT PRIMARY KEY, dev INTEGER NOT NULL, ino INTEGER NOT NULL,
	generation INTEGER NOT NULL, offset INTEGER NOT NULL, boundary_hash TEXT NOT NULL,
	updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS work_records (
	record_hash TEXT PRIMARY KEY, type TEXT NOT NULL, work_id TEXT NOT NULL,
	session_id TEXT NOT NULL, body TEXT NOT NULL, source_path TEXT NOT NULL,
	source_generation INTEGER NOT NULL, source_offset INTEGER, imported_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS work_records_work ON work_records(work_id);
CREATE INDEX IF NOT EXISTS work_records_session ON work_records(session_id);
CREATE INDEX IF NOT EXISTS work_records_type ON work_records(type);
CREATE TABLE IF NOT EXISTS pending_translation (
	record_hash TEXT PRIMARY KEY, work_id TEXT NOT NULL, type TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS work_projection_head (
	work_id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS work_projection_rows (
	work_id TEXT NOT NULL, log TEXT NOT NULL, key TEXT NOT NULL, pos INTEGER NOT NULL, body TEXT NOT NULL,
	PRIMARY KEY (work_id, log, key));
CREATE TABLE IF NOT EXISTS outbox_events (
	id TEXT PRIMARY KEY, account_key TEXT NOT NULL, entity_id TEXT NOT NULL, kind TEXT NOT NULL,
	body BLOB NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL, acked_at INTEGER,
	blocked TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox_events(account_key, acked_at, created_at);
CREATE INDEX IF NOT EXISTS outbox_entity ON outbox_events(entity_id);
CREATE TABLE IF NOT EXISTS outbox_batches (
	id TEXT PRIMARY KEY, account_key TEXT NOT NULL, body BLOB NOT NULL, event_ids BLOB NOT NULL,
	created_at INTEGER NOT NULL, order_key TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS delivery_state (
	account_key TEXT PRIMARY KEY, retry_at INTEGER NOT NULL, attempts INTEGER NOT NULL,
	last_error TEXT, batch_bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS diagnostics (code TEXT PRIMARY KEY, count INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bookkeeping (
	work_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL,
	PRIMARY KEY (work_id, name));
CREATE TABLE IF NOT EXISTS work_dirty (work_id TEXT PRIMARY KEY);
"""
# Mirrors SCHEMA_VERSION in src/extensions/pr-cost-reporting/ledger/schema.ts;
# a mismatch makes the store refuse to open, so keep them in lockstep.
SCHEMA_VERSION = 1


def _work_id(i):
    return str(uuid.uuid5(NS, f"work-{i}"))


# The account the aged home's queued reports were recorded under (aged_home);
# the healthy-idle lane's fake server verifies the API key as this account.
HEALTHY_ACCOUNT = {"organizationId": _work_id(900), "userId": _work_id(901)}


def _session_id(i):
    return str(uuid.uuid5(NS, f"session-{i}"))


def _sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def _iso(ms):
    dt = datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def js(obj):
    """JSON.stringify-compatible serialization: no spaces, non-ASCII kept verbatim.

    queue.ts composes state keys and frozen ids from JSON.stringify output and
    compares them byte-for-byte, so every embedded blob must round-trip the
    same way JavaScript would write it.
    """
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


# ---------------------------------------------------------------- clean HOME
# kimchi's one-time initial survey (src/extensions/surveys/survey.ts) opens a
# selector after the third coding prompt and takes keyboard focus. Every
# lane starts from a HOME where it was already seen, like any returning
# user: a popup is a test artifact, not a measured user path.
INITIAL_SURVEY_ID = "019e87cc-5033-0000-d9bd-5e6501640b6e"


def seed_managed_tools(agent):
    """Pre-install the managed search tools the TUI ensures on startup.

    The TUI ensures fd and ripgrep on startup and downloads them when they
    are missing from the agent bin dir and PATH (the download leaves the two
    binaries behind in harness/bin). That network path is nondeterministic:
    its writes are only counted when a sample catches the short-lived tar
    child, so the session disk_w budget moved by up to a third between runs.
    The scripted model never calls the grep/find tools, so placeholder
    binaries in the agent bin dir short-circuit the lookup with a fixed, tiny
    footprint."""
    bin_dir = os.path.join(agent, "bin")
    os.makedirs(bin_dir, exist_ok=True)
    for name in ("fd", "rg"):
        path = os.path.join(bin_dir, name)
        with open(path, "w") as handle:
            handle.write("#!/bin/sh\nexit 0\n")
        os.chmod(path, 0o755)


def seed_clean_home(home, base_url, skill_count=0):
    """A minimal, migration-complete kimchi HOME against the fake provider.

    When requested, seed real discovered-tier user skills outside the managed
    harness/bundled roots and make their root explicit in skillPaths. This is
    the tier included in the first-prompt command-derived registry seed.
    """
    cfg_dir = os.path.join(home, ".config", "kimchi")
    agent = os.path.join(cfg_dir, "harness")
    os.makedirs(agent, exist_ok=True)
    seed_managed_tools(agent)
    with open(os.path.join(home, ".gitconfig"), "w") as g:
        g.write("[user]\n\tname = bench\n\temail = bench@example.com\n[init]\n\tdefaultBranch = main\n")
    skill_root = os.path.join(cfg_dir, "user-skills")
    for i in range(skill_count):
        name = f"perf-skill-{i:03d}"
        skill_dir = os.path.join(skill_root, name)
        os.makedirs(skill_dir, exist_ok=True)
        with open(os.path.join(skill_dir, "SKILL.md"), "w", encoding="utf-8") as skill:
            skill.write(f"---\nname: {name}\n"
                        f"description: Deterministic perf fixture skill {i:03d} for first-prompt discovery.\n"
                        f"---\n\n# Perf fixture skill {i:03d}\n\n"
                        "Synthetic user skill for the first-prompt performance gate.\n")
    cfg = {"apiKey": "fake", "llmEndpoint": base_url,
           "skillPaths": [".config/kimchi/user-skills"] if skill_count else [], "migrationState": "done",
           "onboarding": {"hideSessionModeDialog": True},
           "telemetry": {"enabled": True, "endpoint": f"{base_url}/telemetry/logs",
                        "metricsEndpoint": f"{base_url}/telemetry/metrics"},
           "telemetry_notice_shown": True,
           "surveys": {INITIAL_SURVEY_ID: {"seenAt": _iso(BASE_MS)}}}
    json.dump(cfg, open(os.path.join(cfg_dir, "config.json"), "w"), indent=1)
    # hideThinkingBlock: false = the expanded thinking view, whose renderer is
    # the expensive path in the streaming-stall class (#1645): it rebuilds the
    # full thinking component per delta. The hidden view renders a cheap tail
    # preview and would never trip the gap detector.
    json.dump({"extensions": ["-builtin:mcp"], "quietStartup": False, "hideThinkingBlock": False},
              open(os.path.join(agent, "settings.json"), "w"), indent=1)
    models = {"providers": {"fake": {
        "baseUrl": f"{base_url}/openai/v1", "apiKey": "fake", "api": "openai-completions", "authHeader": True,
        "models": [{"id": "basic", "name": "Fake Basic", "reasoning": True, "input": ["text"],
                    "contextWindow": 128000, "maxTokens": 4096,
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]}}}
    json.dump(models, open(os.path.join(agent, "models.json"), "w"), indent=1)


# ---------------------------------------------------------------- session
def write_big_session(path, cwd, target_bytes=31 * 1024 * 1024, compact_every=40):
    """A v3 session JSONL: many user/assistant/tool turns and regular compactions.

    Mirrors the recorded shape of real long sessions: session header, one
    model_change, then turn groups of (user, assistant-with-tool-use, tool
    result, assistant text), with a compaction line every `compact_every`
    turns. Pre-compaction history stays in the file, so resume renders it
    all — the exact path that regressed 3-9x once.
    """
    state = {"prev": None, "count": 0}
    written = 0
    session_id = _session_id(0)

    def emit(f, obj):
        obj["id"] = f"{state['count']:08x}"
        state["count"] += 1
        obj["parentId"] = state["prev"]
        obj["timestamp"] = _iso(BASE_MS + state["count"] * 100)
        state["prev"] = obj["id"]
        line = json.dumps(obj) + "\n"
        f.write(line)
        return len(line)

    def words(n, seed):
        return " ".join(f"{seed}{j}" for j in range(n))

    with open(path, "w") as f:
        written += emit(f, {"type": "session", "version": 3, "id": session_id, "cwd": cwd})
        written += emit(f, {"type": "model_change", "provider": "fake", "modelId": "basic"})
        written += emit(f, {"type": "thinking_level_change", "thinkingLevel": "low"})
        turn = 0
        while written < target_bytes:
            tok = f"{turn:06d}"
            written += emit(f, {"type": "message", "message": {
                "role": "user",
                "content": [{"type": "text", "text": f"please do task {turn} TOK{tok} now"}],
                "timestamp": BASE_MS + turn * 1000}})
            written += emit(f, {"type": "message", "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": words(260, f"think{turn}-"),
                     "thinkingSignature": "CAQS" + _sha(f"sig{turn}")[:60]},
                    {"type": "text", "text": words(220, f"answer{turn}-")},
                    {"type": "tool_use", "id": f"toolu_{turn:06d}", "name": "bash",
                     "input": {"command": f"echo task {turn} && ls -la"}},
                ],
                "api": "openai-completions", "provider": "fake", "model": "basic",
                "usage": {"input": 4000, "output": 300, "cacheRead": 1000, "cacheWrite": 2000,
                          "totalTokens": 7300, "cost": {"input": 0, "output": 0, "cacheRead": 0,
                                                        "cacheWrite": 0, "total": 0}},
                "stopReason": "toolUse", "timestamp": BASE_MS + turn * 1000 + 50}})
            written += emit(f, {"type": "message", "message": {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": f"toolu_{turn:06d}",
                             "content": words(180, f"output{turn}-")}],
                "timestamp": BASE_MS + turn * 1000 + 100}})
            written += emit(f, {"type": "message", "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": words(200, f"think2-{turn}-"),
                     "thinkingSignature": "CAQS" + _sha(f"sig2{turn}")[:60]},
                    {"type": "text", "text": words(300, f"final{turn}-") + f"\n\nBENCH_DONE_{tok}"},
                ],
                "api": "openai-completions", "provider": "fake", "model": "basic",
                "usage": {"input": 9000, "output": 400, "cacheRead": 3000, "cacheWrite": 6000,
                          "totalTokens": 18400, "cost": {"input": 0, "output": 0, "cacheRead": 0,
                                                        "cacheWrite": 0, "total": 0}},
                "stopReason": "stop", "timestamp": BASE_MS + turn * 1000 + 150}})
            turn += 1
            if turn % compact_every == 0:
                written += emit(f, {"type": "compaction",
                                    "summary": "## Goal\n" + words(700, f"compact{turn}-"),
                                    "firstKeptEntryId": state["prev"], "tokensBefore": 240000 + turn * 25,
                                    "details": {"readFiles": [f"{cwd}/src/mod{j}.ts" for j in range(12)],
                                                "modifiedFiles": [f"{cwd}/src/mod{j}.ts" for j in range(6)]},
                                    "usage": {"input": 130000, "output": 2000, "cacheRead": 100, "cacheWrite": 0,
                                              "reasoning": 10, "totalTokens": 132000,
                                              "cost": {"input": 0, "output": 0, "cacheRead": 0,
                                                       "cacheWrite": 0, "total": 0}}})
    return turn


# ---------------------------------------------------------------- git repos
def make_repo(path, name, commits=6, git="git"):
    """A real git repository: tracked files, history, reflog. Byte-deterministic."""
    os.makedirs(path, exist_ok=True)
    home = path + "-home"
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
           "GIT_CONFIG_NOSYSTEM": "1", "HOME": home}
    os.makedirs(home, exist_ok=True)
    with open(os.path.join(home, ".gitconfig"), "w") as g:
        g.write("[user]\n\tname = bench\n\temail = bench@example.com\n[init]\n\tdefaultBranch = main\n")
    existing = subprocess.run([git, "rev-parse", "--verify", "HEAD"], cwd=path, env=env, check=False,
                              capture_output=True)
    if existing.returncode == 0:
        return path
    for c in (["init", "-q"], ["add", "."]):
        subprocess.run([git] + c, cwd=path, env=env, check=True, capture_output=True)
    for i in range(commits):
        # Pin author/committer timestamps: otherwise the objects embed wall
        # clock time and the fixture stops being byte-identical across runs.
        stamp = f"@{BASE_MS // 1000 + i} +0000"
        cenv = dict(env, GIT_AUTHOR_DATE=stamp, GIT_COMMITTER_DATE=stamp)
        for j in range(3):
            with open(os.path.join(path, f"mod{j}.ts"), "a") as f:
                f.write(f"export const v{i}_{j} = {i * 10 + j}\n")
        subprocess.run([git, "add", "."], cwd=path, env=env, check=True, capture_output=True)
        subprocess.run([git, "-c", "user.email=b@b", "-c", "user.name=b", "commit", "-qm", f"bench {name} {i}"],
                       cwd=path, env=cenv, check=True, capture_output=True)
    return path


# ---------------------------------------------------------------- aged HOME
def _wire_snapshot(repo_i, producer_id, pulls=40, windowed_ids=800, requests=4000):
    """A WireSnapshot that passes validateSnapshot byte-for-byte.

    Every field follows the product's validators: numeric provider ids,
    isWorkId billing ids, merged/closed time rules, allocation kinds with
    their required pullRequestIds counts, windowed cap 2000, and the 8MB
    overall bound.
    """
    repo = {"provider": "github", "host": "github.com", "id": str(4000 + repo_i), "name": f"repo{repo_i}"}
    prs = []
    for n in range(pulls):
        merged = n % 2 == 0
        pr = {"id": str(50000 + repo_i * 100 + n), "number": 100 + n,
              "url": f"https://github.com/bench/repo{repo_i}/pull/{100 + n}",
              "state": "merged" if merged else "closed"}
        # No title/author: releases before v1.13.0 reject snapshot PRs that
        # carry them, newer releases accept both as optional — omitting keeps
        # one fixture valid across the whole release history.
        # Optional keys must be absent (not null): the validators check !== undefined.
        if merged:
            pr["mergedAt"] = _iso(BASE_MS + n * 60000)
        else:
            pr["closedAt"] = _iso(BASE_MS + n * 60000)
        prs.append(pr)
    pull_ids = [pr["id"] for pr in prs]
    reqs = []
    for n in range(requests):
        kind, ids = (("pull-request", [pull_ids[n % pulls]]) if n % 3 == 0 else
                     ("shared", [pull_ids[n % pulls], pull_ids[(n + 1) % pulls]]) if n % 3 == 1 else
                     ("unlinked", []))
        reqs.append({"requestId": str(uuid.uuid5(NS, f"req-{repo_i}-{n}")),
                    "billingRecordIds": [str(uuid.uuid5(NS, f"bill-{repo_i}-{n}-{k}")) for k in range(4)],
                    "startedAt": _iso(BASE_MS + n * 30000),
                    "allocation": {"kind": kind, "pullRequestIds": ids,
                                   "method": "native" if n % 2 else "session"}})
    return {"repository": repo,
            "windowedPullRequestIds": [str(60000 + repo_i * 100 + n) for n in range(windowed_ids)],
            "pullRequests": prs, "requests": reqs,
            "coverage": {"observedRequests": requests, "unpricedRequests": requests // 10,
                         "historyComplete": True, "lastCostRefreshAt": _iso(BASE_MS)},
            "schemaVersion": 1, "producerId": producer_id,
            "revision": "17", "generatedAt": _iso(BASE_MS)}


def _transition_body(repo_path, i):
    return {
        "version": 1,
        "type": "file_transition",
        "workId": _work_id(i),
        "sessionId": _session_id(i % 12),
        "transitionId": f"tr-{i}", "toolCallId": f"call_{i}", "requestId": f"req_{i}",
        "cwd": repo_path, "repository": repo_path, "worktree": repo_path,
        "path": f"src/mod{i % 3}.ts",
        "before": {"blob": _sha(f"before{i}"), "mode": "100644"},
        "after": {"blob": _sha(f"after{i}"), "mode": "100644"},
        "baseline": None,
        "baselineFile": {"blob": _sha(f"base{i}"), "mode": "100644"},
        "cursor": {"bytes": 1024 * (i + 1), "digest": _sha(f"digest{i}")},
        "branch": "main", "recordedAt": _iso(BASE_MS + i * 1000),
    }


def _commit_body(repo_path, i):
    return {
        "version": 1,
        "type": "commit",
        "workId": _work_id(i % 40), "sessionId": _session_id(i % 12),
        "sha": _sha(f"commit{i}"), "repository": repo_path, "worktree": repo_path,
        "message": f"bench commit {i} " + " ".join(f"w{j}" for j in range(24)),
        "toolCallId": f"call_{i}", "requestId": f"req_{i}",
        "recordedAt": _iso(BASE_MS + i * 1000),
    }


def _work_receipt_body(repo_path, i, now_ms):
    """A work record with a saved-plan continuation: an unconfirmable receipt.

    acceptedContinuation (links.ts) accepts it as a receipt; the plan it names
    does not exist and no work_link confirmation ever arrives, so the work
    stays pending forever — the reconcile can never settle to its quiet path.
    This is the state that makes every pass re-walk the history: the class the
    ledger scenario gates (pre-incremental reconcile re-reads the whole ledger
    on every such pass).
    """
    return {
        "version": 1,
        "type": "work",
        "workId": _work_id(i % 40),
        "sessionId": _session_id(i % 12),
        "cwd": repo_path, "repository": repo_path, "worktree": repo_path,
        "continuation": {"source": "saved-plan",
                         "evidence": {"path": f"plan-{i}.md", "contentHash": _sha(f"plan{i}")} },
        "recordedAt": _iso(now_ms + i),
    }


def _request_body(repo_path, i):
    return {
        "version": 1,
        "type": "request",
        "workId": _work_id(i % 40), "sessionId": _session_id(i % 12),
        "requestId": str(uuid.uuid5(NS, f"req-{i}")), "repository": repo_path, "worktree": repo_path,
        "startedAt": _iso(BASE_MS + i * 500),
        "summary": " ".join(f"word{j}" for j in range(140)),
    }


def _tool_execution_body(repo_path, i):
    return {
        "version": 1,
        "type": "tool_execution",
        "workId": _work_id(i % 40), "sessionId": _session_id(i % 12),
        "requestId": str(uuid.uuid5(NS, f"req-{i}")), "toolCallId": f"call_{i}",
        "repository": repo_path, "worktree": repo_path,
        "toolName": "bash", "outcome": "succeeded",
        "command": " ".join(f"cmd{j}" for j in range(40)),
        "recordedAt": _iso(BASE_MS + i * 700),
    }


def _mixed_record_body(repo_path, base_url, index):
    """One record from a linked, priced request group.

    Counts approximate the request/billing/tool record mix. Matching identities,
    billing selectors and evidence make discovery and price reconciliation work;
    request-only filler does not exercise those paths at all.
    """
    slot = index % 10
    family = index // 10
    at = BASE_MS + family * 2000
    work_id, session_id = _work_id(family % 1834), _session_id(family % 12)
    request_id = _work_id(5_000_000 + family)
    account = (
        {"apiUrl": base_url, "organizationId": _work_id(2_000_000), "userId": _work_id(2_000_001)}
        if family % 10 == 9
        else {"apiUrl": "https://app.kimchi.dev/api" if family % 10 < 7 else base_url, **HEALTHY_ACCOUNT}
    )
    source = {"apiUrl": account["apiUrl"], "gatewayUrl": f"{base_url}/openai/v1/chat/completions",
              "credentialHash": _sha("perf-only-api-key")}
    selector = {"type": "tag", "tag": f"kimchi-request:{request_id}",
                "startTime": _iso(at - 12 * 60 * 60 * 1000),
                "endTime": _iso(at + 32 * 24 * 60 * 60 * 1000)}
    base = {"version": 1, "workId": work_id, "sessionId": session_id,
            "cwd": repo_path, "repository": repo_path, "worktree": repo_path,
            "requestId": request_id, "recordedAt": _iso(at),
            "scope": {"account": account, "repository": repo_path}}
    if slot == 0:
        return {**base, "type": "request", "startedAt": _iso(at),
                "summary": " ".join(f"word{n}" for n in range(140))}
    if slot == 1:
        return {**base, "type": "request_dispatch", "startedAt": _iso(at), "dispatchedAt": _iso(at),
                "billingSource": source, "billingSelector": selector}
    if slot in (2, 4):
        return {**base, "type": "request_response", "billingSource": source,
                "response": {"status": 200, "sequence": slot, "text": " ".join(f"result {n}" for n in range(120))}}
    if slot == 3:
        priced = family % 5 != 0
        return {**base, "type": "request_cost", "billingSource": source, "billingSelector": selector,
                "billingRows": ([{"id": _work_id(6_000_000 + family), "costUsd": "0.000100000"}] if priced else []),
                "billingLookup": {"status": "priced" if priced else "pending", "checkedAt": _iso(at),
                                    "organizationId": account["organizationId"], "userId": account["userId"]}}
    tool_call_id = f"tool-call-{family}"
    if slot in (5, 8):
        path = f"src/module-{family % 30}.ts"
        return {**base, "type": "tool_execution", "toolCallId": tool_call_id,
                "toolName": "edit" if slot == 5 else "read", "outcome": "completed",
                "durationMs": 12.75, "args": {"path": path}, "result": {"content": "fixture result"}}
    if slot == 6:
        body = _commit_body(repo_path, index)
        return {**body, "workId": work_id, "sessionId": session_id, "requestId": request_id}
    if slot == 7:
        body = _work_receipt_body(repo_path, family, at)
        return {**body, "workId": work_id, "sessionId": session_id, "requestId": request_id}
    return {**base, "type": "file_transition", "transitionId": f"transition-{family}",
            "toolCallId": tool_call_id, "path": f"src/module-{family % 30}.ts",
            "before": {"blob": f"{family:040d}", "mode": "100644"},
            "after": {"blob": f"{family + 1:040d}", "mode": "100644"}}


def _costs_note(repo_i, requests=200):
    """A `costs` bookkeeping note in the recorded real-world shape."""
    body = {"version": 1, "workId": _work_id(repo_i), "pullRequests": [], "requests": []}
    for n in range(requests):
        body["requests"].append({
            "requestId": str(uuid.uuid5(NS, f"creq-{repo_i}-{n}")),
            "account": {"apiUrl": "https://bench.invalid/api", "organizationId": _work_id(repo_i + 100),
                        "userId": _work_id(repo_i + 200)},
            "segment": {"id": str(uuid.uuid5(NS, f"seg-{repo_i}-{n}")), "attribution": "native",
                        "reason": "observed"},
            "workIds": [_work_id(repo_i)], "sessionIds": [_session_id(n % 12)],
            "startedAt": _iso(BASE_MS + n * 1000), "pullRequestIds": [],
            "allocation": "pull-request",
        })
    body["unallocated"] = {
        k: {"requestIds": [str(uuid.uuid5(NS, f"{k}-{repo_i}-{j}")) for j in range(20)],
            "knownCostUsd": "12.345678", "totalCostUsd": "45.678901"}
        for k in ("inferred", "shared", "unlinked", "unmerged")}
    return json.dumps(body)


# ---- aged HOME fixture constants
AGED_TRANSITIONS_PER_REPO = 140
AGED_COMMITS_PER_REPO = 40


def _seed_outbox_history(con, base_url, count):
    """Seed retry notes. The SDK warm-up creates request-linked claim histories.

    A large legacy-console-URL key and the current key have the same identity;
    a genuinely foreign account has only a tiny backlog. All three are backed
    off, so the timed lane measures retained reads rather than synthetic drain work.
    """
    if count < 3:
        raise ValueError("retained-history fixture needs three accounts")
    legacy_key = js(["https://app.kimchi.dev/api", HEALTHY_ACCOUNT["organizationId"], HEALTHY_ACCOUNT["userId"]])
    current_key = js([base_url, HEALTHY_ACCOUNT["organizationId"], HEALTHY_ACCOUNT["userId"]])
    foreign_key = js([base_url, _work_id(2_000_000), _work_id(2_000_001)])
    # deliveryRetry requires batchId to match the first batch; this profile
    # retains unbatched history, hence null. Its future retry keeps every
    # account quiet while the journal appender continues forcing full passes.
    for account_key in (legacy_key, current_key, foreign_key):
        retry = {"batchId": None, "attempts": 3, "retryAt": 4_000_000_000_000,
                 "error": "heavy-install retained delivery history"}
        con.execute("INSERT OR REPLACE INTO bookkeeping VALUES (?,?,?,?)",
                    ("pr-cost-delivery", account_key, js(retry), BASE_MS))


def aged_home(home, base_url, repos, transitions_per_repo=AGED_TRANSITIONS_PER_REPO,
              commits_per_repo=AGED_COMMITS_PER_REPO, filler_per_repo=900, producer_id=None,
              pending_translation=False, journal_count=1, outbox_event_count=0):
    """Seed a kimchi HOME with an aged, reporting-active install.

    Layout under <home>/.config/kimchi: config.json + harness/settings.json +
    models.json (fake provider), pr-cost-reporting/ledger.db with work records
    (mirrored into legacy journals, as real installs keep both), bookkeeping
    costs notes, frozen snapshot queues under the 'legacy-pr-cost-snapshots'
    work id, and pr-cost-reporting/state.json whose queued snapshots keep
    reporting active.

    journal_count=1 preserves the original compact fixture. A larger count
    streams records across journals with 2% in the first one, mirroring a
    heavy install's many small journals plus one large active history without
    materializing all record bodies in Python.
    """
    producer_id = producer_id or str(uuid.uuid5(NS, "producer"))
    seed_clean_home(home, base_url)
    agent = os.path.join(home, ".config", "kimchi", "harness")
    pr_cost = os.path.join(agent, "pr-cost-reporting")
    os.makedirs(pr_cost, exist_ok=True)

    # ---- ledger + legacy journals (real installs keep both; the importer leaves journals behind)
    journals_dir = os.path.join(agent, "work-attribution", "transitions")
    os.makedirs(journals_dir, exist_ok=True)
    db_path = os.path.join(pr_cost, "ledger.db")
    with contextlib.closing(sqlite3.connect(db_path)) as con:
        con.executescript(LEDGER_SCHEMA)
        con.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
        con.execute("INSERT OR REPLACE INTO meta (key, value) VALUES ('projectionVersion', '1')")
        offset = 0
        for ri, repo in enumerate(repos):
            if journal_count > 1:
                # Stream the heavy fixture: one large journal (~2% of records)
                # and many small ones, with a bounded insert batch and no
                # million-element list of record dictionaries retained.
                total = transitions_per_repo + commits_per_repo + 2 * (filler_per_repo // 2)
                def record_bodies():
                    for i in range(total):
                        yield _mixed_record_body(repo, base_url, ri * 1000000 + i)
                bodies = record_bodies()
                if total < journal_count:
                    raise ValueError("heavy fixture needs at least one record per journal")
                largest = min(total - journal_count + 1, max(1, int(total * 0.02)))
                remaining = total - largest
                counts = [largest] + [remaining // (journal_count - 1) + (j < remaining % (journal_count - 1))
                                      for j in range(journal_count - 1)]
                for ji, count in enumerate(counts):
                    path = os.path.join(journals_dir, f"j{ri}-{ji}.jsonl")
                    offset = 0
                    rows = []
                    with open(path, "w") as journal:
                        for _ in range(count):
                            body = next(bodies)
                            text = js(body)
                            journal.write(text + "\n")
                            rows.append((_sha(text), body["type"], body["workId"], body["sessionId"], text,
                                         path, 1, offset, BASE_MS))
                            offset += len(text.encode()) + 1
                            if len(rows) == 5000:
                                con.executemany("INSERT INTO work_records VALUES (?,?,?,?,?,?,?,?,?)", rows)
                                rows = []
                    if rows:
                        con.executemany("INSERT INTO work_records VALUES (?,?,?,?,?,?,?,?,?)", rows)
                continue
            records = ([_transition_body(repo, ri * 100000 + i) for i in range(transitions_per_repo)] +
                       [_commit_body(repo, ri * 100000 + i) for i in range(commits_per_repo)])
            for kind, gen in (("request", _request_body), ("tool_execution", _tool_execution_body)):
                records += [gen(repo, ri * 100000 + i) for i in range(filler_per_repo // 2)]
            with open(os.path.join(journals_dir, f"j{ri}.jsonl"), "w") as j:
                for body in records:
                    j.write(js(body) + "\n")
            for body in records:
                text = js(body)
                con.execute("INSERT INTO work_records VALUES (?,?,?,?,?,?,?,?,?)",
                            (_sha(text), body["type"], body["workId"], body["sessionId"], text,
                             f"{journals_dir}/j{ri}.jsonl", 1, offset, BASE_MS))
                if pending_translation:
                    # A cold process has captured history awaiting first translation,
                    # not just a large set of already-settled ledger rows.
                    con.execute("INSERT INTO pending_translation (record_hash, work_id, type, created_at) "
                                "VALUES (?,?,?,?)",
                                (_sha(text), body["workId"], body["type"], BASE_MS))
                offset += len(text) + 1
        if outbox_event_count:
            _seed_outbox_history(con, base_url, outbox_event_count)
        con.commit()

        # ---- bookkeeping: costs notes + frozen snapshot queues (big bodies, re-read every pass)
        account = {"apiUrl": base_url, "organizationId": _work_id(900), "userId": _work_id(901)}
        account_key = js([base_url, _work_id(900), _work_id(901)])
        for ri, repo in enumerate(repos):
            con.execute("INSERT OR REPLACE INTO bookkeeping VALUES (?,?,?,?)",
                        (_work_id(ri), "costs", _costs_note(ri), BASE_MS))
            repository = {"provider": "github", "host": "github.com", "id": str(4000 + ri)}
            snapshot = _wire_snapshot(ri, producer_id)
            wire_body = js(snapshot)
            frozen_id = _sha(f"{account_key}\0{wire_body}")
            entry = {"account": account, "repository": repository,
                     "revision": "17", "requestHashes": [], "attempts": 3, "retryAt": 0}
            # decodeFrozen runs validateEntry on this key: it is the full state-entry
            # key (accountKey:repositoryKey), matching freezeState in queue.ts.
            frozen_key = f"{account_key}:{js(['github', 'github.com', str(4000 + ri)])}"
            frozen = js({"version": 1, "id": frozen_id, "key": frozen_key,
                         "body": wire_body, "entry": entry})
            # Readers scan bookkeeping by work id 'legacy-pr-cost-snapshots'; the note
            # name is the content-addressed frozen id decodeFrozen verifies.
            con.execute("INSERT OR REPLACE INTO bookkeeping VALUES (?,?,?,?)",
                        ("legacy-pr-cost-snapshots", frozen_id, frozen, BASE_MS))
        con.commit()

    # ---- reporting state: pending queue entries that never drain (endpoint 413s)
    entries = {}
    for ri, repo in enumerate(repos):
        account = {"apiUrl": base_url, "organizationId": _work_id(900), "userId": _work_id(901)}
        repository = {"provider": "github", "host": "github.com", "id": str(4000 + ri)}
        # validateEntry: key === accountKey + ":" + repositoryKey, both JSON.stringify-minified
        key = js([base_url, _work_id(900), _work_id(901)]) + ":" + js(["github", "github.com", str(4000 + ri)])
        snap = _wire_snapshot(ri, producer_id, pulls=40, windowed_ids=800, requests=600)
        entries[key] = {"account": account, "repository": repository,
                        "revision": "17", "requestHashes": [], "attempts": 2, "retryAt": 0,
                        "pending": snap, "uploadedAt": BASE_MS - 400000}
    state = {"version": 1, "enabled": True, "followsTelemetry": True, "defaultNoticeShown": True,
             "producerId": producer_id, "entries": entries}
    json.dump(state, open(os.path.join(pr_cost, "state.json"), "w"))
    return db_path


def ledger_projection_health(home):
    """Whether warm-up produced the state a real, current install keeps.

    Heads must cover every authority work, no work may remain dirty, and every
    on-disk journal must have a cursor. A busy writer is still warm-up progress;
    malformed state and missing files are never silently accepted.
    """
    agent = os.path.join(home, ".config", "kimchi", "harness")
    db_path = os.path.join(agent, "pr-cost-reporting", "ledger.db")
    if not os.path.exists(db_path):
        return {"ready": False, "reason": "ledger not opened"}
    try:
        with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as con:
            works, heads, dirty, cursors = con.execute(
                "SELECT (SELECT COUNT(DISTINCT work_id) FROM work_records), "
                "(SELECT COUNT(*) FROM work_projection_head), (SELECT COUNT(*) FROM work_dirty), "
                "(SELECT COUNT(*) FROM journal_cursor)"
            ).fetchone()
    except sqlite3.OperationalError as error:
        if "locked" not in str(error).lower():
            raise
        return {"ready": False, "reason": "ledger writer busy"}
    journals = []
    for base, _, names in os.walk(os.path.join(agent, "work-attribution")):
        journals.extend(os.path.join(base, name) for name in names if name.endswith(".jsonl"))
    return {"ready": works > 0 and works == heads and dirty == 0 and cursors == len(journals),
            "works": works, "projection_heads": heads, "dirty_works": dirty,
            "journal_cursors": cursors, "journals": len(journals)}


def ledger_pricing_health(home):
    """A small fail-closed check that warm-up produced priced billing evidence."""
    db_path = os.path.join(home, ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")
    if not os.path.exists(db_path):
        return {"ready": False, "reason": "ledger not opened"}
    with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as con:
        notes = con.execute("SELECT COUNT(*) FROM bookkeeping WHERE name = 'costs'").fetchone()[0]
        rows = con.execute("SELECT body FROM bookkeeping WHERE name = 'costs'").fetchall()
    priced = 0
    for (body,) in rows:
        for request in json.loads(body).get("requests", []):
            if request.get("priceStatus") == "priced":
                priced += 1
                break
        if priced:
            break
    return {"ready": priced > 0, "cost_notes": notes, "priced_requests": priced}


def require_bun():
    path = shutil.which("bun")
    if path is None:
        raise RuntimeError("bun is required for warm-up, snapshot validation and claim verification")
    return path


def validate_warm_home(home):
    """Fail closed if copied hot state is incomplete or still points at its source."""
    health = ledger_projection_health(home)
    if not health["ready"]:
        raise ValueError(f"incomplete warmed ledger: {health}")
    pricing = ledger_pricing_health(home)
    if not pricing["ready"]:
        raise ValueError(f"warmed ledger lacks priced billing evidence: {pricing}")
    agent = os.path.join(home, ".config", "kimchi", "harness")
    db_path = os.path.join(agent, "pr-cost-reporting", "ledger.db")
    try:
        with open(os.path.join(agent, "warm-summary.json")) as handle:
            summary = json.load(handle)
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError(f"missing or invalid warm summary: {error}") from error
    if not isinstance(summary, dict) or not isinstance(summary.get("expected_requests"), int) or summary["expected_requests"] < 3:
        raise ValueError("warm summary lacks a valid expected request count")
    if type(summary.get("works")) is not int or summary["works"] < 1:
        raise ValueError("warm summary lacks the actual number of repaired works")
    expected_works = summary["works"]
    for key in ("works", "projection_heads"):
        if health.get(key) != expected_works:
            raise ValueError(f"warmed work granularity: expected {expected_works} {key}, found {health.get(key)}")
    with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as con:
        cursors = con.execute("SELECT path, offset FROM journal_cursor").fetchall()
        for key, sql in (("expected_requests", "SELECT COUNT(*) FROM work_records WHERE type = 'request'"),
                         ("outbox_events", "SELECT COUNT(*) FROM outbox_events"),
                         ("outbox_pending", "SELECT COUNT(*) FROM outbox_events WHERE acked_at IS NULL"),
                         ("outbox_accounts", "SELECT COUNT(DISTINCT account_key) FROM outbox_events")):
            actual = con.execute(sql).fetchone()[0]
            if not isinstance(summary.get(key), int) or summary[key] != actual:
                raise ValueError(f"warmed {key}: summary={summary.get(key)!r}, database={actual}")
        expected = summary.get("expected_by_account")
        if not isinstance(expected, dict):
            raise ValueError("warm summary lacks per-account expectations")
        actual = {row[0]: {"pending": row[1], "acknowledged": row[2], "events": row[3]}
                  for row in con.execute("SELECT account_key, SUM(acked_at IS NULL), "
                                         "SUM(acked_at IS NOT NULL), COUNT(*) FROM outbox_events GROUP BY account_key")}
        if set(actual) != set(expected):
            raise ValueError("warm-cache account set does not match the expected history")
        for key, expected_shape in expected.items():
            if not isinstance(expected_shape, dict): raise ValueError("invalid per-account expectation")
            for metric in ("events", "pending", "acknowledged"):
                if type(expected_shape.get(metric)) is not int or expected_shape[metric] != actual[key][metric]:
                    raise ValueError(f"warmed account shape: expected {metric}={expected_shape.get(metric)!r}, "
                                     f"actual={actual[key][metric]}")
    from sampler import reap_process_tree
    verification_env = {"HOME": home, "KIMCHI_CODING_AGENT_DIR": agent, "PATH": os.environ.get("PATH", "")}
    if os.environ.get("PI_PACKAGE_DIR"):
        verification_env["PI_PACKAGE_DIR"] = os.environ["PI_PACKAGE_DIR"]
    driver = subprocess.Popen([require_bun(), os.path.join(os.path.dirname(__file__), "warm-billing.ts"),
                               agent, "--verify-claims"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              stdin=subprocess.DEVNULL, text=True, start_new_session=True, env=verification_env)
    try:
        code = reap_process_tree(driver, 90)
        if code:
            raise ValueError(f"cached claim verification failed ({code}): {driver.stderr.read()[-600:]}")
        claims = json.loads(driver.stdout.read())
        if not claims.get("ok") or claims.get("claims_verified") != 3:
            raise ValueError(f"cached linked-claim verification failed: {claims}")
    finally:
        if driver.poll() is None:
            reap_process_tree(driver, 0)
        driver.stdout.close()
        driver.stderr.close()
    for path, offset in cursors:
        if not os.path.isfile(path):
            raise ValueError("warmed ledger has a cursor for a missing journal")
        if os.path.getsize(path) < offset:
            raise ValueError("warmed ledger cursor exceeds its journal size")
    return health


def _reject_linked_warm_home(home):
    agent = os.path.join(home, ".config", "kimchi", "harness")
    ledger = os.path.join(agent, "pr-cost-reporting", "ledger.db")
    candidates = (home, os.path.join(home, ".config"), os.path.join(home, ".config", "kimchi"), agent,
                  os.path.dirname(ledger), ledger)
    for candidate in candidates:
        if os.path.lexists(candidate) and os.path.islink(candidate):
            raise ValueError(f"warm-cache copy refuses a symlinked ledger location: {candidate}")


def remap_warm_home(source_home, destination_home):
    """Copy a warm HOME, preserving ledger and journal identities at its new path.

    Both rows and cursors reference ledger-owned files by absolute path. Update
    them together with the copied journal dev/ino values; copied ctimes are
    newer than source cursors, so advance the fast-cache timestamps as well.
    Callers separately ensure the real binary has completed warm-up.
    """
    # The ledger pins real paths in journal cursors. Normalize before path prefix checks (/var vs /private/var on macOS).
    source = os.path.realpath(os.path.join(source_home, ".config", "kimchi", "harness"))
    destination = os.path.realpath(os.path.join(destination_home, ".config", "kimchi", "harness"))
    if source == destination:
        validate_warm_home(destination_home)
        return
    validate_warm_home(source_home)
    for home in (source_home, destination_home):
        _reject_linked_warm_home(home)
    shutil.copytree(source, destination,
                    dirs_exist_ok=True,
                    copy_function=shutil.copy2,
                    ignore=shutil.ignore_patterns("ledger.db", "ledger.db-wal", "ledger.db-shm"))
    source_db = os.path.join(source, "pr-cost-reporting", "ledger.db")
    destination_db = os.path.join(destination, "pr-cost-reporting", "ledger.db")
    with contextlib.closing(sqlite3.connect(f"file:{source_db}?mode=ro", uri=True)) as source_con, \
            contextlib.closing(sqlite3.connect(destination_db)) as destination_con:
        source_con.backup(destination_con)
    os.chmod(destination_db, os.stat(source_db).st_mode & 0o777)
    lexical_source = os.path.join(source_home, ".config", "kimchi", "harness")
    sources = tuple(dict.fromkeys((lexical_source, source)))
    prefixes = tuple(path + "/" for path in sources)
    with sqlite3.connect(os.path.join(destination, "pr-cost-reporting", "ledger.db")) as con:
        with con:
            for prefix in prefixes:
                for table, column in (("work_records", "source_path"), ("bookkeeping", "work_id"),
                                      ("bookkeeping", "name")):
                    con.execute(
                        f"UPDATE {table} SET {column} = ? || substr({column}, ?) WHERE substr({column}, 1, ?) = ?",
                        (destination, len(prefix), len(prefix), prefix),
                    )
                    if con.execute(f"SELECT COUNT(*) FROM {table} WHERE substr({column}, 1, ?) = ?",
                                   (len(prefix), prefix)).fetchone()[0]:
                        raise ValueError(f"warmed ledger still contains source paths in {table}.{column}")
            cursor_time = int(time.time() * 1000) + 120_000
            cursors = con.execute("SELECT path, offset FROM journal_cursor").fetchall()
            for path, _ in cursors:
                journal_source = os.path.realpath(path)
                for prefix in prefixes:
                    if path.startswith(prefix) and os.path.commonpath((source, journal_source)) == source:
                        replacement = destination + journal_source[len(source):]
                        info = os.stat(replacement)
                        con.execute("UPDATE journal_cursor SET path=?, dev=?, ino=?, updated_at=? WHERE path=?",
                                    (replacement, info.st_dev, info.st_ino, cursor_time, path))
                        break
                else:
                    raise ValueError(f"journal cursor path outside synthetic home: source={source!r}, cursor={path!r}")
    validate_warm_home(destination_home)


def ledger_shape(home):
    """Record the heavy fixture actually measured, without reading event bodies."""
    db_path = os.path.join(home, ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")
    if not os.path.exists(db_path):
        return None
    with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as con:
        records, outbox, pending, accounts = con.execute(
            "SELECT (SELECT COUNT(*) FROM work_records), (SELECT COUNT(*) FROM outbox_events), "
            "(SELECT COUNT(*) FROM outbox_events WHERE acked_at IS NULL), "
            "(SELECT COUNT(DISTINCT account_key) FROM outbox_events)"
        ).fetchone()
    journal_bytes = []
    journal_root = os.path.join(home, ".config", "kimchi", "harness", "work-attribution")
    for base, _, names in os.walk(journal_root):
        for name in names:
            if name.endswith(".jsonl"):
                path = os.path.join(base, name)
                if os.path.isfile(path):
                    journal_bytes.append(os.path.getsize(path))
    return {"work_records": records, "outbox_events": outbox, "outbox_pending": pending,
            "outbox_accounts": accounts, "journals": len(journal_bytes),
            "journal_bytes": sum(journal_bytes), "largest_journal_bytes": max(journal_bytes, default=0)}


def ledger_index_census(home):
    """Which indexes exist on work_records/outbox_events after a run.

    Advisory census for the ledger scenario: the additive indexes
    (work_records_imported, outbox_pending_cover, outbox_batches_by_account)
    are applied on open by the fixed binary and by nothing else, so their
    presence after a scenario is proof the binary's ledger path ran against
    the scaled fixture. Returns a sorted list, or None when no ledger exists
    (very old releases created none — a sweep finding, not an error)."""
    db_path = os.path.join(home, ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")
    if not os.path.exists(db_path):
        return None
    with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)) as con:
        rows = con.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name IN ('work_records','outbox_events','outbox_batches')"
        ).fetchall()
    return sorted(r[0] for r in rows)


def retire_queue_retries(home, horizon_ms=3_600_000):
    """Move every pending retry deadline past the measurement window: the
    queue stays full and the endpoint keeps refusing, but nothing is due.

    This is the stuck-but-quiet contrast for the idle lane: a gate that
    honours retry deadlines shows background work collapse to ~zero after
    the one change-absorbing pass, while any code that re-runs the cycle on
    its own timer keeps paying full passes forever — regardless of when the
    queue's own bookkeeping last changed.

    The edit is deliberately a FOREIGN write (plain file + sqlite writes,
    and the version sidecar is bumped like any third-party writer would):
    the running binary must notice it exactly once, re-freeze the new
    deadlines, and then sleep — which is precisely the behaviour that
    distinguishes the fixed reconcile from the pre-fix one.
    """
    agent = os.path.join(home, ".config", "kimchi", "harness")
    pr_cost = os.path.join(agent, "pr-cost-reporting")
    retry_at = int(time.time() * 1000) + horizon_ms

    sp = os.path.join(pr_cost, "state.json")
    state = json.load(open(sp))
    for entry in state["entries"].values():
        entry["retryAt"] = retry_at
    json.dump(state, open(sp, "w"))
    # The sidecar reads before state.json in the product's own write path; a
    # foreign writer bumps it after, which can only over-open, never close.
    vp = os.path.join(pr_cost, "state.version")
    cur = 0
    try:
        cur = int(open(vp).read().strip())
    except (OSError, ValueError):
        pass
    open(vp, "w").write(str(cur + 1) + "\n")

    db_path = os.path.join(pr_cost, "ledger.db")
    with contextlib.closing(sqlite3.connect(db_path)) as con:
        rows = con.execute("SELECT work_id, name, body FROM bookkeeping").fetchall()
        for work_id, name, body in rows:
            try:
                obj = json.loads(body)
            except (ValueError, TypeError):
                continue
            entry = obj.get("entry") if isinstance(obj, dict) else None
            if not isinstance(entry, dict) or "retryAt" not in entry:
                continue
            entry["retryAt"] = retry_at
            con.execute("UPDATE bookkeeping SET body = ? WHERE work_id = ? AND name = ?",
                        (json.dumps(obj, separators=(",", ":")), work_id, name))
        con.commit()
