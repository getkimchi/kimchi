#!/usr/bin/env python3
"""Scenario runner for the kimchi perf gate.

Ordinary scenarios, one per shipped regression class:
  - session:  clean HOME, a short TUI session with tool turns.
             Gates disk bytes written + instructions (v1.22 wrote 3-4x more).
  - skills:  clean HOME with 160 user skills, one fake-LLM prompt, then quit.
             Gates whole-session work; submit echo is advisory.
  - resume:  a large multi-compaction session, resumed with --continue.
             Gates load/turn instructions + peak footprint (v1.11 was 3-9x).
  - idle:    an aged HOME (synthetic ledger/queue); pure idle timeline.
             Gates per-pass instructions, reads and child spawns (v1.10 class).

All timings beyond scenario orchestration (marker waits) are advisory only;
gated metrics are instructions, bytes, footprint and child counts from
tools/perf/sampler.py.

Usage:
  python3 tools/perf/scenarios.py --binary dist/kimchi --scenario session \
      --out runs.jsonl [--workroot DIR] [--reps 2]
"""
import argparse
import contextlib
import errno
import hashlib
import json
import os
import random
import re
import shutil
import signal
import sqlite3
import threading
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fakellm  # noqa: E402
import fixtures  # noqa: E402
from sampler import GateCgroup, Pty, TreeSampler, delta, descendant_process_groups, enable_child_subreaper, reap_process_tree, wait_zombie  # noqa: E402


def launch(env, cwd, argv, scenario, rep_tag="r", sampler_interval=0.2):
    """Spawn the binary in a PTY, inside a fresh accounting cgroup when the
    kernel permits (Linux CI runner); otherwise legacy per-pid sampling.
    Returns (tp, sampler, cleanup_callable's cgroup-or-None)."""
    # The monotonic timestamp makes every launch's cgroup name unique: a
    # leftover cgroup from a previous rep (rmdir races zombie reparenting)
    # can then never silently be re-measured into this run.
    cg = GateCgroup.create(f"perf-gate-{scenario}-{rep_tag}-{os.getpid()}-{time.monotonic_ns()}")
    tp = Pty(cg.wrap(argv) if cg else argv, env, cwd)
    sampler = TreeSampler(tp.proc.pid, interval=sampler_interval, cgroup=cg)
    return tp, sampler, cg


_ORIGINAL_LAUNCH = launch

READY_MARKERS = ["ask anything or type / for commands", "ask anything", "type / for commands"]


def wait_fixture_ready(tp, timeout_s):
    """Trust only this disposable checkout, if asked, then wait for its editor."""
    deadline = time.time() + timeout_s
    trusted_session = False
    while time.time() < deadline:
        text = tp.plain()
        marker = next((needle for needle in READY_MARKERS if needle in text), None)
        if marker is not None:
            return marker
        if not trusted_session and all(needle in text for needle in ("Trust parent folder", "Trust (this session only)", "Do not trust")):
            trusted_session = True
            tp.send("\x1b[B")
            tp.send("\r")
            # Choosing this session's trust does not mean the editor is ready.
            # Continue until its real marker, exit, or the bounded deadline.
            continue
        if tp.proc.poll() is not None and not tp.t.is_alive():
            return None
        time.sleep(0.05)
    return None


REPOS = 8
KEYLAT_SLOW_MS = 100  # probes slower than this are recorded with their time and phase
COLD_FILLER_PER_REPO = 4200
COLD_EXPECTED_RECORDS = REPOS * (fixtures.AGED_TRANSITIONS_PER_REPO + fixtures.AGED_COMMITS_PER_REPO + COLD_FILLER_PER_REPO)
COLD_WINDOW_S = 20.0
COLD_ECHO_TIMEOUT_MS = 5000.0
SKILL_COUNT = 160


def host_info():
    """Which machine measured this record. Instruction counts differ across CPU
    types behind the same runner label, so every record carries the CPU model,
    core count, kernel and (in CI) the runner image."""
    import platform
    info = {"arch": platform.machine(), "ncpu": os.cpu_count(), "kernel": platform.release()}
    model = None
    if sys.platform.startswith("linux"):
        try:
            out = subprocess.run(["lscpu"], capture_output=True, text=True, timeout=10).stdout
            fields = dict(line.split(":", 1) for line in out.splitlines() if ":" in line)
            fields = {k.strip(): v.strip() for k, v in fields.items()}
            model = fields.get("Model name")
            info["cpu_vendor"] = fields.get("Vendor ID")
        except (OSError, subprocess.SubprocessError, ValueError):
            pass
        if not model:
            try:
                for line in open("/proc/cpuinfo"):
                    k, _, v = line.partition(":")
                    if k.strip() in ("model name", "CPU part"):
                        model = v.strip()
                        break
            except OSError:
                pass
    elif sys.platform == "darwin":
        try:
            model = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True,
                                   text=True, timeout=10).stdout.strip() or None
        except (OSError, subprocess.SubprocessError):
            pass
    info["cpu_model"] = model
    for env in ("ImageOS", "ImageVersion", "RUNNER_NAME"):
        if os.environ.get(env):
            info[env.lower()] = os.environ[env]
    return info


def child_env(home, base_url, tmpdir, binary=None):
    env = {
        "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": home, "USER": os.environ.get("USER", "bench"), "SHELL": "/bin/zsh",
        "LANG": "en_US.UTF-8",
        "TERM": "xterm-256color", "COLORTERM": "truecolor", "TMPDIR": tmpdir,
        "KIMCHI_PERMISSIONS": "yolo", "KIMCHI_NO_UPDATE_CHECK": "1", "KIMCHI_REMOTE_RUN": "0",
        "KIMCHI_REMOTE_ENDPOINT": base_url, "KIMCHI_PARENT_SESSION_ID": "", "KIMCHI_PERF_TELEMETRY": "0",
        "KIMCHI_XMAS": "off",  # seasonal decoration must not change gate measurements
    }
    for key in ("KIMCHI_PERF_SOURCE_SHA", "KIMCHI_PERF_HARNESS_SHA", "KIMCHI_PERF_RECONCILE_MODE",
                "KIMCHI_TEST_HARNESS", "KIMCHI_E2E_RECONCILE_INLINE"):
        if os.environ.get(key):
            env[key] = os.environ[key]
    if binary:
        # release trees carry share/kimchi next to bin/; older builds need it via PI_PACKAGE_DIR
        pkg = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(binary))), "share", "kimchi")
        if os.path.isdir(pkg):
            env["PI_PACKAGE_DIR"] = pkg
    return env


def make_workdir(root):
    """A working repo: files + one commit, like a fresh clone."""
    wd = os.path.join(root, "work")
    os.makedirs(wd, exist_ok=True)
    env = {"PATH": "/usr/bin:/bin", "HOME": root, "GIT_CONFIG_NOSYSTEM": "1"}
    if subprocess.run(["git", "rev-parse", "--verify", "HEAD"], cwd=wd, env=env, check=False,
                      capture_output=True).returncode == 0:
        return wd
    with open(os.path.join(wd, "big.txt"), "w") as f:
        for i in range(1500):
            f.write(f"line {i}: lorem ipsum dolor sit amet consectetur adipiscing elit\n")
    for i in range(30):
        with open(os.path.join(wd, f"mod{i}.ts"), "w") as f:
            f.write(f"export const v{i} = {i}\n")
    os.makedirs(root, exist_ok=True)
    with open(os.path.join(root, ".gitconfig"), "w") as g:
        g.write("[user]\n\tname = bench\n\temail = bench@example.com\n[init]\n\tdefaultBranch = main\n")
    for c in (["git", "init", "-q"], ["git", "add", "."],
              ["git", "-c", "user.email=b@b", "-c", "user.name=b", "commit", "-qm", "init"]):
        subprocess.run(c, cwd=wd, env=env, check=True, capture_output=True)
    return wd


def session_dir(home, wd):
    """The encoded sessions directory kimchi looks in for `--continue` in wd."""
    cwd = os.path.realpath(wd)
    enc = "--" + re.sub(r"[/\\:]", "-", cwd.lstrip("/")) + "--"
    return os.path.join(home, ".config", "kimchi", "harness", "sessions", enc)


def check_version(binary, env, cwd):
    """The binary's self-reported version, sanitized for logs and summaries.

    Empty output means a stale re-exec (an old build re-executing an updated
    one); the gate also cross-checks that every rep reports the same string.
    Control characters and backticks are stripped so the value is safe to
    interpolate into CI markdown.
    """
    try:
        p = subprocess.run([binary, "--version"], env=env, cwd=cwd, capture_output=True,
                           text=True, stdin=subprocess.DEVNULL, timeout=60)
    except subprocess.TimeoutExpired:
        return ""
    reported = p.stdout.strip().splitlines()
    if not reported:
        return ""
    return re.sub(r"[\x00-\x1f\x7f`]", "", reported[0])[:120]


# ---------------------------------------------------------------- scenarios
def run_thinking_turn(tp, sampler, res):
    """Run session's streaming-thinking detector and record its measurements."""
    # Thinking-stall turn (the #1645 class): while a ~360KB thinking block
    # streams at a realistic cadence, the TUI must keep repainting between
    # chunks. A renderer that re-derives the full accumulated thinking text
    # per delta blocks the event loop for seconds; with output flowing at
    # 25msgaps max ~40ms when healthy, the stall shows up directly as an
    # inter-output gap. Keystroke-echo probes are NOT usable here: during
    # continuous output they time background chunks, not the echo.
    think_tok = f"{random.randrange(10**8):08d}"
    start = len(tp.plain())
    think_t0 = time.time()
    sampler.sample()
    think_instr0 = flatten_total(sampler.totals())["instr"] or 0
    tp.send(f"THINK hard TOK{think_tok}")
    time.sleep(0.3)
    tp.send("\r")
    gaps = []
    last_n = tp.bytes_out()
    last_t = time.perf_counter()
    deadline = time.time() + 120
    while True:
        if f"BENCH_DONE_{think_tok}" in tp.plain()[start:]:
            break
        if time.time() > deadline:
            res["error"] = "thinking turn marker not seen"
            res["screen_tail"] = tp.plain()[-1200:]
            return False
        n = tp.bytes_out()
        now = time.perf_counter()
        if n != last_n:
            gaps.append((now - last_t) * 1000)
            last_n, last_t = n, now
        time.sleep(0.008)  # ~2x finer than the healthiest chunk cadence
    res["thinking_turn_s"] = time.time() - think_t0
    # Work units spent only on the thinking turn: kernel counter delta
    # sampled around the turn (same flatten_total shape as the session
    # total, so cgroup tiers stay exact). The #1645 class costs ~11x a
    # healthy turn on the same fixture (measured 183G vs 16G sampling
    # tier, 386ms vs 68ms max inter-output gap).
    sampler.sample()
    res["think_instr"] = (flatten_total(sampler.totals())["instr"] or 0) - think_instr0
    res["thinking_gaps"] = len(gaps)
    if gaps:
        lat = sorted(gaps)
        res["thinking_gap_p95_ms"] = lat[max(0, int(len(lat) * 0.95) - 1)]
        res["thinking_gap_max_ms"] = lat[-1]
        print(f"session thinking output-gaps n={len(lat)} turn={res['thinking_turn_s']:.1f}s "
              f"instr={res['think_instr']/1e9:.2f}G "
              f"p95={res['thinking_gap_p95_ms']:.1f}ms max={lat[-1]:.1f}ms "
              # engagement evidence: if derivation runs per update, cost grows with
              # accumulated text — the last-decile window must beat the first one.
              f"first={sum(gaps[:50])/max(1,min(50,len(gaps))):.1f}ms "
              f"last={sum(gaps[-50:])/max(1,min(50,len(gaps))):.1f}ms", flush=True)
    else:
        res["thinking_gap_p95_ms"] = None
        res["thinking_gap_max_ms"] = None
        print("session thinking output-gaps n=0 (turn produced no output)", flush=True)
    return True


def run_session(binary, env, cwd, srv_state, idle_s=10, scenario="session"):
    """Run the two-turn session (gate: disk_w, instr) or the one-prompt skills session (gate: instr)."""
    # Enter-to-message-entry timing. Older binaries without the instrument do
    # not write this file and the classifier deliberately skips that lane.
    # Only session gates it; skills reports it as advisory.
    marks_path = os.path.join(env["HOME"], "submit-timing.jsonl")
    env["KIMCHI_SUBMIT_TIMING"] = marks_path
    argv = [binary, "--provider", "fake", "--model", "basic"]
    tp, sampler, cg = launch(env, cwd, argv, scenario)
    pid = tp.proc.pid
    res = {"ok": False}
    try:
        t_spawn = time.time()
        if not tp.wait_for(READY_MARKERS, 90):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()  # 87: cgroup join failed (wrap())
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t_spawn
        # Startup work and memory at the moment the prompt appears: catches
        # bundled-skill/extension loading growth that ready_s (wall-clock)
        # only shows as noise. Cumulative snapshot, recorded before any
        # counted window — shifts nothing measured later.
        sampler.sample()
        su = sampler.totals()
        su_c = pick_counters(su)
        res["startup"] = {"instr": su_c["instr"], "cycles": su_c["cycles"], "cpu_ms": su_c["cpu_ms"],
                          "rss": rss_now(su), "mem_current": (su.get("cg") or {}).get("mem_current")}
        time.sleep(3)
        prompts = (("text", "hello there TOK{tok}"),) if scenario == "skills" else (
            ("text", "hello there TOK{tok}"), ("tools", "TOOLS run them TOK{tok}"))
        for kind, prompt in prompts:
            tok = f"{random.randrange(10**8):08d}"
            start = len(tp.plain())
            sampler.sample()
            before_prompt = sampler.totals()
            tp.send(prompt.format(tok=tok))
            time.sleep(0.3)
            tp.send("\r")
            if not tp.wait_for([f"BENCH_DONE_{tok}"], 120, start):
                res["error"] = f"{kind} turn marker not seen"
                res["screen_tail"] = tp.plain()[-1200:]
                return res
            time.sleep(1)
            if scenario == "skills":
                # Startup dominates the session total, so the first prompt is
                # also measured alone: that is where the registry is built.
                sampler.sample()
                res["prompt"] = delta(before_prompt, sampler.totals())
        if scenario == "skills" and not check_skill_engagement(res, srv_state, tok):
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        if scenario == "session" and not run_thinking_turn(tp, sampler, res):
            return res
        time.sleep(idle_s)
        sampler.sample()  # last live sample: io bytes and counters, pre-quit
        # sampling stops here — a sample landing while kimchi is dying would
        # read zero io and overwrite the final numbers
        sampler.stop()
        final = wait_zombie_after_quit(tp, pid, sampler)
        if final is False:
            res["error"] = "process did not exit on /quit (or was reaped early)"
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ok"] = True
        tot = sampler.totals()
        if cg is not None:
            # The /quit flush (session writes, reporting archive) happens after
            # the last live sample; the cgroup counters are still readable, so
            # refresh them post-exit to account the quit phase exactly.
            sampler.cg_snap = cg.snap()
        if isinstance(final, dict):
            # Merge, never replace: a Linux zombie's /proc has the final CPU
            # times but not io bytes or perf counters (those live in the last
            # live sample); a macOS zombie rusage is complete either way. The
            # "zombie" sentinel means /proc was unreadable — the pre-quit
            # sample stands (fail visible: stats unavailable), never crash.
            for k in ("cpu_ms", "user_ms", "sys_ms", "child_cpu_ms",
                      "instr", "cycles", "disk_r", "disk_w", "logical_w", "max_footprint"):
                if final.get(k):
                    tot["main"][k] = final[k]
        res["total"] = flatten_total(tot)
        res["counter"] = counter_tier(tot)
        res["submit_timing"] = False
        try:
            with open(marks_path, encoding="utf-8") as fh:
                marks = [json.loads(line) for line in fh if line.strip()]
        except OSError:
            marks = []
        if marks:
            res["submit_timing"] = True
            lat, pending = [], None
            for mark in marks:
                if mark.get("event") == "submit.input":
                    pending = mark["t"]
                elif mark.get("event") == "message.entryStart" and mark.get("role") == "user" and pending is not None:
                    lat.append(mark["t"] - pending)
                    pending = None
            if lat:
                res["submit_echo_ms"] = lat
                res["submit_echo_max_ms"] = max(lat)
            else:
                res["ok"] = False
                res["error"] = "submit-timing marks present but no user-entry samples"
    finally:
        cleanup(tp, pid, sampler, cg)
    res["home_bytes"] = home_footprint(env["HOME"])
    return res


def wait_zombie_after_quit(tp, pid, sampler):
    tp.send("/quit")
    time.sleep(0.3)
    tp.send("\r")
    final = wait_zombie(pid, 30)
    if final is False:
        tp.send("\x03")
        time.sleep(0.2)
        tp.send("\x03")
        final = wait_zombie(pid, 10)
    return final


def run_resume(binary, env, cwd, srv_state, settle_s=5):
    """Resume the big session; gate: load (spawn to READY) and turn (all work
    after READY, through the first turn) instr, peak footprint."""
    argv = [binary, "--provider", "fake", "--model", "basic", "--continue"]
    t_spawn = time.time()
    tp, sampler, cg = launch(env, cwd, argv, "resume", sampler_interval=0.1)
    pid = tp.proc.pid
    res = {"ok": False}
    try:
        if not tp.wait_for(READY_MARKERS, 180):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()  # 87: cgroup join failed (wrap())
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t_spawn
        # Load ends at READY, not at the end of a wall-clock settle window: a
        # fixed duration captures a different amount of work on a faster core
        # (the same binary reported 30% more work per five seconds on
        # Neoverse-V3 than on Neoverse-N2), while the work a resume does before
        # its prompt appears is the same on either. Everything after READY is
        # turn work.
        sampler.sample()
        a = sampler.totals()
        res["load"] = pick_counters(a)
        # The settle window stays: post-READY background passes get time to run
        # before the turn, and the last screen change stays advisory. Its work
        # is charged to turn, not to load.
        settle_end = time.time() + settle_s
        last_n, last_change = tp.bytes_out(), time.time()
        while time.time() < settle_end:
            time.sleep(0.02)
            n = tp.bytes_out()
            if n != last_n:
                last_n, last_change = n, time.time()
        res["settled_s"] = last_change - t_spawn
        res["settled_in_window"] = last_change < settle_end - 0.5
        tok = f"{random.randrange(10**8):08d}"
        start = len(tp.plain())
        tp.send(f"hello there TOK{tok}")
        time.sleep(0.2)
        tp.send("\r")
        t = time.time()
        got = tp.wait_for([f"BENCH_DONE_{tok}"], 180, start)
        res["turn_s"] = time.time() - t if got else None
        time.sleep(1)
        sampler.sample()
        c = sampler.totals()
        res["turn"] = delta(a, c)
        res["peak_mem"] = peak_mem(c)
        res["counter"] = counter_tier(c)
        res["ok"] = bool(got)
        if not got:
            res["error"] = "turn marker not seen"
            res["screen_tail"] = tp.plain()[-1200:]
        # Engagement assertion: a 31 MB session resume cannot cost under a
        # billion instructions; a green-but-tiny load means the fixture no
        # longer exercises the product (e.g. session-file drift) and the
        # budget would gate nothing.
        load_instr = ((res.get("load") or {}).get("instr")) or 0
        if res["ok"] and load_instr < 1_000_000_000:
            res["ok"] = False
            res["error"] = (f"resume did not engage: load work {load_instr:,} instructions "
                            "(session fixture drift?)")
    finally:
        cleanup(tp, pid, sampler, cg)
    res["home_bytes"] = home_footprint(env["HOME"])
    return res


# Advisory idle lanes (never gated). The gated "idle" lane measures an aged
# install whose upload queue cannot drain: the key verifies, but every upload
# is refused with 403 (no upload permission) — a permanent failure the client
# backs off from for hours. These two give the other states:
#   idle_healthy: same aged install, uploads acknowledged, the queue drains
#   idle_fresh:   clean install, nothing queued
IDLE_VARIANTS = ("idle_healthy", "idle_fresh")

# A measured heavy-install shape: 1M work records over ~1,000 journals and
# 600k retained outbox events across three accounts (~71% unacknowledged).
# The first journal holds 2% of records: many small histories plus one large
# actively appended prefix, rather than a million-record monolith. This is a
# deliberately new measurement generation; its budgets are calibrated on the
# same fixture, not carried forward from the former 100k-record lane.
# Account for actual producer output: ~600k mixed events, not six synthetic
# request claims per request, with 100k-plus real linked requests.
LEDGER_RECORDS = 1_110_000
LEDGER_OUTBOX_EVENTS = 600_000
LEDGER_JOURNALS = 1_000
LEDGER_WARM_LIMIT_S = 900
LEDGER_READY_LIMIT_S = 240
LEDGER_MEASUREMENT_S = 180
LEDGER_REMAINING_CACHE_VALIDATIONS = 4 * 90

# Fixed-work ledger view (scenario `ledger_work`): the same retained outbox
# history with fewer work records and journals, at a scale where one reconcile
# pass completes inside the product's 3 s pass budget on the slower CI CPU
# (Neoverse-N2). Measured as batches of appended receipts instead of a
# wall-clock window, so the work per measurement does not move with CPU speed.
LEDGER_WORK_RECORDS = 250_000
LEDGER_WORK_JOURNALS = 1_000
LEDGER_WORK_BATCHES = 4
LEDGER_WORK_BATCH_RECORDS = 60
LEDGER_WORK_BATCH_LIMIT_S = 120


def scenario_timeout(scenario, reps):
    if scenario not in ("ledger", "ledger_work"):
        return 900
    return LEDGER_WARM_LIMIT_S + LEDGER_READY_LIMIT_S + reps * (LEDGER_READY_LIMIT_S + LEDGER_MEASUREMENT_S + LEDGER_REMAINING_CACHE_VALIDATIONS)

# One repository keeps repository-discovery noise stable while work-record,
# journal, and outbox history reproduce the heavy-install cost drivers.
LEDGER_REPOS = 1


def ledger_records_from_env():
    """KIMCHI_PERF_LEDGER_RECORDS overrides the seeded count (sweeps, selfcheck)."""
    raw = os.environ.get("KIMCHI_PERF_LEDGER_RECORDS")
    return int(raw) if raw else None


def ledger_live_journal(home):
    """The live journal the appends grow: the largest seeded journal when present."""
    jd = os.path.join(home, ".config", "kimchi", "harness", "work-attribution", "transitions")
    candidates = [os.path.join(jd, "j0-0.jsonl"), os.path.join(jd, "j0.jsonl"),
                  os.path.join(jd, "live.jsonl")]
    return next((path for path in candidates if os.path.exists(path)), candidates[-1])


def imported_hashes_now(home, expected_hashes):
    """How many of the expected receipt hashes are not visible yet (one query).

    record_hash is the table's primary key, so the IN query seeks instead of
    scanning the whole ledger on every poll."""
    expected = set(expected_hashes)
    placeholders = ",".join("?" for _ in expected)
    try:
        connection = sqlite3.connect(
            f"file:{home}/.config/kimchi/harness/pr-cost-reporting/ledger.db?mode=ro", uri=True)
        try:
            seen = {row[0] for row in connection.execute(
                f"SELECT record_hash FROM work_records WHERE record_hash IN ({placeholders})",
                tuple(expected))}
        finally:
            connection.close()
    except sqlite3.OperationalError:
        return len(expected)
    return len(expected - seen)

BIGTOOLS_TURNS = 10
BIGTOOLS_READS = 8          # read calls per turn, each on a distinct file
BIGTOOLS_FILE_BYTES = 60_000  # > the read tool's 50 KB cap, so every result is ~50 KB
BIGTOOLS_EXTERNALIZE = 16384  # below ~50 KB: #1405's store mirrors every read result
BIGTOOLS_VARIANTS = {
    # #1405's tool-output store on, threshold lowered so built-in read results
    # (capped at 50 KB, below the 64 KiB default) are actually externalized
    "bigtools": {"KIMCHI_TOOL_OUTPUT_EXTERNALIZE_BYTES": str(BIGTOOLS_EXTERNALIZE)},
    # same build, store off: the A/B control (pre-#1405 builds ignore both)
    "bigtools_off": {"KIMCHI_TOOL_OUTPUT_STORE": "off"},
}


def write_bigtools_files(wd, turns=BIGTOOLS_TURNS, reads=BIGTOOLS_READS):
    """Distinct ~60 KB text files big<k>.txt, one per read call of the lane."""
    for k in range(turns * reads):
        line = f"big{k} " + " ".join(f"w{k}-{j}" for j in range(14))
        with open(os.path.join(wd, f"big{k}.txt"), "w") as f:
            n = 0
            i = 0
            while n < BIGTOOLS_FILE_BYTES:
                s = f"{line} {i}\n"
                f.write(s)
                n += len(s)
                i += 1


def rss_now(tot):
    """Resident set right now (root + descendants), bytes. Not the cgroup's
    memory.current: that includes page cache from the files the lane reads."""
    return (tot["main"].get("footprint") or 0) + (tot["desc"].get("footprint") or 0)


def mirror_bytes(tmpdir):
    """Bytes in #1405's tool-output mirror files under the run's TMPDIR."""
    total = 0
    for root, _, files in os.walk(tmpdir):
        if os.path.basename(root).startswith("kimchi-tool-outputs-"):
            total += sum(os.path.getsize(os.path.join(root, f)) for f in files)
    return total


def home_footprint(home):
    """Disk footprint of the kimchi config tree at lane end: total bytes,
    plus bytes per top-level entry under harness/ (the pr-cost-reporting
    dir's growth is where state.json bloat shows up — the number the bulk-
    out-of-state.json work will be judged on)."""
    cfg = os.path.join(home, ".config", "kimchi")
    agent = os.path.join(cfg, "harness")
    out = {"total": 0}
    for root, _dirs, files in os.walk(cfg):
        for f in files:
            try:
                n = os.path.getsize(os.path.join(root, f))
            except OSError:
                continue
            out["total"] += n
            if root == agent:
                out["(harness)"] = out.get("(harness)", 0) + n
            elif root.startswith(agent + os.sep):
                top = os.path.relpath(root, agent).split(os.sep)[0]
                out[top] = out.get(top, 0) + n
    return out


def run_bigtools(binary, env, cwd, srv_state, turns=BIGTOOLS_TURNS, reads=BIGTOOLS_READS):
    """Advisory lane (never gated): many large tool results in one live session.

    Each turn the fake model calls `read` on `reads` distinct ~50 KB files, then
    answers. Records work and resident memory after every turn (growth per
    turn), peak memory, how many bytes #1405's store mirrored to disk
    (engagement), and the smallest tool result the model received per request
    (hydration: a marker leaking to the model would show as ~100 chars).
    """
    argv = [binary, "--provider", "fake", "--model", "basic"]
    tp, sampler, cg = launch(env, cwd, argv, "bigtools")
    pid = tp.proc.pid
    res = {"ok": False, "turns": []}
    try:
        t_spawn = time.time()
        if not tp.wait_for(READY_MARKERS, 90):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t_spawn
        time.sleep(3)
        sampler.sample()
        base = sampler.totals()
        base_instr = flatten_total(base)["instr"] or 0
        res["rss_start"] = rss_now(base)
        srv_state.reset_tool_stats()
        for turn in range(turns):
            tok = f"{random.randrange(10**8):08d}"
            start = len(tp.plain())
            t = time.time()
            tp.send(f"BIGTOOLS turn={turn} reads={reads} TOK{tok}")
            time.sleep(0.3)
            tp.send("\r")
            if not tp.wait_for([f"BENCH_DONE_{tok}"], 180, start):
                res["error"] = f"bigtools turn {turn} marker not seen"
                res["screen_tail"] = tp.plain()[-1200:]
                return res
            turn_s = time.time() - t
            time.sleep(1)
            sampler.sample()
            cur = sampler.totals()
            res["turns"].append({"turn": turn, "turn_s": round(turn_s, 3),
                                 "instr": (flatten_total(cur)["instr"] or 0) - base_instr,
                                 "rss": rss_now(cur)})
        time.sleep(2)
        sampler.sample()
        end = sampler.totals()
        res["total"] = flatten_total(end)
        res["work_instr"] = (res["total"]["instr"] or 0) - base_instr
        res["peak_mem"] = peak_mem(end)
        res["rss_end"] = rss_now(end)
        res["mirror_bytes"] = mirror_bytes(env["TMPDIR"])
        res.update(srv_state.tool_stats())
        res["counter"] = counter_tier(end)
        expected = turns * reads
        if res.get("tool_results_seen", 0) < expected:
            res["error"] = f"model saw {res.get('tool_results_seen', 0)} tool results, expected {expected}"
            return res
        res["ok"] = True
        # Post-idle tail: #1405's adaptive GC fires after KIMCHI_IDLE_GC_DELAY_MS
        # (default 120 s) of idle; sample again past it. Pre-#1405 builds have
        # no idle GC — the retained-memory contrast between the two variants
        # (with and without the tool-output store) is the point of this wait.
        time.sleep(130)
        sampler.sample()
        tail = sampler.totals()
        res["rss_after_idle"] = rss_now(tail)
        res["instr_idle_tail"] = (flatten_total(tail)["instr"] or 0) - (res["total"]["instr"] or 0)
    finally:
        cleanup(tp, pid, sampler, cg)
    res["home_bytes"] = home_footprint(env["HOME"])
    return res


def probe_keylat(tp, timeout_s=5.0, phase="startup or unknown window"):
    """Time one keystroke's echo and erase it. A timeout fails the rep instead
    of silently selecting only the fast observations that came back. Include
    enough terminal state to distinguish an event-loop hold from a probe whose
    editor is not accepting input."""
    quiet_until = time.time() + 0.3  # let unrelated output drain first
    # The drain extends while output keeps arriving, but a pathologically chatty
    # TUI must not hang the probe (and the whole idle bucket loop) forever:
    # cap the drain, then time the echo regardless.
    quiet_cap = time.time() + 5.0
    while time.time() < quiet_until and time.time() < quiet_cap:
        n0 = tp.bytes_out()
        time.sleep(0.05)
        if tp.bytes_out() != n0:
            quiet_until = time.time() + 0.3
    n0 = tp.bytes_out()
    t = time.perf_counter()
    tp.send("x")
    deadline = t + timeout_s
    while tp.bytes_out() == n0 and time.perf_counter() < deadline:
        time.sleep(0.002)
    if tp.bytes_out() == n0:
        raise TimeoutError(
            f"keystroke echo timed out after {timeout_s:.1f}s (phase={phase}); "
            f"pty_exit={tp.proc.poll()!r}, before_bytes={n0}, after_bytes={tp.bytes_out()}; "
            f"screen_tail={tp.plain()[-1200:]!r}"
        )
    lat = (time.perf_counter() - t) * 1000
    tp.send("\x7f")
    time.sleep(0.05)
    return lat


def counter_tier(tot):
    """Which work counter this run actually measured. Recorded per run and
    cross-checked against the budgets' calibration tier — a silent tier
    drift would compare incomparable numbers. The cgroup tiers are the
    kernel-exact ones; per-pid tiers remain for local sampling fallback."""
    cg = (tot or {}).get("cg") or {}
    if cg.get("instr", 0) > 0:
        return "cgroup-instructions"
    if cg.get("cycles", 0) > 0:
        return "cgroup-cycles"
    if cg.get("cpu_ms", 0) > 0:
        return "cgroup-cpu_ms"
    main = (tot or {}).get("main") or {}
    if main.get("instr", 0) > 0:
        return "instructions"
    if main.get("cycles", 0) > 0:
        return "cycles"
    return "cpu_ms"


def keylat_summary(lat):
    """p50/p95/max of echo latencies; empty dict when there are none."""
    if not lat:
        return {}
    # Sort here so a caller that passes samples in arrival order still gets the real max.
    lat = sorted(lat)
    return {"keylat_p50_ms": lat[len(lat) // 2],
            "keylat_p95_ms": lat[max(0, int(len(lat) * 0.95) - 1)],
            "keylat_max_ms": lat[-1]}


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def snapshot_uploads(routes):
    """POSTs to the PR-cost snapshot route in a fakellm route count map."""
    return sum(n for k, n in (routes or {}).items()
               if k.startswith("POST ") and "/pr-cost-snapshots" in k)


def finalize_cold_result(res):
    """Reduce cold echo samples and reject an unmeasured or disengaged pass."""
    lat = sorted(res.get("keylat_ms") or [])
    res.update(keylat_summary(lat))
    res["ok"] = False
    if res.get("exited"):
        # A dead process is not an echo timeout, so report it first.
        res["error"] = f"process exited during the cold window (exit code {res.get('exit_code')})"
    elif res.get("echo_timeout"):
        res["error"] = "keystroke echo timed out"
    elif not lat:
        res["error"] = "no keystroke echo samples"
    elif not res.get("upload_attempts"):
        res["error"] = "cold first pass did not reach snapshot upload"
    else:
        res["ok"] = True
        res.pop("error", None)
    return res


def run_cold(binary, env, cwd, srv_state, window_s=COLD_WINDOW_S):
    """Fresh process, populated ledger, delayed first reconciliation pass."""
    argv = [binary, "--provider", "fake", "--model", "basic"]
    routes_before = {}
    t0 = time.time()
    tp, sampler, cg = launch(env, cwd, argv, "cold")
    pid = tp.proc.pid
    res = {"ok": False, "keylat_ms": [], "keylat_slow": [], "upload_attempts": 0,
           "first_upload_s": None, "echo_timeout": False, "exited": False}

    def record_exit():
        code = tp.proc.poll()
        if code is None:
            return False
        res["exited"] = True
        res["exit_code"] = code
        res["screen_tail"] = tp.plain()[-1200:]
        return True

    def record_engagement():
        routes, _ = srv_state.snapshot()
        res["upload_attempts"] = snapshot_uploads(routes) - snapshot_uploads(routes_before)
        if res["upload_attempts"] > 0 and res["first_upload_s"] is None:
            # Observation timestamp: a long echo probe can delay route polling.
            res["first_upload_s"] = time.time() - t0

    try:
        if not tp.wait_for(READY_MARKERS, 120):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t0
        # A pass that finished before READY was never measured by the probes.
        routes_before.update(srv_state.snapshot()[0])
        deadline = time.time() + window_s
        while time.time() < deadline:
            t_probe = time.time() - t0
            try:
                lat = probe_keylat(tp, timeout_s=COLD_ECHO_TIMEOUT_MS / 1000)
            except OSError:
                # Writing to a dead child's PTY raises EIO.
                lat = None
            if lat is None:
                # A crash also stops echo. Do not log it as a 5,000 ms sample.
                if record_exit():
                    break
                lat = COLD_ECHO_TIMEOUT_MS
                res["echo_timeout"] = True
            res["keylat_ms"].append(lat)
            if lat > KEYLAT_SLOW_MS:
                res["keylat_slow"].append({"t": round(t_probe, 2), "p": "cold", "ms": round(lat, 1)})
            record_engagement()
            if res["echo_timeout"]:
                break
        # The process can die after the last probe but before the window ends.
        if not res["exited"]:
            record_exit()
        # Count routes even when a tiny test window never entered the loop.
        record_engagement()
        sampler.sample()
        res["counter"] = counter_tier(sampler.totals())
    finally:
        cleanup(tp, pid, sampler, cg)
    res["home_bytes"] = home_footprint(env["HOME"])
    return finalize_cold_result(res)


def run_idle(binary, env, cwd, srv_state, total_s=70, bucket_s=10.0, stuck_s=60):
    """Aged HOME, idle. Gate: per-pass instr, reads, children, keystroke p95.

    Keystroke echo latency — the one wall-clock metric, measured on a
    single-tenant runner VM — is probed throughout the idle window: type a
    char, time the first PTY bytes back (its echo), erase it. The reconcile
    pass blocking the event loop shows up directly as echo latency.

    Two phases, tagged per bucket via `"p"`:
    1. the aged state as seeded — a queue whose uploads are refused with
       403 (the key verifies but lacks upload permission), so a reconcile
       schedule occupied by real due work is the measured steady state;
    2. `retire_queue_retries` moves every retry deadline past the window —
       the queue is still full and the endpoint still refuses, but nothing
       is due. A gate that honours the retry schedule shows background work
       collapse after the single change-absorbing pass; anything that re-runs
       the cycle on its own timer (the #1529 class) keeps paying full passes.
    """
    argv = [binary, "--provider", "fake", "--model", "basic"]
    t0 = time.time()
    tp, sampler, cg = launch(env, cwd, argv, "idle")
    pid = tp.proc.pid
    res = {"ok": False, "buckets": [], "keylat_ms": [], "keylat_slow": []}
    try:
        if not tp.wait_for(READY_MARKERS, 120):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()  # 87: cgroup join failed (wrap())
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t0
        sampler.sample()
        prev = sampler.totals()
        prev_routes, _ = srv_state.snapshot()

        def window(phase, seconds):
            n = int(seconds / bucket_s)
            nonlocal prev, prev_routes
            for _ in range(n):
                deadline = time.time() + bucket_s
                while time.time() < deadline:
                    t_probe = time.time() - t0
                    lat = probe_keylat(tp, phase=f"t={t_probe:.2f}s")
                    if lat is not None:
                        res["keylat_ms"].append(lat)
                        if lat > KEYLAT_SLOW_MS:
                            # when it happened (s since launch) and in which phase,
                            # so one-off stalls can be tied to a background pass
                            res["keylat_slow"].append({"t": round(t_probe, 2), "p": phase,
                                                       "ms": round(lat, 1)})
                    time.sleep(1.2)
                sampler.sample()
                cur = sampler.totals()
                routes, _ = srv_state.snapshot()
                d = delta(prev, cur)
                d["t"] = round(time.time() - t0, 1)
                d["p"] = phase
                d["requests"] = sum(routes.values()) - sum(prev_routes.values())
                d["n_children"] = cur["n_children"]
                res["buckets"].append(d)
                prev, prev_routes = cur, routes

        window(1, total_s)
        if stuck_s > 0:
            # Engagement invariant for the selfcheck: the queue's state file must
            # have moved BEFORE the retire step — after it, state.json changes for
            # free regardless of whether a pass ever ran.
            sp = os.path.join(env["HOME"], ".config", "kimchi", "harness", "pr-cost-reporting", "state.json")
            res["state_at_retire"] = hashlib.sha256(open(sp, "rb").read()).hexdigest() if os.path.exists(sp) else None
            fixtures.retire_queue_retries(env["HOME"])
            window(2, stuck_s)
        # Wall-clock length of what the gated sums actually cover: the
        # extractors skip each phase's first bucket (startup / the
        # change-absorbing pass), so per-minute normalisation must use the
        # same span — bucket count minus one, times the bucket length.
        res["window_s"] = {str(p): max(0, len([b for b in res["buckets"] if b.get("p", 1) == p]) - 1) * bucket_s
                            for p in (1, 2)}
        res["uploads_accepted"] = srv_state.uploads_accepted  # healthy lane: proof the queue drained
        res["peak_mem"] = peak_mem(prev)
        res["pids_peak"] = (prev.get("cg") or {}).get("pids_peak", 0)
        res["child_names"] = prev["child_names"]  # advisory: sampled; names for debugging only
        res["counter"] = counter_tier(prev)
        lat = sorted(res.pop("keylat_ms"))
        res.update(keylat_summary(lat))
        if lat:
            res["keylat_over_100ms"] = sum(1 for x in lat if x > 100)
        res["ok"] = True
    finally:
        cleanup(tp, pid, sampler, cg)
    res["home_bytes"] = home_footprint(env["HOME"])
    sj = os.path.join(env["HOME"], ".config", "kimchi", "harness", "pr-cost-reporting", "state.json")
    res["state_json_bytes"] = os.path.getsize(sj) if os.path.exists(sj) else None
    return res


def imported_hashes_status(home, expected_hashes, timeout_s=45):
    expected = set(expected_hashes)
    deadline = time.monotonic() + timeout_s
    while True:
        error = None
        missing = 0
        try:
            connection = sqlite3.connect(
                f"file:{home}/.config/kimchi/harness/pr-cost-reporting/ledger.db?mode=ro", uri=True)
            try:
                imported = {row[0] for row in connection.execute("SELECT record_hash FROM work_records")}
            finally:
                connection.close()
            missing = len(expected - imported)
        except sqlite3.OperationalError as exception:
            missing = len(expected)
            error = str(exception)
        if missing == 0 or time.monotonic() >= deadline:
            return missing, error
        time.sleep(0.25)


PASS_OUTCOMES = ("completed", "failed", "canceled")


def reconciliation_status_path(home):
    return os.path.join(home, ".config", "kimchi", "harness", "work-attribution", "worker-status.json")


def reconcile_log_summary(home, limit=8):
    """Distinct messages from the run's work-attribution diagnostics log, with counts.

    The product writes one timestamped line per message (the opt-in NODE_DEBUG
    log); continuation lines are stack traces and are skipped. Messages are
    truncated so a record stays small."""
    path = os.path.join(home, ".config", "kimchi", "harness", "logs", "work-attribution.log")
    counts = {}
    try:
        with open(path, errors="replace") as handle:
            for line in handle:
                parts = line.split(" ", 2)
                if len(parts) < 3 or not parts[0][:1].isdigit():
                    continue
                message = parts[2].strip()[:160]
                counts[message] = counts.get(message, 0) + 1
    except OSError:
        return None
    return dict(sorted(counts.items(), key=lambda item: -item[1])[:limit])


def reset_reconcile_log(home):
    """Start the measured run with an empty diagnostics log (the warm-up wrote there)."""
    path = os.path.join(home, ".config", "kimchi", "harness", "logs", "work-attribution.log")
    try:
        os.remove(path)
    except OSError:
        pass


def observed_reconciliation_mode(home, pid):
    path = reconciliation_status_path(home)
    try:
        with open(path) as handle:
            status = json.load(handle)
    except (OSError, json.JSONDecodeError) as exception:
        return {"reconcile_mode": None, "reconcile_mode_observation": type(exception).__name__}
    if not isinstance(status, dict) or status.get("pid") != pid or status.get("mode") not in ("inline", "worker"):
        return {"reconcile_mode": None, "reconcile_mode_observation": "no-status-for-current-process"}
    return {"reconcile_mode": status["mode"], "reconcile_mode_observation": "current-process-status"}


def observed_pass_status(home, pid):
    """This process's latest reconcile pass: (status write time, outcome), or None.

    The supervisor rewrites worker-status.json after every pass, so a changed
    updatedAt is one pass. A pass that overruns the 3 s budget fails its files
    channel and is written as lastPassOutcome "failed"."""
    try:
        with open(reconciliation_status_path(home)) as handle:
            status = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(status, dict) or status.get("pid") != pid:
        return None
    updated_at, outcome = status.get("updatedAt"), status.get("lastPassOutcome")
    if not isinstance(updated_at, (int, float)) or outcome not in PASS_OUTCOMES:
        return None
    return updated_at, outcome


def product_reports_passes(home, pid):
    """Whether this process writes reconcile pass outcomes (worker-status.json).

    Products from v1.65.0 on do; earlier ones reconcile inline with no status
    file, so the fixed-work ledger falls back to the import-visible batch end."""
    try:
        with open(reconciliation_status_path(home)) as handle:
            status = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return False
    return isinstance(status, dict) and status.get("pid") == pid


@contextlib.contextmanager
def no_pass_outcomes():
    """Emulate a pre-v1.65 product: no worker-status.json pass outcomes (selfcheck)."""
    global product_reports_passes, observed_pass_status
    saved = product_reports_passes, observed_pass_status
    product_reports_passes = lambda home, pid: False
    observed_pass_status = lambda home, pid: None
    try:
        yield
    finally:
        product_reports_passes, observed_pass_status = saved


def run_ledger(binary, env, cwd, srv_state, total_s=LEDGER_MEASUREMENT_S, bucket_s=10.0):
    """Production-scale ledger, idle timeline. Gates: additive-index census,
    keystroke p95, writes and peak memory. The window work sums and the pass
    outcomes are advisory: at this record count a reconcile pass exceeds the
    product's 3 s pass budget on the slower CI CPU, so the window counts
    capped passes rather than fixed work (the fixed-work view is `ledger_work`).

    Same idle timeline over a heavy install: LEDGER_RECORDS work records in
    many journals, LEDGER_OUTBOX_EVENTS retained outbox events, and live
    appends to the largest journal. The retained delivery history is backed
    off, so passes pay status reads without draining a synthetic backlog.
    This exposes history re-reads, status aggregation, and journal-prefix
    verification as both per-window work and keystroke echo latency.
    The post-run ledger shape is advisory record data; store invariants remain
    covered by the source tests, not this performance gate.
    """
    argv = [binary, "--provider", "fake", "--model", "basic"]
    t0 = time.time()
    tp, sampler, cg = launch(env, cwd, argv, "ledger")
    # The warm-up pass wrote to the diagnostics log; only this run's entries belong
    # to the record.
    reset_reconcile_log(env["HOME"])
    pid = tp.proc.pid
    res = {"ok": False, "buckets": [], "keylat_ms": [], "keylat_slow": [], "appended": 0,
           "appended_hashes": set(), "passes": [],
           "warm_up": json.loads(env["KIMCHI_PERF_WARM"]),
           "projection_health_at_start": fixtures.ledger_projection_health(env["HOME"]),
           "fixture_generation": env.get("KIMCHI_PERF_FIXTURE_GENERATION"),
           "source_sha": env.get("KIMCHI_PERF_SOURCE_SHA"),
           "harness_sha": env.get("KIMCHI_PERF_HARNESS_SHA"),
           "reconcile_mode_requested": env.get("KIMCHI_PERF_RECONCILE_MODE"),
           "fixture_shape_at_start": fixtures.ledger_shape(env["HOME"])}
    # Grow the largest seeded journal, not a separate tiny live file: passes
    # must reconcile and verify a large active prefix as history keeps moving.
    stop_append = threading.Event()
    def append_live():
        live = ledger_live_journal(env["HOME"])
        n = 0
        while not stop_append.wait(25):
            try:
                now_ms = int(time.time() * 1000)
                with open(live, "a") as f:
                    for _ in range(30):
                        n += 1
                        body = fixtures.js(fixtures._work_receipt_body(cwd, 10_000_000 + n, now_ms))
                        f.write(body + "\n")
                        res["appended_hashes"].add(hashlib.sha256(body.encode()).hexdigest())
                res["appended"] = n
            except OSError as error:
                res["error"] = f"live journal append failed: {error}"
                return
    appender = threading.Thread(target=append_live, daemon=True)
    appender.start()
    # One worker-status.json rewrite is one reconcile pass. Polled from launch
    # so the first pass (5 s after subscribe) and the startup window are covered.
    last_pass = {"updated_at": None}

    def poll_pass_status():
        observed = observed_pass_status(env["HOME"], pid)
        if observed is None or observed[0] == last_pass["updated_at"]:
            return
        last_pass["updated_at"] = observed[0]
        res["passes"].append({"t": round(time.time() - t0, 1), "outcome": observed[1]})

    def poll_passes():
        while not stop_append.wait(1.0):
            poll_pass_status()
        poll_pass_status()

    pass_poller = threading.Thread(target=poll_passes, daemon=True)
    pass_poller.start()
    try:
        # Full-scale first-open import and optional bundled-tool fetch can exceed
        # two minutes before the measured steady-state window begins.
        if not wait_fixture_ready(tp, LEDGER_READY_LIMIT_S):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t0
        sampler.sample()
        prev = sampler.totals()
        # Settle past the startup tail before probing: the ready marker is the
        # TUI's first output, and a probe fired at that instant times residual
        # startup work (0.6-1.2s on every binary ever measured) — a harness
        # artifact, not a steady-state hold. keylat_max/keylat_p95 measure the
        # window AFTER the settle; per-pass work (first reconcile pass ~t=30s)
        # is well inside the probed window.
        time.sleep(10.0)

        def window(seconds):
            n = int(seconds / bucket_s)
            nonlocal prev
            for _ in range(n):
                deadline = time.time() + bucket_s
                while time.time() < deadline:
                    t_probe = time.time() - t0
                    lat = probe_keylat(tp, phase=f"t={t_probe:.2f}s")
                    if lat is not None:
                        res["keylat_ms"].append(lat)
                        if lat > KEYLAT_SLOW_MS:
                            res["keylat_slow"].append({"t": round(t_probe, 2), "p": 1,
                                                       "ms": round(lat, 1)})
                    time.sleep(1.2)
                sampler.sample()
                cur = sampler.totals()
                d = delta(prev, cur)
                d["t"] = round(time.time() - t0, 1)
                d["p"] = 1
                d["n_children"] = cur["n_children"]
                res["buckets"].append(d)
                prev = cur

        window(total_s)
        # Wall-clock the gated sums cover (the extractor skips the first
        # bucket: startup mixed with the first background pass).
        res["window_s"] = {"1": max(0, len(res["buckets"]) - 1) * bucket_s}
        res["peak_mem"] = peak_mem(prev)
        res["pids_peak"] = (prev.get("cg") or {}).get("pids_peak", 0)
        res["counter"] = counter_tier(prev)
        lat = sorted(res.pop("keylat_ms"))
        if lat:
            res["keylat_p50_ms"] = lat[len(lat) // 2]
            res["keylat_p95_ms"] = lat[max(0, int(len(lat) * 0.95) - 1)]
            res["keylat_max_ms"] = lat[-1]
            res["keylat_over_100ms"] = sum(1 for x in lat if x > 100)
        stop_append.set()
        appender.join(timeout=5)
        pass_poller.join(timeout=5)
        res["ledger_indexes"] = fixtures.ledger_index_census(env["HOME"])
        res["ledger_shape"] = fixtures.ledger_shape(env["HOME"])
        if res["appended"] == 0:
            res["error"] = "live journal appender did not engage"
        expected_hashes = res["appended_hashes"]
        if len(expected_hashes) != res["appended"]:
            res["error"] = "live journal append identities were not unique"
        # The next reconciliation may still be running at measurement end. Bound its
        # completion instead of treating the tail as dropped while it imports.
        missing, import_error = imported_hashes_status(env["HOME"], expected_hashes)
        if missing:
            diagnostic = f"live journal import missed {missing} receipts after 45s"
            if import_error:
                diagnostic += f" ({import_error})"
            res["error"] = '; '.join(filter(None, [res.get("error"), diagnostic]))
        res["ok"] = res.get("error") is None
    finally:
        stop_append.set()
        appender.join(timeout=5)
        pass_poller.join(timeout=5)
        res["appended_hashes"] = sorted(res["appended_hashes"])
        exits = res["passes"] or None
        res["passes"] = exits
        for outcome in PASS_OUTCOMES:
            res[f"passes_{outcome}"] = (sum(1 for p in exits if p["outcome"] == outcome)
                                         if exits else None)
        res["reconcile_log"] = reconcile_log_summary(env["HOME"])
        cleanup(tp, pid, sampler, cg)
    res.update(observed_reconciliation_mode(env["HOME"], pid))
    res["home_bytes"] = home_footprint(env["HOME"])
    return res


def run_ledger_work(binary, env, cwd, srv_state, batches=LEDGER_WORK_BATCHES,
                    batch_records=LEDGER_WORK_BATCH_RECORDS,
                    batch_limit_s=LEDGER_WORK_BATCH_LIMIT_S):
    """Fixed-work ledger: batches of appended receipts, each measured to the
    completed reconcile pass that imports them.

    The batch ends on a product signal -- a pass that completes after the
    appended receipt hashes are visible -- not on a clock, so the same work is
    measured on any runner. Products that report no pass outcomes (no
    worker-status.json, before v1.65.0) end a batch when the appended hashes
    are visible in the ledger, confirmed on a second poll half a second later
    (batch_end "import-visible" instead of "completed-pass"). A failed pass or
    a batch that cannot finish fails closed."""
    argv = [binary, "--provider", "fake", "--model", "basic"]
    t0 = time.time()
    tp, sampler, cg = launch(env, cwd, argv, "ledger-work")
    # The warm-up pass wrote to the diagnostics log; only this run's entries belong
    # to the record.
    reset_reconcile_log(env["HOME"])
    pid = tp.proc.pid
    res = {"ok": False, "batches": [], "passes": [], "appended": 0, "appended_hashes": set(),
           "warm_up": json.loads(env["KIMCHI_PERF_WARM"]),
           "projection_health_at_start": fixtures.ledger_projection_health(env["HOME"]),
           "fixture_generation": env.get("KIMCHI_PERF_FIXTURE_GENERATION"),
           "source_sha": env.get("KIMCHI_PERF_SOURCE_SHA"),
           "harness_sha": env.get("KIMCHI_PERF_HARNESS_SHA"),
           "reconcile_mode_requested": env.get("KIMCHI_PERF_RECONCILE_MODE"),
           "fixture_shape_at_start": fixtures.ledger_shape(env["HOME"])}
    last_pass = {"updated_at": None}

    def poll_passes():
        observed = observed_pass_status(env["HOME"], pid)
        if observed is None or observed[0] == last_pass["updated_at"]:
            return []
        last_pass["updated_at"] = observed[0]
        entry = {"t": round(time.time() - t0, 1), "outcome": observed[1]}
        res["passes"].append(entry)
        return [entry]

    try:
        if not wait_fixture_ready(tp, LEDGER_READY_LIMIT_S):
            res["error"] = "ready marker not seen"
            res["exit_code"] = tp.proc.poll()
            res["screen_tail"] = tp.plain()[-1200:]
            return res
        res["ready_s"] = time.time() - t0
        sampler.sample()
        # Settle past the startup tail before the first batch (same 10 s as
        # run_ledger): startup work must not be charged to a batch.
        for _ in range(10):
            time.sleep(1.0)
            poll_passes()
        # Which product signal ends a batch: a completed pass when the product
        # reports pass outcomes, otherwise the import itself. Decided once,
        # after the settle window (a pass has run by then on products that
        # report outcomes), so one record never mixes the two boundaries.
        batch_end = "completed-pass" if product_reports_passes(env["HOME"], pid) else "import-visible"
        res["batch_end"] = batch_end
        # Flush the sampler before the baseline so the settle tail is not
        # charged to the first batch.
        sampler.sample()
        prev = sampler.totals()
        live = ledger_live_journal(env["HOME"])
        seq = 0
        for index in range(batches):
            if res.get("error"):
                break
            now_ms = int(time.time() * 1000)
            hashes = []
            try:
                with open(live, "a") as f:
                    for _ in range(batch_records):
                        seq += 1
                        body = fixtures.js(fixtures._work_receipt_body(cwd, 20_000_000 + seq, now_ms))
                        f.write(body + "\n")
                        hashes.append(hashlib.sha256(body.encode()).hexdigest())
            except OSError as error:
                res["error"] = f"batch {index}: append failed: {error}"
                break
            res["appended"] += batch_records
            res["appended_hashes"].update(hashes)
            started = time.time()
            deadline = started + batch_limit_s
            outcome = None
            visible = False
            visible_polls = 0
            completed_seen = False
            while time.time() < deadline:
                new = poll_passes()
                if any(p["outcome"] == "failed" for p in new):
                    res["error"] = f"batch {index}: reconcile pass failed"
                    outcome = "failed"
                    break
                if not visible:
                    visible = imported_hashes_now(env["HOME"], hashes) == 0
                if batch_end == "completed-pass":
                    if any(p["outcome"] == "completed" for p in new):
                        completed_seen = True
                    if visible and completed_seen:
                        outcome = "completed"
                        break
                elif visible:
                    # Import-visible boundary: the receipts are in work_records
                    # on two polls half a second apart, so a poll racing the
                    # import is not mistaken for the finished batch.
                    if imported_hashes_now(env["HOME"], hashes) == 0:
                        visible_polls += 1
                        if visible_polls >= 2:
                            outcome = "completed"
                            break
                time.sleep(0.5)
            # totals() reads the last sample; flush so the completed pass lands
            # in this batch and nothing leaks into the next one.
            sampler.sample()
            cur = sampler.totals()
            d = delta(prev, cur)
            prev = cur
            d["t"] = round(time.time() - t0, 1)
            d["elapsed_s"] = round(time.time() - started, 2)
            d["outcome"] = outcome or "timeout"
            res["batches"].append(d)
            if outcome != "completed" and not res.get("error"):
                reason = ("no completed reconcile pass" if batch_end == "completed-pass"
                          else "appended receipts not imported")
                res["error"] = f"batch {index}: {reason} within {batch_limit_s}s"
        res["counter"] = counter_tier(prev)
        res["ok"] = res.get("error") is None
    finally:
        exits = res["passes"] or None
        res["passes"] = exits
        for outcome in PASS_OUTCOMES:
            res[f"passes_{outcome}"] = (sum(1 for p in exits if p["outcome"] == outcome)
                                         if exits else None)
        res["reconcile_log"] = reconcile_log_summary(env["HOME"])
        res["appended_hashes"] = sorted(res["appended_hashes"])
        cleanup(tp, pid, sampler, cg)
    res.update(observed_reconciliation_mode(env["HOME"], pid))
    res["home_bytes"] = home_footprint(env["HOME"])
    return res


def pick_counters(tot):
    """Work counters at a snapshot: exact tree aggregates with the cgroup
    backend, main+descendant sums on the sampling tier."""
    cg = tot.get("cg") or {}
    if cg:
        return {"instr": cg.get("instr"), "cycles": cg.get("cycles"),
                "cpu_ms": cg.get("cpu_ms"),
                "disk_r": tot["main"].get("disk_r"), "disk_w": tot["main"].get("disk_w")}
    main, desc = tot["main"], tot["desc"]
    return {k: (main.get(k) or 0) + (desc.get(k) or 0)
            for k in ("instr", "cycles", "cpu_ms", "disk_r", "disk_w")}


def peak_mem(tot):
    """Exact whole-tree peak RSS with the cgroup backend; else the root's
    own lifetime-max footprint (sampling tier, children unmeasured)."""
    cg = tot.get("cg") or {}
    return cg.get("mem_peak") or tot["main"].get("max_footprint")


def flatten_total(tot):
    cg = tot.get("cg") or {}
    main, desc = tot["main"], tot["desc"]
    exact = bool(cg)
    return {"instr": cg.get("instr") if exact else (main.get("instr") or 0) + desc.get("instr", 0),
            "cycles": cg.get("cycles") if exact else (main.get("cycles") or 0) + desc.get("cycles", 0),
            "cpu_ms": cg.get("cpu_ms") if exact else (main.get("cpu_ms") or 0) + desc.get("cpu_ms", 0),
            "disk_w": main.get("disk_w"), "disk_r": main.get("disk_r"),
            "disk_tree_w": (main.get("disk_w") or 0) + desc.get("disk_w", 0),
            "disk_tree_r": (main.get("disk_r") or 0) + desc.get("disk_r", 0),
            "disk_tree_logical_w": (main.get("logical_w") or 0) + desc.get("logical_w", 0),
            "logical_w": main.get("logical_w"), "peak_mem": peak_mem(tot),
            "pids_peak": cg.get("pids_peak", 0),
            "child_cpu_ms": main.get("child_cpu_ms"),
            "n_children": tot["n_children"], "child_names": tot["child_names"]}


def cleanup(tp, pid, sampler, cg=None):
    groups = tp.owned_groups()
    try:
        tp.send("/quit\r")
        wait_zombie(pid, 10)
    except Exception:
        pass
    if not sampler.stop_ev.is_set():
        sampler.stop()
    reap_process_tree(tp.proc, 0, groups, force=True)
    tp.close()
    if cg is not None:
        cg.close()


# ---------------------------------------------------------------- driver
def warm_ledger(root, env, cwd, binary):
    """Build a steady ledger through one unmeasured real-binary launch.

    All warmed state comes from the product, never a Python copy of projection
    logic. The per-job cache is scoped to the executable and harness/generation
    inputs. An incomplete result or corrupt cache is an error, not a sample.
    """
    digest = hashlib.sha256()
    for path in (binary, __file__, fixtures.__file__, fakellm.__file__,
                 os.path.join(os.path.dirname(__file__), "sampler.py"),
                 os.path.join(os.path.dirname(__file__), "warm-billing.ts")):
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                digest.update(chunk)
    digest.update(env["KIMCHI_PERF_FIXTURE_GENERATION"].encode())
    # Reuse only the state built for this working tree and service identity.
    # Different job roots must not inherit rep0 repository/API references.
    digest.update(os.path.realpath(cwd).encode())
    digest.update(env["KIMCHI_REMOTE_ENDPOINT"].encode())
    cache = os.path.join(os.path.dirname(root), f"warm-{digest.hexdigest()[:20]}", "home")
    started = time.perf_counter()
    if os.path.isdir(cache):
        fixtures.remap_warm_home(cache, env["HOME"])
        return {"cache_hit": True, "prepare_s": round(time.perf_counter() - started, 2)}
    tp, sampler, cg = launch(env, cwd, [binary, "--provider", "fake", "--model", "basic"], "ledger-warm")
    root_closed = False
    try:
        if not wait_fixture_ready(tp, LEDGER_READY_LIMIT_S):
            raise RuntimeError("ledger warm-up did not reach an editor")
        deadline = time.time() + LEDGER_WARM_LIMIT_S
        def projection_ready():
            return {"projection": fixtures.ledger_projection_health(env["HOME"])}
        health = projection_ready()
        while not health["projection"].get("ready") and time.time() < deadline:
            time.sleep(0.15)
            health = projection_ready()
        if not health["projection"].get("ready"):
            raise RuntimeError(f"ledger warm-up did not reach steady state: {health}; {tp.plain()[-600:]}")
        # cleanup captures ownership before asking the application to exit.
        # Native reconciliation must not start until that owned tree is gone.
        cleanup(tp, tp.proc.pid, sampler, cg)
        root_closed = True
        driver = subprocess.Popen(
            [fixtures.require_bun(), os.path.join(os.path.dirname(__file__), "warm-billing.ts"),
             os.path.join(env["HOME"], ".config", "kimchi", "harness")],
            env=env, cwd=env["HOME"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
        )
        owned = set()
        try:
            owned = {driver.pid}
            owned.update(descendant_process_groups(driver.pid))
            remaining_s = max(1, int(deadline - time.time()))
            returncode = reap_process_tree(driver, remaining_s, owned)
            if returncode:
                kind = "timed out" if returncode == 124 else f"exit {returncode}"
                raise RuntimeError(
                    f"production billing reconciliation failed ({kind}): {driver.stderr.read()[-1200:]}")
            native_output = driver.stdout.read()
        finally:
            reap_process_tree(driver, 0, owned, force=True)
            driver.stdout.close()
            driver.stderr.close()
        native = json.loads(native_output)
        expected_requests = int(env["KIMCHI_PERF_EXPECTED_REQUEST_COUNT"])
        if (not native.get("ok") or native.get("requests") != expected_requests or
                native.get("claims_verified") != 3 or native.get("events_written", 0) <= 0):
            raise RuntimeError(f"native warm-up did not produce the expected request history: {native}")
        health["native"] = native
        health["outbox_history"] = fixtures.ledger_shape(env["HOME"])
        if health["outbox_history"].get("outbox_accounts") != 3 or health["outbox_history"].get("outbox_pending", 0) <= 0:
            raise RuntimeError(f"warm-up did not produce all three expected retained-account queues: {health}")
        health["pricing"] = fixtures.ledger_pricing_health(env["HOME"])
        if not health["pricing"].get("ready"):
            raise RuntimeError(f"reconciliation produced no saved priced evidence: {health}")
        fixtures.remap_warm_home(env["HOME"], cache)
        # Exercise the actual reuse remap, not just the initial cache admission:
        # this checks cursor and path rewriting in the measured HOME.
        fixtures.remap_warm_home(cache, env["HOME"])
    finally:
        if not root_closed:
            cleanup(tp, tp.proc.pid, sampler, cg)
    return {"cache_hit": False, "warm_s": round(time.perf_counter() - started, 2), "health": health}


def prepare(root, scenario, base_url, session_target_mb=8, binary=None):
    """Build the per-rep environment for one scenario. Returns (env, cwd)."""
    home = os.path.join(root, "home")
    wd = os.path.join(root, "work")
    tmpdir = os.path.join(root, "tmp")
    os.makedirs(tmpdir, exist_ok=True)
    if scenario in ("cold", "idle", "idle_healthy"):
        repos = [os.path.join(root, "repos", f"repo{i}") for i in range(REPOS)]
        for i, r in enumerate(repos):
            fixtures.make_repo(r, f"repo{i}", commits=4 + i % 3)
        extra = {"filler_per_repo": COLD_FILLER_PER_REPO, "pending_translation": True} if scenario == "cold" else {}
        fixtures.aged_home(home, base_url, repos, **extra)
        wd = make_workdir(os.path.join(root, "wdroot"))
    elif scenario in ("ledger", "ledger_work"):
        project_root = os.path.dirname(root)
        repos = [os.path.join(project_root, "repos", f"repo{i}") for i in range(LEDGER_REPOS)]
        for i, r in enumerate(repos):
            fixtures.make_repo(r, f"repo{i}", commits=4 + i % 3)
        if scenario == "ledger":
            records = ledger_records_from_env() or LEDGER_RECORDS
            outbox_events = round(LEDGER_OUTBOX_EVENTS * records / LEDGER_RECORDS)
            journals = min(LEDGER_JOURNALS, max(1, records // LEDGER_JOURNALS))
        else:
            # The fixed-work view keeps the retained outbox history at full size;
            # only records and journals shrink so a pass fits the pass budget.
            records = ledger_records_from_env() or LEDGER_WORK_RECORDS
            outbox_events = round(LEDGER_OUTBOX_EVENTS * records / LEDGER_WORK_RECORDS)
            journals = min(LEDGER_WORK_JOURNALS, max(1, records // LEDGER_WORK_JOURNALS))
        # Scale the complete profile for selfcheck overrides, not just one
        # dimension: otherwise the quick lane would still build 600k events.
        filler = max(0, records // LEDGER_REPOS - 180)
        fixtures.aged_home(home, base_url, repos, filler_per_repo=filler,
                           journal_count=journals, outbox_event_count=outbox_events)
        expected_requests = (fixtures.ledger_shape(home) or {}).get("work_records", 0) // 10
        wd = make_workdir(os.path.join(project_root, "wdroot"))
    else:
        fixtures.seed_clean_home(home, base_url, skill_count=SKILL_COUNT if scenario == "skills" else 0)
        wd = make_workdir(os.path.join(root, "wdroot"))
        if scenario == "resume":
            sdir = session_dir(home, wd)
            os.makedirs(sdir, exist_ok=True)
            fixtures.write_big_session(os.path.join(sdir, "bench-session.jsonl"),
                                       os.path.realpath(wd), target_bytes=session_target_mb * 1024 * 1024)
        if scenario in BIGTOOLS_VARIANTS:
            write_bigtools_files(wd)
    env = child_env(home, base_url, tmpdir, binary)
    if scenario in ("ledger", "ledger_work"):
        env["KIMCHI_PERF_EXPECTED_REQUEST_COUNT"] = str(expected_requests)
        # Opt-in product diagnostics: one line per failed reconcile pass naming the
        # channel error (a 3 s budget overrun says "time limit exceeded"). Debug
        # writes only happen on error paths, so the cost is negligible.
        env["NODE_DEBUG"] = "kimchi:work-attribution"
        if scenario == "ledger":
            env["KIMCHI_PERF_FIXTURE_GENERATION"] = (
                fixtures.LEDGER_GENERATION if records == LEDGER_RECORDS
                else f"ledger-heavy-scaled:{records}:{journals}:{outbox_events}" )
        else:
            env["KIMCHI_PERF_FIXTURE_GENERATION"] = (
                fixtures.LEDGER_WORK_GENERATION if records == LEDGER_WORK_RECORDS
                else f"ledger-work-scaled:{records}:{journals}:{outbox_events}")
        env["KIMCHI_PERF_WARM"] = json.dumps(warm_ledger(root, env, wd, binary))
    env.update(BIGTOOLS_VARIANTS.get(scenario, {}))
    return env, wd


class _FakeRoutes:
    """Fake server state for testing. Attribute `uploads: int`. `snapshot()`
    returns a route count map and None."""
    def __init__(self, uploads=0):
        self.uploads = uploads

    def snapshot(self):
        return ({"POST /pr-cost-snapshots": self.uploads}, None)


def _stub_cold_run(srv_state, probe, dead_exit_code=None, on_launch=None):
    """Run run_cold against fake launch, cleanup, probe and footprint."""
    global launch, cleanup, probe_keylat, home_footprint
    orig_launch = launch
    orig_cleanup = cleanup
    orig_probe_keylat = probe_keylat
    orig_home_footprint = home_footprint

    class FakeProc:
        pid = 0
        def poll(self):
            return dead_exit_code

    class FakePty:
        def __init__(self):
            self.proc = FakeProc()
        def wait_for(self, markers, timeout):
            return True
        def plain(self):
            return "fake screen"
        def send(self, data):
            pass

    class FakeSampler:
        def sample(self):
            pass
        def totals(self):
            return {}

    def fake_launch(env, cwd, argv, scenario, rep_tag="r", sampler_interval=0.2):
        if on_launch is not None:
            on_launch()
        return FakePty(), FakeSampler(), None

    def fake_cleanup(tp, pid, sampler, cg=None):
        pass

    def fake_probe_keylat(tp, timeout_s=5.0):
        return probe(tp)

    def fake_home_footprint(home):
        return 0

    try:
        launch = fake_launch
        cleanup = fake_cleanup
        probe_keylat = fake_probe_keylat
        home_footprint = fake_home_footprint

        result = run_cold("fake-binary", {"HOME": "/nonexistent"}, "/nonexistent", srv_state, window_s=0.05)
        return result
    finally:
        launch = orig_launch
        cleanup = orig_cleanup
        probe_keylat = orig_probe_keylat
        home_footprint = orig_home_footprint


def cold_result_failures():
    """Run every binary-free cold check and return failure messages.
    An empty list means pass."""
    failures = []
    # Cold result reduction rejects empty and disengaged measurements.
    cold_cases = [
        ("valid", [4.0, 12.0], 1, 6.0, False, None),
        ("empty", [], 1, 6.0, False, "no keystroke echo samples"),
        ("disengaged", [4.0], 0, None, False, "cold first pass did not reach snapshot upload"),
        ("timeout", [4.0, 5000.0], 1, 6.0, True, "keystroke echo timed out"),
    ]
    if keylat_summary([12.0, 4.0, 8.0]) != {"keylat_p50_ms": 8.0, "keylat_p95_ms": 8.0,
                                             "keylat_max_ms": 12.0}:
        failures.append("keylat summary depends on the caller sorting the samples")
    for name, samples, attempts, first_upload, timed_out, expected in cold_cases:
        record = {"keylat_ms": list(samples), "keylat_slow": [], "upload_attempts": attempts,
                  "first_upload_s": first_upload, "echo_timeout": timed_out, "ok": False}
        result = finalize_cold_result(record)
        if expected is None:
            if not result.get("ok") or result.get("keylat_max_ms") != 12.0:
                failures.append("cold: valid finalization did not preserve samples and pass")
        elif result.get("ok") or result.get("error") != expected:
            failures.append(f"cold: {name} finalization did not fail with {expected!r}")
        if result.get("keylat_ms") != samples:
            failures.append(f"cold: {name} finalization changed the raw echo samples")
        if timed_out and result.get("keylat_max_ms") != 5000.0:
            failures.append("cold: echo timeout did not retain its 5000ms lower bound")
    stale_ok = finalize_cold_result({"keylat_ms": [4.0, 5000.0], "keylat_slow": [], "upload_attempts": 1,
                                     "first_upload_s": 6.0, "echo_timeout": True, "ok": True})
    if stale_ok.get("ok") or stale_ok.get("error") != "keystroke echo timed out":
        failures.append("cold: finalization kept a stale ok on a failed rep")
    stale_error = finalize_cold_result({"keylat_ms": [4.0], "keylat_slow": [], "upload_attempts": 1,
                                        "first_upload_s": 6.0, "echo_timeout": False, "ok": False,
                                        "error": "stale"})
    if not stale_error.get("ok") or "error" in stale_error:
        failures.append("cold: finalization kept a stale error on a passing rep")
    exited = finalize_cold_result({"keylat_ms": [4.0], "keylat_slow": [], "upload_attempts": 1,
                                   "first_upload_s": 6.0, "echo_timeout": False, "ok": False,
                                   "exited": True, "exit_code": 137, "screen_tail": "x"})
    if exited.get("ok") or exited.get("error") != "process exited during the cold window (exit code 137)":
        failures.append("cold: an exited process was not reported as an exit")
    crashed = _stub_cold_run(_FakeRoutes(uploads=0), probe=lambda tp: None, dead_exit_code=137)
    if (crashed.get("ok") or crashed.get("exit_code") != 137 or crashed.get("screen_tail") != "fake screen"
            or not crashed.get("error", "").startswith("process exited") or 5000.0 in crashed.get("keylat_ms", [])):
        failures.append("cold: a crash in the window was reported as an echo timeout")
    late_death = _stub_cold_run(_FakeRoutes(uploads=0), probe=lambda tp: 20.0, dead_exit_code=1)
    if (late_death.get("ok") or late_death.get("exit_code") != 1
            or not late_death.get("error", "").startswith("process exited")):
        failures.append("cold: a process that exited without an echo timeout still passed")
    def probe_raises(tp):
        raise OSError(errno.EIO, "pty write failed")
    try:
        pty_dead = _stub_cold_run(_FakeRoutes(uploads=0), probe=probe_raises, dead_exit_code=139)
    except OSError as exc:
        failures.append(f"cold: a PTY write error escaped the cold loop ({exc})")
    else:
        if (pty_dead.get("ok") or pty_dead.get("exit_code") != 139
                or pty_dead.get("screen_tail") != "fake screen"
                or not pty_dead.get("error", "").startswith("process exited")):
            failures.append("cold: a PTY write error after a crash was not reported as an exit")
    before_ready = _FakeRoutes(uploads=0)
    early = _stub_cold_run(before_ready, probe=lambda tp: 20.0,
                           on_launch=lambda: setattr(before_ready, "uploads", 3))
    if early.get("ok") or early.get("error") != "cold first pass did not reach snapshot upload":
        failures.append("cold: a first pass that finished before READY counted as engaged")

    in_window = _FakeRoutes(uploads=0)

    def probe_with_upload(tp):
        in_window.uploads += 1
        return 20.0

    engaged = _stub_cold_run(in_window, probe=probe_with_upload)
    if not engaged.get("ok") or engaged.get("upload_attempts", 0) < 1:
        failures.append("cold: uploads inside the window no longer count as engagement")
    if launch is not _ORIGINAL_LAUNCH:
        failures.append("cold: stub helper did not restore the real launch")
    return failures


def check_ledger_error_paths(root):
    global launch, wait_fixture_ready, cleanup
    failures = []
    missing, error = imported_hashes_status(root, {"missing-receipt"}, timeout_s=0)
    if missing != 1 or not error:
        failures.append("ledger: a persistent database error was accepted as a successful import")
    normal_home = os.path.join(root, "normal-home")
    ledger_dir = os.path.join(normal_home, ".config", "kimchi", "harness", "pr-cost-reporting")
    os.makedirs(ledger_dir)
    with contextlib.closing(sqlite3.connect(os.path.join(ledger_dir, "ledger.db"))) as connection:
        connection.execute("CREATE TABLE work_records (record_hash TEXT)")
        connection.execute("INSERT INTO work_records VALUES ('expected-receipt')")
        connection.commit()
    missing, error = imported_hashes_status(normal_home, {"expected-receipt"}, timeout_s=0)
    if missing or error:
        failures.append(f"ledger: an imported receipt was not accepted: missing={missing} error={error}")

    linked_home = os.path.join(root, "linked-home")
    linked_ledger = os.path.join(linked_home, ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")
    os.makedirs(os.path.dirname(linked_ledger))
    outside = os.path.join(root, "outside-ledger.db")
    with open(outside, "w") as handle:
        handle.write("sentinel")
    os.symlink(outside, linked_ledger)
    try:
        fixtures._reject_linked_warm_home(linked_home)
    except ValueError as error:
        if "symlinked ledger location" not in str(error):
            failures.append(f"ledger: unexpected symlink error: {error}")
    else:
        failures.append("ledger: a symlinked ledger escaped the warm-home guard")
    with open(outside) as handle:
        if handle.read() != "sentinel":
            failures.append("ledger: symlink check modified its sentinel")

    class DummyTP:
        proc = type("Proc", (), {"pid": 12345, "poll": lambda self: None})()

        def plain(self):
            return "injected readiness failure"

    original_launch, original_ready, original_cleanup = launch, wait_fixture_ready, cleanup
    try:
        launch = lambda *_args, **_kwargs: (DummyTP(), None, None)
        wait_fixture_ready = lambda *_args: None
        cleanup = lambda *_args: None
        early_home = os.path.join(root, "early-home")
        early_result = run_ledger("unused", {"HOME": early_home, "KIMCHI_PERF_WARM": "[0]"}, root, None,
                                  total_s=0)
        json.dumps(early_result)
        if not isinstance(early_result.get("appended_hashes"), list):
            failures.append("ledger: early failure hashes were not serialized as a list")
    finally:
        launch, wait_fixture_ready, cleanup = original_launch, original_ready, original_cleanup
    return failures


def check_skill_engagement(res, srv_state, token):
    """Require the measured prompt to advertise every fixture skill by name."""
    body = srv_state.chat_body_containing(f"hello there TOK{token}")
    if body is None:
        res["skill_count"] = 0
        res["error"] = f"skills request body not found for TOK{token}"
        return False
    request_text = json.dumps(body)
    loaded = {f"perf-skill-{i:03d}" for i in range(SKILL_COUNT) if f"perf-skill-{i:03d}" in request_text}
    res["skill_count"] = len(loaded)
    if len(loaded) != SKILL_COUNT:
        res["error"] = f"skills runtime inventory {len(loaded)}/{SKILL_COUNT}; product did not load the full fixture"
        return False
    return True


def skills_fixture_failures(root):
    """Contract checks for the many-user-skills HOME, runnable without a binary."""
    failures = []
    generations = []
    expected_names = [f"perf-skill-{i:03d}" for i in range(SKILL_COUNT)]
    for run in range(2):
        home = os.path.join(root, f"skills-fixture-{run}")
        fixtures.seed_clean_home(home, "http://127.0.0.1:1", skill_count=SKILL_COUNT)
        config = json.load(open(os.path.join(home, ".config", "kimchi", "config.json")))
        if config.get("skillPaths") != [".config/kimchi/user-skills"]:
            failures.append(f"skills: unexpected skillPaths {config.get('skillPaths')}")
        skills_root = os.path.join(home, ".config", "kimchi", "user-skills")
        actual_names = sorted(os.listdir(skills_root)) if os.path.isdir(skills_root) else []
        if actual_names != expected_names:
            failures.append(f"skills: expected {SKILL_COUNT} skills, found {len(actual_names)}")
        generation = []
        for i, name in enumerate(expected_names):
            path = os.path.join(skills_root, name, "SKILL.md")
            try:
                content = open(path, encoding="utf-8").read()
            except OSError as error:
                failures.append(f"skills: {name}: {error}")
                continue
            expected = (f"---\nname: {name}\n"
                        f"description: Deterministic perf fixture skill {i:03d} for first-prompt discovery.\n"
                        f"---\n\n# Perf fixture skill {i:03d}\n\n"
                        "Synthetic user skill for the first-prompt performance gate.\n")
            if content != expected:
                failures.append(f"skills: {name}: invalid or drifted SKILL.md")
            generation.append((name, content))
        generations.append(generation)
    if generations[0] != generations[1]:
        failures.append("skills: fixture not deterministic")
    return failures


def skills_engagement_failures():
    """Exercise the fail-closed request-body engagement check without a binary."""
    failures = []
    state = fakellm.State()
    token = "12345678"
    names = [f"perf-skill-{i:03d}" for i in range(SKILL_COUNT)]
    state.chat_bodies = [{"messages": [
        {"role": "system", "content": " ".join(names)},
        {"role": "user", "content": f"hello there TOK{token}"},
    ]}]
    result = {}
    if not check_skill_engagement(result, state, token) or result.get("skill_count") != SKILL_COUNT:
        failures.append(f"skills: full request-body inventory rejected: {result}")
    state.chat_bodies[0]["messages"][0]["content"] = " ".join(names[1:])
    result = {}
    if check_skill_engagement(result, state, token) or "159/160" not in result.get("error", ""):
        failures.append(f"skills: 159/160 inventory did not fail closed: {result}")
    result = {}
    if check_skill_engagement(result, state, "missing") or "request body not found" not in result.get("error", ""):
        failures.append(f"skills: missing measured request body did not fail closed: {result}")
    return failures


def selfcheck(binary, session_mb=2, idle_s=20):
    """Assert the harness itself works: fixtures are deterministic, product
    validators pass, and every gated scenario runs green against the binary.

    This is the test suite for a tool with no other tests (no Python test
    infra in the repo); it also catches fixture drift against the product's
    schemas before it degrades the gate into measuring nothing.
    """
    import hashlib

    root = tempfile.mkdtemp(prefix="kperf-selfcheck-")
    failures = check_ledger_error_paths(root)
    home = None
    class TrustTP:
        def __init__(self, delayed_editor):
            self.delayed_editor = delayed_editor
            self.editor = False
            self.sent = []
            self.proc = type("Proc", (), {"poll": lambda self: None})()
            self.t = type("Reader", (), {"is_alive": lambda self: True})()
        def plain(self):
            if self.editor:
                return READY_MARKERS[0]
            return "Trust parent folder; Trust (this session only); Do not trust"
        def send(self, data):
            self.sent.append(data)
            if data == "\r" and self.delayed_editor:
                self.editor = True
    ready_tp = TrustTP(True)
    if wait_fixture_ready(ready_tp, 1) != READY_MARKERS[0]:
        failures.append("readiness: session-trust selection returned before editor readiness")
    stuck_tp = TrustTP(False)
    if wait_fixture_ready(stuck_tp, 0.07) is not None:
        failures.append("readiness: trust without an editor was accepted")
    for tp in (ready_tp, stuck_tp):
        if tp.sent != ["\x1b[B", "\r"]:
            failures.append(f"readiness: unexpected trust responses {tp.sent}")

    class SilentTP:
        class _Proc:
            def poll(self):
                return None
        proc = _Proc()
        def send(self, _):
            pass
        def bytes_out(self):
            return 0
        def plain(self):
            return "test editor ready"
    try:
        probe_keylat(SilentTP(), timeout_s=0.01)
        failures.append("latency: a PTY that never echoes did not fail the rep")
    except TimeoutError as error:
        if "screen_tail=" not in str(error) or "test editor ready" not in str(error):
            failures.append(f"latency: timeout lost terminal diagnostics: {error}")
    try:
        if child_env("/h", "http://x", "/t").get("KIMCHI_PERF_TELEMETRY") != "0":
            failures.append("child_env must set KIMCHI_PERF_TELEMETRY=0 so the gate never measures the perf lane")
        if os.environ.get("KIMCHI_PERF_REQUIRE_EXACT") == "1":
            probe = GateCgroup.create(f"perf-gate-selfcheck-{os.getpid()}")
            if probe is None:
                failures.append("exact cgroup backend unavailable (sudo? controllers? per-CPU perf attach?)")
            else:
                probe.close()
        # (create() itself refuses the backend when pids.peak is unreadable,
        # so the old-kernel case lands in the failure above)
        # 1. session fixture: byte-identical regeneration
        hashes = []
        for run in range(2):
            p = os.path.join(root, f"sess{run}.jsonl")
            fixtures.write_big_session(p, "/tmp/wd", target_bytes=session_mb * 1024 * 1024)
            hashes.append(hashlib.sha256(open(p, "rb").read()).hexdigest())
        if hashes[0] != hashes[1]:
            failures.append("session fixture not deterministic")
        failures.extend(skills_fixture_failures(root))
        failures.extend(skills_engagement_failures())
        # 2. aged fixture + git repos: byte-identical regeneration into the same root
        # (repo dirs are wiped first: make_repo appends to worktree files)
        repo_heads, ledger_shas, state_shas = [], [], []
        for _ in range(2):
            home = os.path.join(root, "home")
            shutil.rmtree(home, ignore_errors=True)
            for i in range(2):
                shutil.rmtree(os.path.join(root, f"repo{i}"), ignore_errors=True)
                shutil.rmtree(os.path.join(root, f"repo{i}-home"), ignore_errors=True)
            repos = [fixtures.make_repo(os.path.join(root, f"repo{i}"), f"repo{i}", commits=4) for i in range(2)]
            db = fixtures.aged_home(home, "http://127.0.0.1:1", repos)
            repo_heads.append([subprocess.run(["git", "-C", r, "log", "--format=%H"],
                                              capture_output=True, text=True).stdout for r in repos])
            ledger_shas.append(hashlib.sha256(open(db, "rb").read()).hexdigest())
            sp = os.path.join(home, ".config", "kimchi", "harness", "pr-cost-reporting", "state.json")
            state_shas.append(hashlib.sha256(open(sp, "rb").read()).hexdigest())
        if repo_heads[0] != repo_heads[1]:
            failures.append("git fixture not deterministic (commit hashes differ across regenerations)")
        if ledger_shas[0] != ledger_shas[1]:
            failures.append("aged ledger not deterministic across regenerations")
        if state_shas[0] != state_shas[1]:
            failures.append("reporting state not deterministic across regenerations")
        ledger = ledger_shas[0]
        heavy_shas, heavy_shapes = [], []
        for _ in range(2):
            home = os.path.join(root, "home")
            shutil.rmtree(home, ignore_errors=True)
            db = fixtures.aged_home(home, "http://127.0.0.1:1", repos[:1],
                                    filler_per_repo=820, journal_count=2, outbox_event_count=600)
            heavy_shas.append(hashlib.sha256(open(db, "rb").read()).hexdigest())
            heavy_shapes.append(fixtures.ledger_shape(home))
        if heavy_shas[0] != heavy_shas[1]:
            failures.append("heavy ledger profile not deterministic across regenerations")
        # Warm-up creates linked claim events through production APIs; the
        # Python seed supplies only records, journals, and retry notes.
        expected_shape = {"work_records": 1000, "outbox_events": 0, "journals": 2}
        for key, value in expected_shape.items():
            if heavy_shapes[0].get(key) != value:
                failures.append(f"heavy ledger {key}: expected {value}, got {heavy_shapes[0].get(key)}")
        # 3. product validators accept the fixture (bun required; skip silently outside a checkout)
        validator = os.path.join(os.path.dirname(os.path.abspath(__file__)), "validate-fixture.ts")
        if os.path.isfile(validator) and shutil.which("bun"):
            pc = os.path.join(home, ".config", "kimchi", "harness", "pr-cost-reporting")
            p = subprocess.run(["bun", "run", validator, pc], capture_output=True, text=True)
            if p.returncode != 0:
                failures.append(f"product validators rejected the fixture: {p.stdout} {p.stderr}")
        # 4. Cold result reduction rejects empty and disengaged measurements.
        failures.extend(cold_result_failures())
        # 5. one short rep per scenario (gated four + the healthy idle lane:
        #    its queue must drain within the window, proving the accept regime)
        srv, state, base = fakellm.start()
        try:
            # Production wraps an event batch in the "batch" envelope.
            previous = (state.accept_uploads, state.uploads_accepted)
            state.accept_uploads = True
            batch = {"id": fixtures._work_id(8_000_000), "version": 1,
                     "events": [{"id": fixtures._work_id(8_000_001), "revision": "1"}]}
            from urllib.request import Request, urlopen
            with urlopen(Request(base + "/pr-cost-events:batchIngest",
                                 data=json.dumps({"batch": batch}).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")) as response:
                ack = json.load(response)
            if ack.get("batchId") != batch["id"] or len(ack.get("receipts", [])) != 1:
                failures.append("event ACK lost the production batch envelope")
            state.accept_uploads, state.uploads_accepted = previous
            for sc in ("cold", "session", "skills", "resume", "idle", "idle_healthy", "ledger", "ledger_work"):
                rep_root = os.path.join(root, f"smoke-{sc}")
                os.makedirs(rep_root)
                state_before = None
                routes_before = None
                seeded_ledger_shape = None
                if sc in ("ledger", "ledger_work"):
                    # smoke scale: the seeding and one pass must run, the
                    # production record count would only slow the selfcheck
                    os.environ["KIMCHI_PERF_LEDGER_RECORDS"] = "2400"
                env, cwd = prepare(rep_root, sc, base, session_mb, binary=binary)
                if sc == "cold":
                    db = os.path.join(rep_root, "home", ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")
                    shas = []
                    for regenerate in (False, True):
                        if regenerate:
                            # Cold adds pending markers to the aged fixture. Recreate the whole fixture
                            # at the same path, including its repositories, and compare exact bytes.
                            shutil.rmtree(rep_root)
                            os.makedirs(rep_root)
                            env, cwd = prepare(rep_root, sc, base, session_mb, binary=binary)
                        try:
                            shas.append(sha256_file(db))
                        except OSError as error:
                            failures.append(f"cold: populated ledger unavailable ({error})")
                    if len(shas) == 2 and shas[0] != shas[1]:
                        failures.append(f"cold: ledger not deterministic ({shas[0]} != {shas[1]})")
                    try:
                        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
                        try:
                            # The matched count catches a work_id/type swap that plain counts miss.
                            count, pending, matched = con.execute(
                                "SELECT (SELECT COUNT(*) FROM work_records), "
                                "(SELECT COUNT(*) FROM pending_translation), "
                                "(SELECT COUNT(*) FROM pending_translation p "
                                "JOIN work_records w USING (record_hash) "
                                "WHERE p.work_id = w.work_id AND p.type = w.type)").fetchone()
                        finally:
                            con.close()
                        if count != COLD_EXPECTED_RECORDS:
                            failures.append(f"cold: fixture contains {count} work records, "
                                            f"expected {COLD_EXPECTED_RECORDS}")
                        if pending != COLD_EXPECTED_RECORDS:
                            failures.append(f"cold: fixture has {pending} records awaiting translation, "
                                            f"expected {COLD_EXPECTED_RECORDS}")
                        if matched != COLD_EXPECTED_RECORDS:
                            failures.append(f"cold: {matched} pending markers match their work record's "
                                            f"work_id and type, expected {COLD_EXPECTED_RECORDS}")
                    except sqlite3.Error as error:
                        failures.append(f"cold: populated ledger unavailable ({error})")

                if sc == "ledger":
                    seeded_ledger_shape = fixtures.ledger_shape(env["HOME"])
                    # Warming through a real session creates its current work record.
                    # One app-created work record plus one real observation used
                    # to prove the producer's next claim revision.
                    smoke_shape = {"work_records": int(os.environ["KIMCHI_PERF_LEDGER_RECORDS"]) + 2,
                                   "journals": 2}
                    for key, value in smoke_shape.items():
                        if seeded_ledger_shape.get(key) != value:
                            failures.append(f"ledger seed {key}: expected {value}, got {seeded_ledger_shape.get(key)}")
                    native = json.loads(env["KIMCHI_PERF_WARM"]).get("health", {}).get("native", {})
                    if native.get("events_written", 0) < 6:
                        failures.append("warm-up did not create request-linked claim history")
                    if seeded_ledger_shape.get("outbox_events", 0) < native.get("events_written", 0):
                        failures.append("warmed outbox count does not include native linked history")
                    if seeded_ledger_shape.get("outbox_pending", 0) <= 0:
                        failures.append("warmed outbox lacks retained pending history")
                    if native.get("claims_verified", 0) < 3:
                        failures.append("warm-up did not verify distributed request claims")
                    if not fixtures.ledger_projection_health(env["HOME"]).get("ready"):
                        failures.append("ledger warm-up did not establish real steady-state projections")
                    if not fixtures.ledger_pricing_health(env["HOME"]).get("ready"):
                        failures.append("ledger warm-up did not publish priced billing evidence")
                    pristine_home = os.path.join(root, "pristine-warm")
                    fixtures.remap_warm_home(env["HOME"], pristine_home)
                    partial_home = os.path.join(root, "partial-home")
                    fixtures.remap_warm_home(env["HOME"], partial_home)
                    partial = subprocess.Popen([fixtures.require_bun(), os.path.join(os.path.dirname(__file__), "warm-billing.ts"),
                                                os.path.join(partial_home, ".config", "kimchi", "harness"),
                                                "--partial-history"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                               stdin=subprocess.DEVNULL, text=True, start_new_session=True,
                                               env=env)
                    try:
                        code = reap_process_tree(partial, 120)
                        detail = partial.stderr.read()
                        if code == 0:
                            failures.append("partial fresh request history was accepted")
                        elif "Expected " not in detail:
                            failures.append(f"partial-history rejection did not explain the missing requests: {detail[-600:]}")
                    finally:
                        if partial.poll() is None:
                            reap_process_tree(partial, 0)
                        partial.stdout.close()
                        partial.stderr.close()
                    shutil.rmtree(partial_home, ignore_errors=True)
                    corrupt = os.path.join(root, "incomplete-warm")
                    fixtures.remap_warm_home(env["HOME"], corrupt)
                    with sqlite3.connect(os.path.join(
                            corrupt, ".config", "kimchi", "harness", "pr-cost-reporting", "ledger.db")) as con:
                        con.execute("DELETE FROM work_projection_head")
                        con.commit()
                    try:
                        fixtures.validate_warm_home(corrupt)
                        failures.append("incomplete warmed projections were accepted")
                    except ValueError:
                        pass
                    shutil.rmtree(corrupt, ignore_errors=True)
                    summary_path = os.path.join(env["HOME"], ".config", "kimchi", "harness", "warm-summary.json")
                    summary = json.load(open(summary_path))
                    first_account = next(iter(summary["expected_by_account"]))
                    summary["expected_by_account"][first_account]["pending"] += 1
                    with open(summary_path, "w") as handle:
                        json.dump(summary, handle)
                    try:
                        fixtures.validate_warm_home(env["HOME"])
                        failures.append("tampered per-account expected history was accepted")
                    except ValueError as error:
                        if "warmed account shape" not in str(error):
                            failures.append(f"wrong expected-account diagnosis: {error}")
                    summary_path = os.path.join(env["HOME"], ".config", "kimchi", "harness", "warm-summary.json")
                    os.rename(summary_path, summary_path + ".valid")
                    try:
                        fixtures.validate_warm_home(env["HOME"])
                        failures.append("a warm home without native history summary was accepted")
                    except ValueError:
                        pass
                    os.rename(summary_path + ".valid", summary_path)
                    for sql, expected_fragment in (("DELETE FROM outbox_events", "outbox_events"),
                                                   ("DELETE FROM work_records WHERE rowid = (SELECT rowid FROM work_records WHERE type = 'request' LIMIT 1)",
                                                    "expected_requests")):
                        with sqlite3.connect(os.path.join(env["HOME"], ".config", "kimchi", "harness",
                                                            "pr-cost-reporting", "ledger.db")) as con:
                            con.execute(sql)
                            con.commit()
                        try:
                            fixtures.validate_warm_home(env["HOME"])
                            failures.append(f"corrupt native history was accepted: {expected_fragment}")
                        except ValueError as error:
                            if expected_fragment not in str(error):
                                failures.append(f"wrong corruption diagnosis for {expected_fragment}: {error}")
                    # All destructive admission and shape checks run only on copies.
                    # Start the measured smoke scenario from the pristine warm state.
                    fixtures.remap_warm_home(os.path.join(root, "pristine-warm"), env["HOME"])
                if not check_version(binary, env, cwd):
                    failures.append(f"{sc}: binary reports no version")
                    continue
                if sc == "cold":
                    r = run_cold(binary, env, cwd, state)
                elif sc in ("session", "skills"):
                    r = run_session(binary, env, cwd, state, idle_s=1 if sc == "skills" else 10, scenario=sc)
                elif sc == "resume":
                    r = run_resume(binary, env, cwd, state)
                elif sc == "ledger":
                    os.environ.pop("KIMCHI_PERF_LEDGER_RECORDS", None)
                    r = run_ledger(binary, env, cwd, state, total_s=30)
                elif sc == "ledger_work":
                    os.environ.pop("KIMCHI_PERF_LEDGER_RECORDS", None)
                    r = run_ledger_work(binary, env, cwd, state, batches=2, batch_limit_s=60)
                else:
                    sp = os.path.join(rep_root, "home", ".config", "kimchi", "harness", "pr-cost-reporting", "state.json")
                    state_before = open(sp, "rb").read() if os.path.exists(sp) else None
                    routes_before, _ = state.snapshot()
                    # healthy idle: uploads acknowledged; a short window is enough
                    # to prove the queue drains. Gated idle keeps its phases.
                    state.accept_uploads = sc == "idle_healthy"
                    r = (run_idle(binary, env, cwd, state, 20, stuck_s=0) if sc == "idle_healthy"
                         else run_idle(binary, env, cwd, state, idle_s, stuck_s=0))
                    state.accept_uploads = False
                if not r.get("ok", False):
                    failures.append(f"{sc}: {r.get('error')}\n{r.get('screen_tail', '')[-1200:]}")
                # new advisory fields must be present in every green record
                if r.get("ok", False):
                    if "home_bytes" not in r:
                        failures.append(f"{sc}: record lacks home_bytes")
                    if sc in ("session", "skills") and "startup" not in r:
                        failures.append(f"{sc}: record lacks startup")
                    if sc == "skills":
                        if r.get("skill_count") != SKILL_COUNT:
                            failures.append(f"skills: runtime inventory was {r.get('skill_count')}, expected {SKILL_COUNT}")
                        if "think_instr" in r:
                            failures.append("skills: unexpected thinking turn")
                        if r.get("submit_timing") and len(r.get("submit_echo_ms", [])) != 1:
                            failures.append(f"skills: expected one prompt, got {r.get('submit_echo_ms')}")
                    if sc in ("idle", "idle_healthy") and "window_s" not in r:
                        failures.append(f"{sc}: record lacks window_s")
                if sc == "cold":
                    if not r.get("keylat_ms"):
                        failures.append("cold: no echo samples recorded")
                    if r.get("upload_attempts", 0) < 1:
                        failures.append("cold: no snapshot upload reached the server")
                    if r.get("ok", False):
                        for field in ("keylat_max_ms", "first_upload_s", "counter"):
                            if field not in r:
                                failures.append(f"cold: record lacks {field}")

                if sc == "ledger_work":
                    batches = r.get("batches") or []
                    if len(batches) != 2:
                        failures.append(f"ledger_work: expected 2 batches, got {len(batches)}")
                    elif any(b.get("outcome") != "completed" for b in batches):
                        failures.append("ledger_work: a batch did not end at a completed reconcile pass")
                    elif any(not (b.get("instr") or b.get("cycles") or b.get("cpu_ms")
                                  or b.get("desc_instr") or b.get("desc_cycles") or b.get("desc_cpu_ms"))
                             for b in batches):
                        failures.append("ledger_work: batch lacks the work counter")
                    if not r.get("passes"):
                        failures.append("ledger_work: pass outcomes were not observed")
                    if r.get("batch_end") != "completed-pass":
                        failures.append(f"ledger_work: batch_end was {r.get('batch_end')!r}, expected 'completed-pass'")
                    if not r.get("counter"):
                        failures.append("ledger_work: record lacks a work-counter tier")
                    # The import-visible fallback: without pass outcomes (pre-v1.65
                    # products) the batch must still end, at the import boundary.
                    with no_pass_outcomes():
                        fallback = run_ledger_work(binary, env, cwd, state, batches=1, batch_limit_s=60)
                    fb = fallback.get("batches") or []
                    if not fallback.get("ok") or fallback.get("batch_end") != "import-visible":
                        failures.append(f"ledger_work fallback: ok={fallback.get('ok')} "
                                        f"batch_end={fallback.get('batch_end')!r} error={fallback.get('error')}")
                    elif len(fb) != 1 or fb[0].get("outcome") != "completed":
                        failures.append("ledger_work fallback: the batch did not end at the import")
                    elif not (fb[0].get("instr") or fb[0].get("desc_instr")):
                        failures.append("ledger_work fallback: batch lacks the work counter")
                    elif fallback.get("passes") is not None:
                        failures.append("ledger_work fallback: pass outcomes observed without a status file")
                if sc == "ledger":
                    if "ledger_indexes" not in r:
                        failures.append("ledger: record lacks ledger_indexes")
                    else:
                        required = {"work_records_imported", "outbox_pending_cover", "outbox_batches_by_account"}
                        if not required.issubset(set(r["ledger_indexes"] or [])):
                            failures.append("ledger: additive indexes did not engage")
                    if "passes" not in r:
                        failures.append("ledger: record lacks passes")
                    elif not r["passes"]:
                        failures.append("ledger: pass outcomes were not observed")
                    elif any(p.get("outcome") not in PASS_OUTCOMES for p in r["passes"]):
                        failures.append("ledger: pass outcome outside {completed,failed,canceled}")
                    elif sum(r.get(f"passes_{o}") or 0 for o in PASS_OUTCOMES) != len(r["passes"]):
                        failures.append("ledger: pass summary counts do not match the observed passes")
                    if "reconcile_log" not in r:
                        failures.append("ledger: record lacks reconcile_log")
                    if "keylat_p95_ms" not in r:
                        failures.append("ledger: no keystroke samples parsed")
                    if not r.get("appended", 0):
                        failures.append("ledger: live journal appender did not engage")
                    shape = r.get("ledger_shape") or {}
                    if not shape.get("outbox_pending"):
                        failures.append("ledger: retained outbox history drained unexpectedly")
                # engagement: the aged reporting queue must actually run — its
                # state file is rewritten (upload-refusal backoff) when the pass
                # engages. Compare against the state captured BEFORE the retire
                # step: retirement itself rewrites state.json, so post-run
                # content can no longer prove engagement.
                if sc == "idle" and state_before is not None:
                    sp = os.path.join(rep_root, "home", ".config", "kimchi", "harness", "pr-cost-reporting", "state.json")
                    after = open(sp, "rb").read() if os.path.exists(sp) else None
                    engaged = r.get("state_at_retire")
                    unchanged = (engaged == hashlib.sha256(state_before).hexdigest()) if engaged is not None else (after == state_before)
                    if unchanged:
                        failures.append("idle: reporting queue never engaged before retire (state.json unchanged; fixture drift?)")
                    # forbidden regime: the worker passes the account check, so a
                    # snapshot upload must have reached the server (and been refused)
                    routes_after, _ = state.snapshot()
                    if snapshot_uploads(routes_after) - snapshot_uploads(routes_before) < 1:
                        failures.append("idle: no snapshot upload reached the server "
                                        "(worker never passed the account check?)")
                if sc == "idle_healthy":
                    if r.get("uploads_accepted", 0) < 1:
                        failures.append("idle_healthy: no upload accepted (queue did not drain?)")
        finally:
            srv.shutdown()
            srv.server_close()
        print(f"session sha {hashes[0][:16]}  ledger sha {ledger[:16]}")
        if failures:
            raise SystemExit("SELFCHECK FAILED:\n- " + "\n- ".join(failures))
        print("selfcheck OK: fixtures deterministic, validators green, scenarios green")
    finally:
        shutil.rmtree(root, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True, help="kimchi binary (dist/bin/kimchi or a release tree's bin/kimchi)")
    ap.add_argument("--scenario", choices=["cold", "session", "skills", "resume", "idle", "ledger", "ledger_work", *IDLE_VARIANTS, *BIGTOOLS_VARIANTS])
    ap.add_argument("--selfcheck", action="store_true",
                    help="verify the harness: fixture determinism, product validators, one smoke rep per scenario")
    ap.add_argument("--out", default=None)
    ap.add_argument("--workroot", default=None)
    ap.add_argument("--reps", type=int, default=1)
    ap.add_argument("--idle", type=float, default=90.0, help="idle scenario window (s; whole 30s pass periods)")
    ap.add_argument("--stuck", type=float, default=60.0, help="idle stuck-queue phase window (s; 0 disables the phase)")
    ap.add_argument("--session-mb", type=int, default=8,
                    help="resume fixture session size in MB (8 for local, 31 in CI)")
    ap.add_argument("--expect-version", default=None,
                    help="refuse to measure unless the binary self-reports this version (CI passes the built tree's)")
    args = ap.parse_args()
    args.binary = os.path.abspath(args.binary)

    # Let SIGTERM (job timeout, cancel) unwind through the finally blocks so
    # the measured process tree is killed and the workroot removed. Re-arm the
    # default disposition first: a second SIGTERM arriving mid-cleanup (e.g.
    # while cg.close() drains strays) must kill outright, not re-enter the
    # handler and abort the teardown halfway.
    def _sigterm(*_):
        signal.signal(signal.SIGTERM, signal.SIG_DFL)
        sys.exit(1)
    enable_child_subreaper()
    signal.signal(signal.SIGTERM, _sigterm)

    if args.selfcheck:
        selfcheck(args.binary)
        return
    if not args.scenario or not args.out:
        raise SystemExit("--scenario and --out are required (or use --selfcheck)")

    srv, state, base = fakellm.start()
    # Healthy idle: the platform acknowledges uploads, so the aged queue drains.
    # Every lane runs the default "forbidden" upload regime (key verifies,
    # uploads get 403); session/resume never reach the upload routes either way.
    state.accept_uploads = args.scenario in ("idle_healthy", "ledger", "ledger_work")
    state.upload_failure = "forbidden"
    git_version = subprocess.run(["git", "--version"], capture_output=True, text=True).stdout.strip()
    root = os.path.realpath(args.workroot or tempfile.mkdtemp(prefix="kperf-"))
    os.makedirs(root, exist_ok=True)
    print(f"workroot {root}", flush=True)
    versions = set()
    host = host_info()
    try:
        with open(args.out, "a") as out:
            for rep in range(args.reps):
                rep_root = os.path.join(root, f"rep{rep}")
                shutil.rmtree(rep_root, ignore_errors=True)
                os.makedirs(rep_root)
                env, cwd = prepare(rep_root, args.scenario, base, args.session_mb, binary=args.binary)
                version = check_version(args.binary, env, cwd)
                if not version:
                    raise SystemExit("binary reports no version; refusing to benchmark")
                if args.expect_version and version != args.expect_version:
                    raise SystemExit(f"binary reports version {version!r}, expected {args.expect_version!r}; "
                                     "refusing to benchmark (stale re-exec?)")
                versions.add(version)
                if args.scenario == "cold":
                    r = run_cold(args.binary, env, cwd, state)
                elif args.scenario in ("session", "skills"):
                    r = run_session(args.binary, env, cwd, state,
                                    idle_s=1 if args.scenario == "skills" else 10, scenario=args.scenario)
                elif args.scenario == "resume":
                    r = run_resume(args.binary, env, cwd, state)
                elif args.scenario in BIGTOOLS_VARIANTS:
                    r = run_bigtools(args.binary, env, cwd, state)
                elif args.scenario in IDLE_VARIANTS:
                    # one window, no stuck phase: there is no failing queue to retire
                    r = run_idle(args.binary, env, cwd, state, args.idle, stuck_s=0)
                elif args.scenario == "ledger":
                    r = run_ledger(args.binary, env, cwd, state)
                elif args.scenario == "ledger_work":
                    r = run_ledger_work(args.binary, env, cwd, state)
                else:
                    r = run_idle(args.binary, env, cwd, state, args.idle, stuck_s=args.stuck)
                r.update({"scenario": args.scenario, "rep": rep, "version": version, "git": git_version,
                          "host": host})
                out.write(json.dumps(r) + "\n")
                out.flush()
                total = r.get("total") or {}
                print(f"rep{rep} {args.scenario} ok={r.get('ok', False)} "
                      f"instr={total.get('instr', r.get('load', {}).get('instr', 0) or 0)} "
                      f"dw={total.get('disk_w', 0) / 1e6 if total.get('disk_w') else 0:.2f}MB "
                      f"{r.get('error', '')}", flush=True)
                if not r.get("ok", False):
                    raise SystemExit(f"scenario {args.scenario} rep {rep} failed: {r.get('error')}")
        if len(versions) > 1:
            raise SystemExit(f"binary reported different versions across reps: {sorted(versions)}")
    finally:
        srv.shutdown()
        srv.server_close()
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
