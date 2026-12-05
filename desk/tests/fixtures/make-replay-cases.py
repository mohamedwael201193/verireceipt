#!/usr/bin/env python3
"""Build the replay-script corruption cases used in the review of replay-paid-response.ts.

Usage, from the repository root:
    python3 make-replay-cases.py [output-dir]      # default /tmp/replay-cases

Each case is a full copy of desk/research-runs/msft-2025-10q with one mutation, so a
replay can be run against it without touching the tracked run folder:

    npx tsx desk/scripts/replay-paid-response.ts /tmp/replay-cases/c1-filing-count

Expected verdicts (measured against the script as delivered):
    c1 filing_count 3 -> 4                 HOLD  answer shape is consistent
    c2 authorization 10000 -> 30000        HOLD  receipt amount and payer match the signed authorization
    c3 minimum_count 3 -> 1, sha256 as-is  HOLD  plan hash matches plan.sha256
    c4 signal_hash replaced                green offline (documented: signal binding is online-only)
    c5 minimum_count 3 -> 1, sha256 re-cut green offline AND online: the gap this case exists for
    c6 receipt dated plan + 1h             HOLD  receipt was issued after the plan and inside its freshness bound
    c7 receipt dated in the future         HOLD  same check
    c8 receipt dated before the plan       HOLD  same check
"""
import base64
import datetime
import hashlib
import json
import os
import shutil
import sys

ROOT = os.getcwd()
SRC = os.path.join(ROOT, "desk", "research-runs", "msft-2025-10q")
OUT = sys.argv[1] if len(sys.argv) > 1 else "/tmp/replay-cases"


def fresh(name):
    d = os.path.join(OUT, name)
    shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(SRC, d)
    return d


def edit_body(d, fn):
    p = os.path.join(d, "paid-response.json")
    o = json.load(open(p))
    b = json.loads(o["body"])
    fn(b)
    o["body"] = json.dumps(b)
    json.dump(o, open(p, "w"), indent=2)


def plan_ms(d):
    p = json.load(open(os.path.join(d, "plan.json")))
    dt = datetime.datetime.strptime(p["created_at"], "%Y-%m-%dT%H:%M:%S.%fZ")
    return int(dt.replace(tzinfo=datetime.timezone.utc).timestamp() * 1000), p


def set_receipt_ts(d, ts_seconds):
    p = os.path.join(d, "paid-response.json")
    o = json.load(open(p))
    hdr = json.loads(base64.b64decode(o["receipt_header"]))
    hdr["timestamp"] = ts_seconds
    o["receipt_header"] = base64.b64encode(json.dumps(hdr).encode()).decode()
    json.dump(o, open(p, "w"), indent=2)


def main():
    os.makedirs(OUT, exist_ok=True)

    d = fresh("c1-filing-count")
    edit_body(d, lambda b: b["result"].__setitem__("filing_count", 4))

    d = fresh("c2-authorization-amount")
    p = os.path.join(d, "paid-response.json")
    o = json.load(open(p))
    o["authorization"]["value"] = 30000
    json.dump(o, open(p, "w"), indent=2)

    d = fresh("c3-plan-hash-stale")
    p = os.path.join(d, "plan.json")
    o = json.load(open(p))
    o["minimum_count"] = 1
    json.dump(o, open(p, "w"), indent=2)

    d = fresh("c4-signal-hash")
    edit_body(d, lambda b: b.__setitem__("signal_hash", "0x" + "ab" * 32))

    d = fresh("c5-plan-swap-recut-hash")
    ms, _ = plan_ms(d)
    p = os.path.join(d, "plan.json")
    o = json.load(open(p))
    o["minimum_count"] = 1
    json.dump(o, open(p, "w"), indent=2)
    # Re-cut the hash exactly as planHash does: sha256 of JSON.stringify(plan), key order kept.
    # Pure Python on purpose: this builder must not need a network, npx or tsx.
    with open(os.path.join(d, "plan.json")) as fh:
        rehashed = hashlib.sha256(json.dumps(json.load(fh), separators=(",", ":")).encode()).hexdigest()
    with open(os.path.join(d, "plan.sha256"), "w") as fh:
        fh.write(rehashed + "\n")

    d = fresh("c6-receipt-stale")
    ms, _ = plan_ms(d)
    set_receipt_ts(d, int((ms + 3600 * 1000) // 1000))

    d = fresh("c7-receipt-future")
    now = int(datetime.datetime.now(datetime.timezone.utc).timestamp())
    set_receipt_ts(d, now + 3600)

    d = fresh("c8-receipt-before-plan")
    ms, _ = plan_ms(d)
    set_receipt_ts(d, int(ms // 1000) - 60)

    print("built in", OUT)
    for name in sorted(os.listdir(OUT)):
        if os.path.isdir(os.path.join(OUT, name)):
            print("  ", name)


if __name__ == "__main__":
    main()
