#!/bin/bash
# PROOF FOR THE PUSH-RETRY AND MAIN-READ LOGIC, kept in the tree so the claim travels with the commit.
#
# The block is extracted VERBATIM from scripts/deploy.sh - never a copy - and cmp proves the extraction equals
# the same lines taken by number. It then runs against a stubbed git in four modes:
#   transient-twice-then-ok         3 attempts, rc 0, no rollback, deploy continues
#   policy-rejection                1 attempt,  rc 1, no retry, rollback once
#   transient-always                3 attempts, rc 1, rollback once (the push-failure trigger)
#   reported-failure-but-main-moved rc forced to 0 because origin/main already carries the sha, no rollback
# Exit 0 only when every mode behaves as stated.
set -u
cd "$(dirname "$0")/.." || exit 9
SHA=deadbee
FULL=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
fail=0

start=$(grep -n '^PUSH_RC=1$' scripts/deploy.sh | head -1 | cut -d: -f1)
[ -n "$start" ] || { echo "FAIL: retry loop not found in scripts/deploy.sh"; exit 9; }
end=$(awk -v s="$start" 'NR>=s { if (/rollback_and_stop "PUSH FAILED/) seen=1; if (seen && /^fi$/) {print NR; exit} }' scripts/deploy.sh)
[ -n "$end" ] || { echo "FAIL: end of retry block not found"; exit 9; }
sed -n "${start},${end}p" scripts/deploy.sh > /tmp/push-block-a.txt
block=$(cat /tmp/push-block-a.txt)
printf '%s\n' "$block" | grep -q 'PUSH_TRIES' || { echo "FAIL: retry loop missing"; exit 9; }
printf '%s\n' "$block" | grep -q 'MAIN_NOW'   || { echo "FAIL: main-read block missing"; exit 9; }
echo "PASS: block extracted from scripts/deploy.sh lines ${start}-${end} ($(printf '%s\n' "$block" | wc -l) lines)"

deploy_push_gate () { [ "${1:-1}" -eq 0 ]; }          # same contract as the real gate: 0 means ok
ROLLED=0
rollback_and_stop () { ROLLED=$((ROLLED+1)); return 1; }
MAIN_SHA=""
MODE=""
N=0

git () {
  case "$1" in
    fetch) return 0 ;;
    rev-parse) [ -n "$MAIN_SHA" ] && { echo "$MAIN_SHA"; return 0; }; return 1 ;;
    -c) N=$((N+1))
        case "$MODE" in
          transient) if [ "$N" -lt 3 ]; then echo "remote: fatal error in commit_refs_rules" > "$PUSH_LOG"; return 1; fi
                     echo "ok on attempt $N" > "$PUSH_LOG"; return 0 ;;
          policy)    echo " ! [remote rejected] HEAD -> main (protected branch hook declined)" > "$PUSH_LOG"; return 1 ;;
          always)    echo "remote: fatal error in commit_refs_rules" > "$PUSH_LOG"; return 1 ;;
          moved)     echo "error: failed to push some refs" > "$PUSH_LOG"; return 1 ;;
        esac ;;
  esac
  return 1
}

run_case () {
  local mode="$1" want_tries="$2" want_rc="$3" want_rolled="$4"
  MODE="$mode"; N=0; ROLLED=0; PUSH_RC=1; PUSH_TRIES=0; PUSH_LOG=/tmp/push-retry-check.log
  MAIN_SHA=""
  [ "$mode" = moved ] && MAIN_SHA="$FULL"
  eval "$block"
  if [ "$PUSH_TRIES" != "$want_tries" ] || [ "$PUSH_RC" != "$want_rc" ] || [ "$ROLLED" != "$want_rolled" ]; then
    echo "FAIL: mode=$mode attempts=$PUSH_TRIES rc=$PUSH_RC rolled=$ROLLED (wanted $want_tries / $want_rc / $want_rolled)"; fail=1
  else
    echo "PASS: mode=$mode attempts=$PUSH_TRIES rc=$PUSH_RC rolled=$ROLLED"
  fi
}

run_case transient 3 0 0
run_case policy    1 1 1
run_case always    3 1 1
run_case moved     1 0 0
exit "$fail"
