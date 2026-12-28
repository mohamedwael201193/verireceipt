#!/bin/bash
# PROOF FOR THE PUSH-RETRY, MAIN-READ AND UNREADABLE-MAIN LOGIC, kept in the tree so the claim travels with the
# commit. The block is extracted VERBATIM from scripts/deploy.sh - never a copy - and the extraction is proved to be
# the same lines by number. It then runs against a stubbed git in five modes:
#   transient-twice-then-ok         3 attempts, rc 0, no rollback, deploy continues
#   policy-rejection                1 attempt,  rc 1, rollback once, reason says main was read and does not carry it
#   transient-always                3 attempts, rc 1, rollback once, same reason
#   reported-failure-but-main-moved rc forced to 0 because origin/main already carries the sha, no rollback
#   push-failed-and-fetch-failed    fetch exits non-zero and the ref is stale: rollback once and the reason says
#                                   whether main moved is UNKNOWN, never that it did not move
# Exit 0 only when every mode behaves as stated.
set -u
cd "$(dirname "$0")/.." || exit 9
SHA=deadbee
FULL=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
STALE=1111111111111111111111111111111111111111
fail=0

start=$(grep -n '^PUSH_RC=1$' scripts/deploy.sh | head -1 | cut -d: -f1)
[ -n "$start" ] || { echo "FAIL: retry loop not found in scripts/deploy.sh"; exit 9; }
end=$(awk -v s="$start" 'NR>=s { if (/rollback_and_stop "PUSH FAILED/) seen=1; if (seen && /^fi$/) {print NR; exit} }' scripts/deploy.sh)
[ -n "$end" ] || { echo "FAIL: end of retry block not found"; exit 9; }
sed -n "${start},${end}p" scripts/deploy.sh > /tmp/push-block-a.txt
block=$(cat /tmp/push-block-a.txt)
for needle in 'PUSH_TRIES' 'MAIN_NOW' 'FETCH_RC' 'PUSH_FAIL_WHY'; do
  printf '%s\n' "$block" | grep -q "$needle" || { echo "FAIL: $needle missing from the extracted block"; exit 9; }
done
echo "PASS: block extracted from scripts/deploy.sh lines ${start}-${end} ($(printf '%s\n' "$block" | wc -l) lines)"

deploy_push_gate () { [ "${1:-1}" -eq 0 ]; }
ROLLED=0; ROLLED_REASON=""
rollback_and_stop () { ROLLED=$((ROLLED+1)); ROLLED_REASON="$1"; return 1; }
MAIN_SHA=""; FETCH_FAIL=0; MODE=""; N=0

git () {
  case "$1" in
    fetch) [ "$FETCH_FAIL" -eq 0 ] && return 0 || return 1 ;;
    rev-parse) [ -n "$MAIN_SHA" ] && { echo "$MAIN_SHA"; return 0; }; return 1 ;;
    -c) N=$((N+1))
        case "$MODE" in
          transient) if [ "$N" -lt 3 ]; then echo "remote: fatal error in commit_refs_rules" > "$PUSH_LOG"; return 1; fi
                     echo "ok on attempt $N" > "$PUSH_LOG"; return 0 ;;
          policy)    echo " ! [remote rejected] HEAD -> main (protected branch hook declined GH006)" > "$PUSH_LOG"; return 1 ;;
          always)    echo "remote: fatal error in commit_refs_rules" > "$PUSH_LOG"; return 1 ;;
          moved)     echo "error: failed to push some refs" > "$PUSH_LOG"; return 1 ;;
          unreadable) echo " ! [remote rejected] HEAD -> main (GH006)" > "$PUSH_LOG"; return 1 ;;
        esac ;;
  esac
  return 1
}

run_case () {
  local mode="$1" want_tries="$2" want_rc="$3" want_rolled="$4" want_reason="$5"
  MODE="$mode"; N=0; ROLLED=0; ROLLED_REASON=""; PUSH_RC=1; PUSH_TRIES=0; PUSH_LOG=/tmp/push-retry-check.log
  MAIN_SHA="$STALE"; FETCH_FAIL=0
  case "$mode" in
    moved) MAIN_SHA="$FULL" ;;
    unreadable) FETCH_FAIL=1 ;;
  esac
  eval "$block"
  local bad=0
  [ "$PUSH_TRIES" = "$want_tries" ] || bad=1
  [ "$PUSH_RC" = "$want_rc" ] || bad=1
  [ "$ROLLED" = "$want_rolled" ] || bad=1
  if [ -n "$want_reason" ]; then
    printf '%s' "$ROLLED_REASON" | grep -q "$want_reason" || bad=1
  fi
  if [ "$bad" -eq 1 ]; then
    echo "FAIL: mode=$mode attempts=$PUSH_TRIES rc=$PUSH_RC rolled=$ROLLED reason='${ROLLED_REASON}'"
    echo "      wanted $want_tries / $want_rc / $want_rolled / '${want_reason}'"; fail=1
  else
    echo "PASS: mode=$mode attempts=$PUSH_TRIES rc=$PUSH_RC rolled=$ROLLED"
  fi
}

# ---- the closing sentence is EXECUTED, not stubbed ------------------------------------------------
# A stubbed rollback_and_stop cannot prove what it prints, which is how "MAIN WAS NOT MOVED" survived three passes
# while the line above it said the state was unknown. The function is extracted and run here with a stubbed curl.
RB=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
fn_start=$(grep -n '^rollback_and_stop() {' scripts/deploy.sh | cut -d: -f1)
[ -n "$fn_start" ] || { echo "FAIL: rollback_and_stop not found"; exit 9; }
fn_end=$(awk -v s="$fn_start" 'NR>=s && /^}$/ {print NR; exit}' scripts/deploy.sh)
[ -n "$fn_end" ] || { echo "FAIL: end of rollback_and_stop not found"; exit 9; }
rollback_fn=$(sed -n "${fn_start},${fn_end}p" scripts/deploy.sh)
printf '%s\n' "$rollback_fn" | grep -q 'main_state' || { echo "FAIL: rollback_and_stop does not take a main state"; exit 9; }
echo "PASS: rollback_and_stop extracted from scripts/deploy.sh lines ${fn_start}-${fn_end}"

run_rollback_case () {
  local label="$1" want="$2" forbid="$3" health="$4"; shift 4
  local out
  out=$(
    ROLLBACK_SHA="$RB"; SVC=stub; CURLRC=/dev/null
    curl () { if printf '%s' "$*" | grep -q '/deploys'; then echo '{"id":"dep-stub"}'; else printf '{"git_sha":"%s"}' "$health"; fi; }
    sleep () { :; }
    eval "$rollback_fn"
    rollback_and_stop "$@"
  ) 2>&1
  local ok=1
  printf '%s' "$out" | grep -q "$want" || ok=0
  if [ -n "$forbid" ] && printf '%s' "$out" | grep -q "$forbid"; then ok=0; fi
  if [ "$ok" -eq 1 ]; then
    echo "PASS: rollback closing line [$label]"
  else
    echo "FAIL: rollback closing line [$label] -> $out"; fail=1
  fi
}

run_rollback_case hard-gate-default "MAIN WAS NOT MOVED" "" "$RB" "HARD FAILURE: test"
run_rollback_case push-unknown "MAIN STATE UNKNOWN" "MAIN WAS NOT MOVED" "$RB" "push failed" "MAIN STATE UNKNOWN: a human must reconcile main against $FULL"
run_rollback_case rollback-unverified "ROLLBACK DID NOT VERIFY" "" "ffffffffffffffffffffffffffffffffffffffff" "push failed" "MAIN WAS NOT MOVED"

run_case transient  3 0 0 ''
run_case policy     1 1 1 'main was read and does not carry'
run_case always     3 1 1 'main was read and does not carry'
run_case moved      1 0 0 ''
run_case unreadable 1 1 1 'UNKNOWN'
exit "$fail"
