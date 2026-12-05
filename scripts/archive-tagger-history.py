# Whole-history label pass, recall fix 8 (Owner decision: "yea do all that stuff. Build it all
# now."): label the whole history on the Claude plan, Haiku 5.5 at high, no paid API.
# It runs the deployed tagger's backfill invocation after invocation under the tagger's own lock
# and ends by itself when nothing is left. It is not a cron row and writes no config: it is started
# by hand on EC2, once per approved pass, and stops by itself. The log and status hold counts only.
#   nohup setsid /usr/local/bin/python3 -I /opt/secondbrain/scripts/archive-tagger-history.py \
#     > /tmp/sb-label-history.out 2>&1 < /dev/null &
#
# Each invocation stops after three hours of runs or at the 10:45 PM CT quiet hours; this driver
# then starts the next one, sleeping through the quiet hours (10:45 PM to 5:30 AM CT) and past a
# day's 15,000-item cap. Between invocations it waits 11 minutes so the 10-minute new-arrival
# cron takes one turn and fresh mail keeps getting labeled.
# Stop it gently: touch /tmp/sb-label-history.stop (read between invocations).
import datetime
import fcntl
import json
import os
import subprocess
import sys
import time
from zoneinfo import ZoneInfo

CT = ZoneInfo("America/Chicago")
UTC = datetime.timezone.utc
ROOT = "/opt/secondbrain"
DATA = "/opt/secondbrain/data"
LOG = "/opt/secondbrain-logs/archive-tagger-backfill.log"
STATUS = "/tmp/sb-label-history-status.json"
STOP = "/tmp/sb-label-history.stop"
SELF_LOCK = "/tmp/sb-label-history-driver.lock"
TAGGER_LOCK = "/tmp/secondbrain-archive-tagger.lock"
DAYS = "36525"
QUIET_FROM = 22 * 60 + 45
QUIET_UNTIL = 5 * 60 + 30
RESUME = (5, 31)
GAP_SECONDS = 11 * 60
LOCK_WAIT_SECONDS = 900
BUSY_WAIT = 5 * 60
FAIL_WAIT = 30 * 60
MAX_FAILS = 3
MAX_BUSY = 12
MAX_LOCK_WAITS = 8
DEADLINE = time.time() + 7 * 24 * 3600
COMMAND = ["flock", "-w", str(LOCK_WAIT_SECONDS), TAGGER_LOCK, "timeout", "--kill-after=30s", "200m",
           "env", "PYTHON=/usr/local/bin/python3", "SECONDBRAIN_ROOT=" + ROOT, "SECONDBRAIN_DATA_DIR=" + DATA,
           "/usr/bin/node", ROOT + "/scripts/archive-tagger.js", "--backfill-days", DAYS]
COUNTS = ["runs", "items", "rules", "model", "failed", "entries", "updates", "calls"]
TOKENS = ["input", "cached", "output", "processed", "cacheRead", "cacheCreation"]

state = {
    "pid": os.getpid(),
    "started": datetime.datetime.now(UTC).isoformat(timespec="seconds"),
    "phase": "starting",
    "invocations": 0,
    "totals": {name: 0 for name in COUNTS},
    "tokens": {name: 0 for name in TOKENS},
    "last": None,
    "waiting": None,
    "next": None,
    "ended": None,
    "why": None,
}


def iso_now():
    return datetime.datetime.now(UTC).isoformat(timespec="seconds")


def log(event, **fields):
    line = {"driver": event, "at": iso_now(), **fields}
    with open(LOG, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(line) + "\n")


def save(**changes):
    state.update(changes)
    tmp = STATUS + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(tmp, STATUS)


def finish(why):
    save(phase="ended", ended=iso_now(), why=why, next=None)
    log("end", why=why, invocations=state["invocations"], totals=state["totals"], waiting=state["waiting"])
    sys.exit(0)


def in_quiet(now_ct):
    minute = now_ct.hour * 60 + now_ct.minute
    return minute >= QUIET_FROM or minute < QUIET_UNTIL


def next_resume(now_ct):
    target = now_ct.replace(hour=RESUME[0], minute=RESUME[1], second=0, microsecond=0)
    if target <= now_ct:
        target = (now_ct + datetime.timedelta(days=1)).replace(hour=RESUME[0], minute=RESUME[1], second=0,
                                                               microsecond=0)
    return target


def nap_until(wake_utc, phase):
    """Sleeps in ten-minute steps so a stop file is seen within ten minutes."""
    save(phase=phase, next=wake_utc.isoformat(timespec="seconds"))
    while True:
        if os.path.exists(STOP):
            finish("stopped_by_file")
        left = (wake_utc - datetime.datetime.now(UTC)).total_seconds()
        if left <= 0:
            return
        time.sleep(min(left, 600))


def nap(seconds, phase):
    nap_until(datetime.datetime.now(UTC) + datetime.timedelta(seconds=seconds), phase)


def invoke():
    started = time.time()
    log("invocation_start", n=state["invocations"] + 1)
    with open(LOG, "a", encoding="utf-8") as errors:
        proc = subprocess.run(COMMAND, stdout=subprocess.PIPE, stderr=errors, stdin=subprocess.DEVNULL,
                              text=True)
    out = proc.stdout or ""
    totals = None
    for line in reversed(out.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                totals = json.loads(line)
                break
            except ValueError:
                continue
    return proc.returncode, totals, time.time() - started


def add(totals):
    for name in COUNTS:
        state["totals"][name] += int(totals.get(name) or 0)
    tokens = totals.get("tokens") or {}
    for name in TOKENS:
        state["tokens"][name] += int(tokens.get(name) or 0)


def main():
    lock = open(SELF_LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another label-history driver is running")
        return 1
    log("start", pid=os.getpid(), days=int(DAYS))
    fails = busy = lock_waits = 0
    while True:
        if os.path.exists(STOP):
            finish("stopped_by_file")
        if time.time() > DEADLINE:
            finish("deadline_7_days")
        now_ct = datetime.datetime.now(CT)
        if in_quiet(now_ct):
            nap_until(next_resume(now_ct).astimezone(UTC), "quiet_hours")
            continue
        save(phase="labeling", next=None)
        code, totals, seconds = invoke()
        state["invocations"] += 1
        if totals is None:
            if code == 1 and seconds >= LOCK_WAIT_SECONDS - 10:
                lock_waits += 1
                log("lock_wait", n=lock_waits)
                if lock_waits > MAX_LOCK_WAITS:
                    finish("tagger_lock_unavailable")
                nap(60, "waiting_for_lock")
                continue
            fails += 1
            log("no_totals", exit=code, seconds=int(seconds), fails=fails)
            if fails >= MAX_FAILS:
                finish("no_totals_3_times")
            nap(FAIL_WAIT, "backing_off")
            continue
        add(totals)
        outcome = totals.get("outcome")
        waiting = totals.get("waiting")
        items = int(totals.get("items") or 0)
        summary = {name: totals.get(name) for name in ["outcome", "runs", "items", "rules", "model", "failed",
                                                       "waiting"]}
        save(last=summary, waiting=waiting)
        log("invocation_end", exit=code, seconds=int(seconds), **summary)
        if outcome in ("ok", "answers_failed"):
            fails = busy = lock_waits = 0
            if waiting == 0:
                finish("done_nothing_waiting")
            if items == 0:
                finish("no_progress")
            nap(GAP_SECONDS, "gap_for_new_arrivals")
        elif outcome in ("quiet", "daily_cap"):
            fails = busy = 0
            nap_until(next_resume(datetime.datetime.now(CT)).astimezone(UTC),
                      "quiet_hours" if outcome == "quiet" else "daily_cap")
        elif outcome in ("archive_busy", "already_running"):
            busy += 1
            if busy > MAX_BUSY:
                finish(outcome + "_too_long")
            nap(BUSY_WAIT, outcome)
        else:
            fails += 1
            if fails >= MAX_FAILS:
                finish("failed_" + str(outcome))
            nap(FAIL_WAIT, "backing_off")


if __name__ == "__main__":
    sys.exit(main())
