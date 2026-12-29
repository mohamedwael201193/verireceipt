#!/usr/bin/env bash
# PROOF for the window's own record (parent 11:17Z 2026-12-29). Run from the repo root.
#
# What this proves, and each case is the behaviour rather than the text of the script:
#   1. the library's four states: COMPLETE (0), FAILED (1), NO RECORD (2), HALF-RUN (3);
#   2. a child killed mid-window leaves HALF-RUN with the stage it had reached - the inverse case, which is the whole
#      reason the file exists: a window whose checks never ran must not look like a window that passed;
#   3. the script detaches, so the calling shell returning does not end the window, and the detached child still
#      writes the record;
#   4. deploy.sh is actually WIRED to the library - open, complete, failed and a stage before the trigger. A library
#      nobody calls is the harness-cannot-see-the-join defect again, so the call sites are asserted, not assumed.
set -u
cd "$(dirname "$0")/.." || exit 1
TMP=$(mktemp -d); export DEPLOY_STATUS_DIR="$TMP/windows"
. scripts/window-status.sh
fail=0
ok() { printf 'PASS  %s\n' "$1"; }
no() { printf 'FAIL  %s\n' "$1"; fail=$((fail+1)); }

# 1. the four states
window_open deadbeef cafebabe mid-epoch
out=$(window_read deadbeef); rc=$?
[ "$rc" = 3 ] && ok "an opened window with no COMPLETE reads HALF-RUN" || no "opened window read rc=$rc (want 3): $out"
case "$out" in HALF-RUN*) ok "HALF-RUN says so in words" ;; *) no "HALF-RUN wording: $out" ;; esac

window_stage deadbeef trigger
out=$(window_read deadbeef)
case "$out" in *trigger*) ok "HALF-RUN names the last stage it reached" ;; *) no "last stage missing: $out" ;; esac

window_complete deadbeef aaaabbbb
window_read deadbeef >/dev/null; rc=$?
[ "$rc" = 0 ] && ok "a completed window reads COMPLETE (rc 0)" || no "completed window rc=$rc (want 0)"

window_open deadbeef2 cafebabe mid-epoch
window_failed deadbeef2 "rolled back to cafebabe: /health did not serve the deployed sha"
window_read deadbeef2 >/dev/null; rc=$?
[ "$rc" = 1 ] && ok "a failed window reads FAILED (rc 1)" || no "failed window rc=$rc (want 1)"

window_read nosuchsha >/dev/null; rc=$?
[ "$rc" = 2 ] && ok "an unknown window reads NO RECORD (rc 2)" || no "unknown window rc=$rc (want 2)"

# 2. THE INVERSE CASE: a real child, killed, mid-window
( DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" setsid bash -c '. '"$PWD"'/scripts/window-status.sh; window_open killed0000 cafebabe mid-epoch; window_stage killed0000 trigger; window_stage killed0000 waiting-for-live; sleep 30' >/dev/null 2>&1 < /dev/null & echo $! > "$TMP/pid" )
sleep 2
KPID=$(cat "$TMP/pid")
pkill -9 -P "$KPID" 2>/dev/null; kill -9 "$KPID" 2>/dev/null
sleep 1
out=$(window_read killed0000); rc=$?
[ "$rc" = 3 ] && ok "a child killed mid-window leaves HALF-RUN" || no "killed child rc=$rc (want 3): $out"
case "$out" in *waiting-for-live*) ok "the killed window names the stage it died at" ;; *) no "killed window stage: $out" ;; esac

# 3. THE DETACH: the script returns immediately and the child keeps going
R=$(DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" DEPLOY_LOG="$TMP/detach.log" REPO=/tmp/no-such-repo-for-this-check \
    bash scripts/deploy.sh somebranch abc1234 2>&1)
case "$R" in *detaching*) ok "deploy.sh detaches instead of running in the caller's shell" ;; *) no "no detach line: $R" ;; esac
case "$R" in *"window pid"*) ok "the caller is told the pid and where to follow the window" ;; *) no "no pid line: $R" ;; esac
sleep 2
out=$(window_read abc1234); rc=$?
[ "$rc" = 3 ] && ok "the detached child wrote its own record, and it reads HALF-RUN because the checks did not run" || no "detached child rc=$rc (want 3): $out"

# 4. THE JOIN: deploy.sh calls the library, and calls it before the trigger
grep -q 'window_open "\$SHA"' scripts/deploy.sh && ok "deploy.sh opens a record" || no "deploy.sh never opens a record"
grep -q 'window_complete "\$SHA"' scripts/deploy.sh && ok "deploy.sh marks the window complete" || no "deploy.sh never marks a window complete"
grep -q 'window_failed "\$SHA"' scripts/deploy.sh && ok "deploy.sh records a failure with its reason" || no "deploy.sh never records a failure"
trig=$(grep -n 'window_stage "\$SHA" "trigger"' scripts/deploy.sh | cut -d: -f1)
open=$(grep -n 'window_open "\$SHA"' scripts/deploy.sh | cut -d: -f1)
if [ -n "$trig" ] && [ -n "$open" ] && [ "$open" -lt "$trig" ]; then ok "the record is opened before the trigger, so a window that dies at the swap is still recorded"; else no "record not opened before the trigger (open=$open trigger=$trig)"; fi
grep -q 'DEPLOY_SESSION:-' scripts/deploy.sh && ok "the detach is guarded against re-executing forever" || no "no re-exec guard"

rm -rf "$TMP"
echo
[ "$fail" = 0 ] && { echo "ALL WINDOW-RECORD CHECKS PASSED"; exit 0; }
echo "FAILURES: $fail"; exit 1
