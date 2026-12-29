#!/usr/bin/env bash
# PROOF for the window's own record (parent 11:17Z 2026-12-29; findings 1-5 at 11:27Z). Run from the repo root.
#
# Each case is a behaviour, not the text of the script:
#   1. the four states: COMPLETE (0), FAILED (1), NO RECORD (2), HALF-RUN (3), RUNNING (4);
#   2. a child killed mid-window leaves HALF-RUN with the stage it reached - the inverse case, which is why the file
#      exists: a window whose checks never ran must not look like a window that passed;
#   3. a live process reads RUNNING, not HALF-RUN (finding 3);
#   4. a re-run of the same sha reads the NEW run, not the previous run's outcome (finding 4);
#   5. the script detaches, and the detached child writes the record;
#   6. the SHIPPED trap line records the script's own exit status, not the test's (finding 5);
#   7. the lock refuses a second window on the same sha while the first is alive (finding 2);
#   8. the SHIPPED final-gate lines, run in a subshell with the gate stubbed to fail, do not reach window_complete and
#      leave no COMPLETE in the record (finding 1). The line-order check that used to stand here asserted only that
#      COMPLETE came after the gate in the file: with the gate's `|| exit 1` mutated to `|| true` all 23 checks still
#      passed while the record said COMPLETE for a failed window. Order is not fatality, and the assertion now runs the
#      shipped lines rather than reading their positions;
#   9. deploy.sh is wired to the library, and opens its record before the trigger.
#
# WHAT THIS DOES NOT DO: it runs the shipped trap line and the shipped final-gate lines, not the whole deploy tail. The
# swap, the hard gate, the warm-up, the scored smoke, the verify table and the push are only exercised by a real window.
#
# AND THERE IS NO CI. The repo has no .github/workflows and nothing in the tree schedules anything, so test:live and
# test:window-record are the only triggers that exist in the repository. The one schedule that runs it is this agent's
# own nightly wake, which runs `npm run test:live` from a fresh detached worktree at origin/main; if that wake is
# deleted, nothing runs this and the header would be a claim rather than a fact.
set -u
cd "$(dirname "$0")/.." || exit 1
TMP=$(mktemp -d); export DEPLOY_STATUS_DIR="$TMP/windows"; mkdir -p "$DEPLOY_STATUS_DIR"
. scripts/window-status.sh
fail=0
ok() { printf 'PASS  %s\n' "$1"; }
no() { printf 'FAIL  %s\n' "$1"; fail=$((fail+1)); }

# 1. states, with a run whose process is gone
# A DEAD RUN, WRITTEN EXPLICITLY: an OPEN carries the writer's pid, and this test's own shell is alive, so a window
# opened here would correctly read RUNNING. The dead case is written with a pid that cannot exist.
printf 'OPEN %s run=r0 pid=999999 sha=deadbeef branch=b class=mid-epoch\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$(window_status_path deadbeef)"
out=$(window_read deadbeef); rc=$?
[ "$rc" = 3 ] && ok "an opened window whose process is gone reads HALF-RUN" || no "opened+dead rc=$rc (want 3): $out"
window_stage deadbeef trigger
case "$(window_read deadbeef)" in *trigger*) ok "HALF-RUN names the last stage it reached" ;; *) no "stage missing" ;; esac
window_complete deadbeef aaaabbbb
window_read deadbeef >/dev/null; rc=$?
[ "$rc" = 0 ] && ok "a completed window reads COMPLETE (rc 0)" || no "completed rc=$rc (want 0)"
window_open deadbeef2 cafebabe mid-epoch >/dev/null
window_failed deadbeef2 "rolled back to cafebabe"
window_read deadbeef2 >/dev/null; rc=$?
[ "$rc" = 1 ] && ok "a failed window reads FAILED (rc 1)" || no "failed rc=$rc (want 1)"
window_read nosuchsha >/dev/null; rc=$?
[ "$rc" = 2 ] && ok "an unknown window reads NO RECORD (rc 2)" || no "unknown rc=$rc (want 2)"

# 3. RUNNING is not HALF-RUN
( setsid bash -c 'sleep 25' >/dev/null 2>&1 < /dev/null & echo $! > "$TMP/livepid" )
sleep 1
LIVE=$(cat "$TMP/livepid")
printf 'OPEN %s run=r1 pid=%s sha=live0000 branch=b class=mid-epoch\nSTAGE %s trigger\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LIVE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$(window_status_path live0000)"
out=$(window_read live0000); rc=$?
[ "$rc" = 4 ] && ok "a live window reads RUNNING, not HALF-RUN (finding 3)" || no "live window rc=$rc (want 4): $out"
case "$out" in RUNNING*) ok "RUNNING says so in words" ;; *) no "RUNNING wording: $out" ;; esac

# 4. a re-run reads the new run
printf 'OPEN %s run=r1 pid=999999 sha=rerun000 branch=b class=mid-epoch\nFAILED %s rolled back\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$(window_status_path rerun000)"
printf 'OPEN %s run=r2 pid=%s sha=rerun000 branch=b class=mid-epoch\nSTAGE %s trigger\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LIVE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$(window_status_path rerun000)"
out=$(window_read rerun000); rc=$?
[ "$rc" = 4 ] && ok "a re-run reads the new run, not the previous FAILED (finding 4)" || no "re-run rc=$rc (want 4): $out"

# 2. the inverse case: a real child, killed
( DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" setsid bash -c '. '"$PWD"'/scripts/window-status.sh; window_open killed0000 cafebabe mid-epoch >/dev/null; window_stage killed0000 trigger; window_stage killed0000 waiting-for-live; sleep 30' >/dev/null 2>&1 < /dev/null & echo $! > "$TMP/pid" )
sleep 2
KPID=$(cat "$TMP/pid"); pkill -9 -P "$KPID" 2>/dev/null; kill -9 "$KPID" 2>/dev/null
RPID=$(sed -n 's/.* pid=\([0-9]*\).*/\1/p' "$(window_status_path killed0000)" | head -1)
[ -n "$RPID" ] && { kill -9 -"$RPID" 2>/dev/null; kill -9 "$RPID" 2>/dev/null; }; sleep 1
out=$(window_read killed0000); rc=$?
[ "$rc" = 3 ] && ok "a child killed mid-window leaves HALF-RUN" || no "killed child rc=$rc (want 3): $out"
case "$out" in *waiting-for-live*) ok "the killed window names the stage it died at" ;; *) no "killed stage: $out" ;; esac

# 6. the SHIPPED trap line records the script's own rc
TRAPLINE=$(grep -m1 "trap 'rc=\$?" scripts/deploy.sh | sed "s/^trap '//; s/' EXIT$//")
if [ -z "$TRAPLINE" ]; then no "could not find the shipped trap line"; else
  bash -c ". scripts/window-status.sh; SHA=tr0000; WINDOW_DONE=0; window_open tr0000 b mid-epoch >/dev/null; trap '$TRAPLINE' EXIT; exit 3" >/dev/null 2>&1
  out=$(window_read tr0000)
  case "$out" in *"rc=3"*) ok "the shipped trap records the script's rc=3, not the test's 0 (finding 5)" ;; *) no "trap rc wrong: $out" ;; esac
fi

# 7. the lock refuses a second window on the same sha
window_lock lock0000 >/dev/null 2>&1
out=$(window_lock lock0000 2>&1); rc=$?
[ "$rc" = 1 ] && ok "a second window on the same sha is refused while the first is alive (finding 2)" || no "lock rc=$rc (want 1): $out"
window_unlock lock0000
window_lock lock0000 >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && ok "the lock is released when its holder unlocks" || no "unlock rc=$rc"
window_unlock lock0000

# 8. THE SHIPPED GATE LINES, RUN. A failed final gate must not reach window_complete and must leave no COMPLETE.
SNIP=$(grep -A1 -m1 '^deploy_final_gate "\$MAIN_AFTER"' scripts/deploy.sh)
if [ -z "$SNIP" ]; then no "could not find the shipped final-gate lines"; else
  mkdir -p "$DEPLOY_STATUS_DIR"
  OUT=$(DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" bash -c '
    . scripts/window-status.sh
    SHA=gate0001
    window_open "$SHA" b mid-epoch >/dev/null
    deploy_final_gate(){ echo "STUBBED GATE FAILED"; return 1; }
    '"$SNIP"'
    echo "REACHED-END"
  ' 2>&1); rc=$?
  case "$OUT" in *REACHED-END*) no "a failed final gate ran on past its own exit (finding 1): $OUT" ;;
               *) [ "$rc" = 1 ] && ok "the shipped gate line stops the script when the final gate fails" || no "gate failure exit was $rc (want 1)" ;; esac
  if grep -q '^COMPLETE' "$(window_status_path gate0001)"; then no "a failed final gate still wrote COMPLETE into the record (finding 1)"; else ok "a failed final gate leaves no COMPLETE in the record (finding 1)"; fi
fi

# 5. the detach
R=$(DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" DEPLOY_LOG="$TMP/detach.log" REPO=/tmp/no-such-repo-for-this-check \
    bash scripts/deploy.sh somebranch abc1234 2>&1)
case "$R" in *detaching*) ok "deploy.sh detaches instead of running in the caller's shell" ;; *) no "no detach line: $R" ;; esac
RRC=$(DEPLOY_STATUS_DIR="$DEPLOY_STATUS_DIR" DEPLOY_LOG="$TMP/detach2.log" REPO=/tmp/no-such-repo-for-this-check \
      bash scripts/deploy.sh somebranch abc1234 >/dev/null 2>&1; echo $?)
case "$R" in *REFUSING*) ok "a detached child that dies at once is reported as a refusal, not as a window that started (finding 2)" ;; *) no "no refusal on a dead child: $R" ;; esac
[ "$RRC" = 1 ] && ok "and the caller's exit status is 1, so a misfired detach cannot look successful" || no "dead-child exit was $RRC (want 1)"
sleep 2
out=$(window_read abc1234); rc=$?
[ "$rc" = 3 ] && ok "the detached child wrote its own record, and it reads HALF-RUN because the checks did not run" || no "detached child rc=$rc (want 3): $out"

# 9. the join
grep -q 'window_open "\$SHA"' scripts/deploy.sh && ok "deploy.sh opens a record" || no "never opens a record"
grep -q 'window_failed "\$SHA"' scripts/deploy.sh && ok "deploy.sh records a failure with its reason" || no "never records a failure"
grep -q 'window_lock "\$SHA"' scripts/deploy.sh && ok "deploy.sh takes the lock" || no "no lock call site"
trig=$(grep -n 'window_stage "\$SHA" "trigger"' scripts/deploy.sh | cut -d: -f1)
openl=$(grep -n 'window_open "\$SHA"' scripts/deploy.sh | cut -d: -f1)
if [ -n "$trig" ] && [ -n "$openl" ] && [ "$openl" -lt "$trig" ]; then ok "the record is opened before the trigger, so a window that dies at the swap is still recorded"; else no "record not opened before the trigger (open=$openl trigger=$trig)"; fi
grep -q 'DEPLOY_SESSION:-' scripts/deploy.sh && ok "the detach is guarded against re-executing forever" || no "no re-exec guard"

pkill -9 -f 'sleep 25' 2>/dev/null
rm -rf "$TMP"
echo
[ "$fail" = 0 ] && { echo "ALL WINDOW-RECORD CHECKS PASSED"; exit 0; }
echo "FAILURES: $fail"; exit 1
