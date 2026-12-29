#!/usr/bin/env bash
# One-shot deploy for the verireceipt Render service. Run ONLY in the last quarter hour BEFORE an
# epoch boundary (:42:25Z every three hours), one change per window. Never just after a boundary:
# the pool's asks arrive within about eighty seconds of an epoch opening (WCT 191 was scored 79s
# after the boundary), so a post-boundary deploy serves part of the new epoch on the old code and
# leaves that epoch unattributable. Deploying before the boundary means the new process is already
# serving when the next epoch's asks arrive, and it does not split the epoch you are leaving, whose
# rows were written in its own first eighty seconds.
#
#
# STANDING RULE (parent, 07:42Z 2026-12-15) - NEVER REWRITE OR FORCE-PUSH COMMIT 30780ba.
# The platform verifies a SHA-256 of the miner YAML. The registered node record for registration
# 6220 pins yaml_url to
#   raw.githubusercontent.com/mohamedwael201193/verireceipt/30780baf2526d4b1f74583d3e804a2f50019e072/miner.yaml
# with yaml_hash c334c69c... A mismatch lands the miner in the node's rejected vocabulary.
# Our exposure today is nil only because those bytes are immutable: the reviewer fetched the pinned
# URL and hashed it to exactly the registered value. Rewriting history (rebase, amend, force-push,
# "cleaning up" an old commit) breaks a live registration. Do not rebase or force-push anything that
# would change 30780ba or any ancestor of the registered YAML URL.
#
#   deploy.sh <branch> <short-sha>
#
# <short-sha> is the SEVEN-character form (`git rev-parse --short=7 HEAD`), because that is what the script compares
# against. Passing the eight-character abbreviation is refused as a mismatch, correctly but unhelpfully: it costs a
# fire if you find out at the boundary. Also: WINDOW_CLASS=pre-edge|mid-epoch declares the class (default pre-edge).
#
# Asks Render to deploy exactly that commit from the branch it is pushed on, waits for live, runs a HARD gate, then
# runs the full verify table, then fast-forwards main to the verified sha. MAIN IS NEVER AHEAD OF WHAT IS SERVING.
set -u
# A pipeline's status is its first failing command's (main 23 Dec 17:51Z): `push | tail -2` reported tail's
# status, so a rejected push stopped nothing.
set -o pipefail
BRANCH=${1:?branch}
SHA=${2:?short sha}
# THE RUNNING FILE MUST BE THE REPO'S SCRIPT (reviewer 24 Dec). Content is pinned already - HEAD must equal the
# sha, and the gate file is checked clean against HEAD - but nothing verified the version of the SCRIPT doing the
# verifying. An 18 December deploy.sh runs its own checks, and a check missing from that older file simply does not
# run: the stale-clone case, an 18 December script carrying none of the four gates, would pass everything it checks.
SELF=$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")
# THE WINDOW'S OWN RECORD (parent 11:17Z 2026-12-29). A window that half-runs must be identifiable as half-run from a
# file rather than from a person remembering. Sourced from the repo so the reader and the writer are one file.
. "$(cd "$(dirname "$0")" && pwd -P)/window-status.sh" || { echo "REFUSING: scripts/window-status.sh is missing, so this window could leave no record of whether its checks ran."; exit 1; }
# REPO HAS NO DEFAULT (reviewer 24 Dec). It used to fall back to /tmp/vr/wtAns, a scratch worktree, and `cd "$REPO"`
# ran before anything was checked, so a window launched without REPO silently operated in whatever worktree sat there.
REPO=${REPO:?REPO must be set; a deploy must name the repo it runs from}
# OUTLIVE THE CALLING SHELL (parent 11:17Z 2026-12-29). This script was terminated by the sandbox at its wait-for-live
# step on 29 Dec, immediately after it had triggered the deploy: the build went live and every check after the trigger
# - warm-up, hard gate, scored smoke, verify table, main fast-forward - simply did not run, and only a human noticing
# made the window sound. The fix is to own a session, so the swap and the checks are one unit that either finishes or
# leaves a HALF-RUN record. The caller gets its prompt back immediately and polls the status file.
if [ "${DEPLOY_SESSION:-}" != "1" ]; then
  DEPLOY_LOG=${DEPLOY_LOG:-/tmp/deploy-$(date -u +%Y%m%dT%H%M%SZ)-${SHA}.log}
  echo "== detaching: this window continues under its own session, log ${DEPLOY_LOG}"
  echo "== status: $(window_status_path "$SHA")"
  # A MISFIRED DETACH MUST NOT LOOK LIKE A SUCCESSFUL ONE (finding 2): the child is checked alive before the pid is
  # announced, and the caller's exit code says whether the window actually started.
  DEPLOY_SESSION=1 setsid nohup "$SELF" "$@" >> "$DEPLOY_LOG" 2>&1 < /dev/null &
  WPID=$!
  sleep 1
  if kill -0 "$WPID" 2>/dev/null; then
    echo "== window pid ${WPID} is running - follow it with scripts/window-status.sh ${SHA}"
    exit 0
  fi
  echo "REFUSING: the detached window exited within a second of starting; its log is ${DEPLOY_LOG} and it deployed nothing further."
  exit 1
fi
window_lock "$SHA" || exit 1
window_open "$SHA" "$BRANCH" "${WINDOW_CLASS:-pre-edge}" >/dev/null
# A window that exits without reaching COMPLETE leaves the last stage as its epitaph; window_read calls that HALF-RUN.
WINDOW_DONE=0
# THE EPITAPH'S rc IS THE SCRIPT'S, NOT THE TEST'S (reviewer 11:27Z 2026-12-29). `if ...; then ... $?` reads the
# status of the test, which is always 0, so a script exiting 3 recorded "rc=0". Captured first, then tested.
trap 'rc=$?; window_unlock "$SHA"; if [ "$WINDOW_DONE" = "0" ]; then window_stage "$SHA" "exited-without-complete rc=$rc"; fi' EXIT
SVC=srv-dbvu6tqjnfac738f20k0
CURLRC=/tmp/.curlrc
VERIFY=${3:-/tmp/vr/verify.sh}
# ROLLBACK_SHA is read from the serving build at run time (parent 07:48Z 18 DEC); never a literal.
ROLLBACK_SHA=""

cd "$REPO" || exit 1
# THE SELF-CHECK (reviewer 24 Dec): refuse when the running file is not ${REPO}/scripts/deploy.sh, naming the path
# that actually ran. Both sides resolved with pwd -P so a symlinked repo path is not a false refusal.
REPO_REAL=$(pwd -P)
if [ "$SELF" != "${REPO_REAL}/scripts/deploy.sh" ]; then
  echo "REFUSING: this script is running from ${SELF}, which is not ${REPO_REAL}/scripts/deploy.sh. A deploy must run the repo's own reviewed script: an older copy elsewhere runs older checks and silently skips the ones it does not carry."
  exit 1
fi
echo "== repo: $REPO_REAL"
echo "== script: $SELF"
echo "== now $(date -u +%H:%M:%SZ)"
echo "== epoch clock"
EPOCH_JSON=$(curl -s -m 20 https://devnode.telegraphprotocol.com/api/epoch)
printf '%s' "$EPOCH_JSON" | head -c 200; echo
# EPOCH WINDOW (parent 07:48Z 18 DEC). A window timed against the wrong boundary is the one error that cannot be
# undone, so this refuses rather than trusting arithmetic - mine and the parent's have both been wrong tonight.
# Deploy inside the last quarter hour before a boundary. ALLOW_OUTSIDE_WINDOW=1 is the only override, and it says
# so in the output so the record shows the deploy was untimed or out of window on purpose.
LEFT=$(printf '%s' "$EPOCH_JSON" | jq -r '.time_until_next_epoch_seconds // empty' 2>/dev/null)
# Fail CLOSED on an unreadable clock and on a malformed one (reviewer 08:47Z): LEFT=abc used to skip the -gt test with
# a shell error and fall through to "window ok", which is a guard that fails open - the same class of defect as the
# rollback arm that could never pass.
if [ -z "$LEFT" ]; then
  case "${ALLOW_OUTSIDE_WINDOW:-0}" in
    1) echo "== WARNING: epoch clock unreadable and ALLOW_OUTSIDE_WINDOW=1; deploying untimed" ;;
    *) echo "REFUSING: the epoch clock could not be read, so the window cannot be timed. Set ALLOW_OUTSIDE_WINDOW=1 to override."; exit 1 ;;
  esac
elif ! printf '%s' "$LEFT" | grep -qE '^[0-9]+$'; then
  case "${ALLOW_OUTSIDE_WINDOW:-0}" in
    1) echo "== WARNING: non-numeric epoch clock ('$LEFT') and ALLOW_OUTSIDE_WINDOW=1" ;;
    *) echo "REFUSING: the epoch clock returned a non-numeric time_until_next_epoch_seconds ('$LEFT'). A guard that fails open on a malformed read is not a guard. Set ALLOW_OUTSIDE_WINDOW=1 to override."; exit 1 ;;
  esac
fi
# WINDOW CLASS (parent 12:19Z 20 DEC; comment corrected 24 Dec 19:26Z, prose only - the numbers are unchanged).
# The class is DECLARED by the operator and the gate VALIDATES the claim. It does not move the restart; it decides which
# rule is enforced, and a declaration the clock contradicts is refused:
#   pre-edge   a launch inside the last 900s before a boundary. It protects two things, neither of them proximity for
#              its own sake: the epoch being left is not split (its ask was spent in its first ~80s), and the new
#              process is serving when the NEXT epoch's asks arrive within ~80s of the opening, so that epoch is served
#              whole by one build and stays attributable to it.
#   mid-epoch  at least 1800s clear of BOTH edges. The floor is distance from the boundaries, where a restart can catch
#              the edge 502 that zeroes a scored row. 1800s is 22 times the ~80s ask-arrival window, so a mid-epoch
#              launch at +30 minutes does not meaningfully risk cutting an ask still owed to the current epoch.
# "Cannot affect scoring" was this comment's earlier gloss on mid-epoch and it was the wrong way round: what the class
# governs is WHEN the restart happens relative to the boundaries and to the next epoch's opening ask, not whether the
# change is scored. A change that must be live for a specific epoch belongs in pre-edge; a change that only has to be
# live eventually is safer mid-epoch, further from the one band where the edge 502 is known to bite.
# RESIDUAL, recorded rather than fixed: mid-epoch leaves an unusually late ask for the current epoch exposed, and
# "within 80s" is an observation from WCT 191, not a guarantee. That is why pre-edge exists, and it is not a reason to
# call mid-epoch unsafe.
# WINDOW_CLASS defaults to pre-edge because that is the rule every queued window uses; a mid-epoch deploy must say so
# out loud.
WINDOW_CLASS=${WINDOW_CLASS:-pre-edge}
# THE GATE MUST BE THE LANDED COPY, FROM MAIN (main 23 Dec 17:58Z). It used to be sourced from the script's own
# directory - whatever worktree happened to hold it - so the guard that decides whether a window is legal could be an
# unreviewed copy sitting in the branch being deployed. It now comes from origin/main, and nothing else may supply it.
git fetch -q origin || exit 1
GATE_SHA=$(git rev-parse --short=7 origin/main)
GATE_FILE="/tmp/vr/gate-${GATE_SHA}.sh"
mkdir -p /tmp/vr || exit 1
git show origin/main:scripts/deploy-gate.sh > "$GATE_FILE" || { echo "REFUSING: origin/main does not carry scripts/deploy-gate.sh; a gate that cannot be read is not a gate that passed."; exit 1; }
if [ ! -s "$GATE_FILE" ]; then echo "REFUSING: the gate written from origin/main is empty."; exit 1; fi
. "$GATE_FILE"
echo "== gate sourced from origin/main (${GATE_SHA}) -> ${GATE_FILE}"
GATE_OUT=$(deploy_window_gate "$WINDOW_CLASS" "$LEFT"); GATE_RC=$?
echo "$GATE_OUT"
if [ "$GATE_RC" -ne 0 ]; then
  if [ "${ALLOW_OUTSIDE_WINDOW:-0}" = "1" ]; then
    # The override is a refusal to CLASSIFY, not a refusal to check: the operator must say which class they think it is
    # and why the gate disagreed, and both go into the record so a later reader can audit the decision.
    # The override rule is the LANDED one, not a second copy: deploy_override_gate refuses a bare override, refuses a
    # class the gate does not know, and prints what was claimed.
    deploy_override_gate "${WINDOW_OVERRIDE_CLASS:-}" "${WINDOW_OVERRIDE_REASON:-}" || exit 1
    echo "== WARNING: the gate disagreed: ${GATE_OUT}"
  else
    echo "REFUSING: the window gate disagreed and no override was declared. Declare WINDOW_CLASS=pre-edge or WINDOW_CLASS=mid-epoch; to override, set ALLOW_OUTSIDE_WINDOW=1 with WINDOW_OVERRIDE_CLASS and WINDOW_OVERRIDE_REASON."
    exit 1
  fi
fi
# ROLLBACK TARGET (parent 07:48Z 18 DEC): the sha that is actually serving, read from a cache-busted /health, never a
# literal. A stale constant rolls a bad deploy back to a build two changes old, which is worse than the failure it
# exists to prevent.
LIVE_SHA=$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)" | jq -r '.git_sha // empty' 2>/dev/null)
if [ -z "$LIVE_SHA" ]; then echo "REFUSING: /health did not name the serving sha, so there is no known rollback target."; exit 1; fi
ROLLBACK_SHA=$LIVE_SHA
echo "== serving sha (rollback target): $ROLLBACK_SHA"
# A verifier that cannot run is not a verifier that passed (parent 07:48Z 18 DEC).
if [ ! -f "$VERIFY" ]; then echo "REFUSING: the verify table $VERIFY is missing; a verifier that cannot run is not a verifier that passed."; exit 1; fi

git checkout -q "$BRANCH" || exit 1
HEAD_SHA=$(git rev-parse --short=7 HEAD)
# Accept either the abbreviated or the full sha: a correct argument must never be refused.
if [ "$HEAD_SHA" != "$SHA" ] && [ "${SHA#"$HEAD_SHA"}" = "$SHA" ]; then echo "REFUSING: $BRANCH is at $HEAD_SHA, expected $SHA"; exit 1; fi
FULL=$(git rev-parse HEAD)
# THE EXECUTING FILE MUST BE THE COMMITTED ONE (reviewer 24 Dec). The path check above proves WHERE the script runs
# from, not WHAT it contains: an uncommitted edit to the repo's own scripts/deploy.sh passes it, and so does a symlink
# at that path pointing elsewhere. HEAD == sha does not cover it either, because `git checkout` leaves a modified
# tracked file alone when the branch is already checked out. A typechange is a diff, so this catches the symlink too.
git diff --quiet HEAD -- scripts/deploy.sh || { echo "REFUSING: ${SELF} has uncommitted changes, so it is not the reviewed copy at ${FULL}."; exit 1; }
# AND THE BYTES ON DISK MUST BE THE COMMITTED BYTES (reviewer 24 Dec). The diff above can be silenced without
# touching the file: `git update-index --assume-unchanged` and `--skip-worktree` both make git report no difference
# while the bytes on disk are edited. Neither is an accident, and a gate whose whole purpose is not lying about which
# script ran should not have a two-command way around it. hash-object reads the file itself, so no index flag can
# hide a difference. Both checks stay: the diff gives the better message for the accidental case, this one closes the
# deliberate one.
# The --path form applies the same normalization the index does (.gitattributes is `* text=auto`), so a CRLF checkout
# hashes the way the index does. On this Linux checkout both forms hash the same blob; it is a precaution, not a fix.
EXPECTED_SCRIPT_SHA=$(git rev-parse "HEAD:scripts/deploy.sh")
ACTUAL_SCRIPT_SHA=$(git hash-object --path=scripts/deploy.sh -- "$SELF")
[ "$EXPECTED_SCRIPT_SHA" = "$ACTUAL_SCRIPT_SHA" ] || { echo "REFUSING: ${SELF} is not the committed script at ${FULL}."; exit 1; }
# CONTAINMENT AGAINST LIVE MAIN (main 23 Dec 17:51Z), BEFORE the trigger: the deploy posts the BRANCH sha, so a tree
# that does not contain main is served live while main stays put. Checked against origin/main fetched above.
LIVE_MAIN=$(git rev-parse origin/main 2>/dev/null)
deploy_containment_gate "$LIVE_MAIN" "$FULL" || exit 1
# CONTAINS-LIVE CHECK (parent 12:25Z 20 DEC; fail-closed since main 23 Dec 17:58Z). A cleared sha is cleared for the
# TREE it was cleared on, so if live has moved since, deploying the cleared sha silently REVERTS what shipped after it.
# An unknown serving sha used to print "check skipped" and continue to the trigger; it now refuses, because a guard that
# fails open on a read it could not make is not a guard.
deploy_contains_live_gate "$LIVE_SHA" "$FULL" || exit 1

echo "== trigger deploy of $SHA (main is NOT touched yet)"
window_stage "$SHA" "trigger"
DEPLOY=$(curl -sK "$CURLRC" -X POST "https://api.render.com/v1/services/$SVC/deploys" \
  -H 'Content-Type: application/json' -d "{\"commitId\":\"$FULL\",\"clearCache\":\"do_not_clear\"}")
echo "$DEPLOY" | head -c 300; echo
ID=$(echo "$DEPLOY" | jq -r '.id // empty')
[ -n "$ID" ] || { echo "REFUSING: no deploy id returned"; exit 1; }

echo "== waiting for live"
S=""
for i in $(seq 1 20); do
  S=$(curl -sK "$CURLRC" "https://api.render.com/v1/services/$SVC/deploys/$ID" | jq -r '.status')
  echo "$(date -u +%H:%M:%SZ) $S"
  case "$S" in live|build_failed|update_failed|canceled|deactivated) break;; esac
  sleep 10
done

# HARD GATE (parent 08:16Z 17 DEC). Auto-rollback on a HARD failure only: not live, /health not 200 on the new sha, a
# scored route answering a 5xx, or a scored field coming back null. Latency, a cache miss, a slow upstream read and loop
# lag are SOFT: report them and leave the new sha live, because a slow-but-correct answer is not a strike and reverting a
# good deploy over one slow ask wastes a restart. ONE automatic rollback per window; if the rollback itself does not
# verify, STOP - a second automatic action on an unhealthy service is how a bad hour becomes a bad day.
HARD=""
SHA_NOW=""
if [ "$S" != "live" ]; then HARD="the deploy did not reach live (status $S)"; fi
if [ -z "$HARD" ]; then
  ok=0
  for i in $(seq 1 12); do
    H=$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)")
    SHA_NOW=$(printf '%s' "$H" | jq -r '.git_sha // empty' 2>/dev/null)
    if [ "$SHA_NOW" = "$FULL" ]; then ok=1; break; fi
    sleep 5
  done
  [ "$ok" = "1" ] || HARD="/health did not serve the deployed sha within 60 s (saw '${SHA_NOW:-no body}')"
fi
# WARM-UP (parent 10:32Z 18 DEC). A sha appearing in /health does not mean the instance can serve a scored ask: two
# windows in a row asked a cold process and got a null and then a 502, and both builds were fine. Wait until /health
# has answered 200 twice with an uptime that does not go backwards, AND at least ten seconds have passed, whichever
# is longer, before asking for a scored value. Bounded at 45 s so a sick service cannot hang the window.
if [ -z "$HARD" ]; then
  warm_start=$(date +%s); ok200=0; prev_up=""
  while :; do
    WH=$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)")
    WST=$(printf '%s' "$WH" | jq -r '.status // empty' 2>/dev/null)
    WUP=$(printf '%s' "$WH" | jq -r '.uptime_s // empty' 2>/dev/null)
    if [ "$WST" = "ok" ] && printf '%s' "$WUP" | grep -qE '^[0-9]+$' && { [ -z "$prev_up" ] || [ "$WUP" -ge "$prev_up" ]; }; then
      ok200=$((ok200+1)); prev_up=$WUP
    else
      ok200=0
    fi
    warm_elapsed=$(( $(date +%s) - warm_start ))
    if [ "$ok200" -ge 2 ] && [ "$warm_elapsed" -ge 10 ]; then break; fi
    if [ "$warm_elapsed" -ge 45 ]; then echo "== WARNING: warm-up gave up after ${warm_elapsed}s (consecutive 200s=$ok200); smoking anyway"; break; fi
    sleep 2
  done
  echo "== warm-up done: ${ok200} consecutive 200s, ${warm_elapsed}s elapsed, uptime_s=${prev_up:-unknown}"
fi
# SCORED SMOKE (parent 07:33Z 18 DEC): a null scored field on a cold process is usually the upstream, not the build.
# One bounded second ask, ten seconds later, ONLY for the scored field - the health read and the receipt check are
# never retried. Both attempts are logged with their own reason_code so a soft signal is visible in the record
# instead of silent, and the rollback needs BOTH asks null. A build that really breaks the field returns null twice
# and still rolls back; a single cold-start upstream miss is reported and the deploy stands.
scored_smoke() { # scored_smoke <probe-suffix> -> sets SMOKE_CODE, SMOKE_RATE, SMOKE_REASON
  local tag=$1 resp body
  resp=$(curl -s -m 30 -w ' HTTP=%{http_code}' "https://verireceipt.onrender.com/v1/macro?indicator=unemployment%20rate&country=Kenya&year=2019&probe=$tag")
  SMOKE_CODE=$(printf '%s' "$resp" | grep -oE 'HTTP=[0-9]+' | cut -d= -f2)
  body=$(printf '%s' "$resp" | sed 's/ HTTP=[0-9]*$//')
  SMOKE_RATE=$(printf '%s' "$body" | jq -r '.rate_pct // empty' 2>/dev/null)
  SMOKE_REASON=$(printf '%s' "$body" | jq -r '.reason_code // .data_status // empty' 2>/dev/null)
  # WHICH KIND OF FAILURE (parent 10:36Z 18 DEC, record only - it changes no decision). Our own 5xx is JSON with a
  # machine code from errorBody(); Render's proxy 5xx during warm-up is an HTML page. Tonight nobody could tell which
  # one killed a window, and that ambiguity is what turns one failure into a habit of guessing.
  local first
  first=$(printf '%s' "$body" | tr -d '[:space:]' | cut -c1)
  if [ "$first" = "<" ]; then
    SMOKE_BODY_KIND="html"
  elif printf '%s' "$body" | jq -e . >/dev/null 2>&1; then
    local bcode
    bcode=$(printf '%s' "$body" | jq -r '.code // empty' 2>/dev/null)
    SMOKE_BODY_KIND="json${bcode:+ code=$bcode}"
  else
    SMOKE_BODY_KIND="other"
  fi
}
if [ -z "$HARD" ]; then
  scored_smoke deploygate
  A1_CODE=${SMOKE_CODE:-none}; A1_RATE=${SMOKE_RATE:-null}; A1_REASON=${SMOKE_REASON:-none}; A1_BODY=${SMOKE_BODY_KIND:-unknown}
  echo "== scored smoke attempt 1: http=$A1_CODE rate_pct=$A1_RATE reason=$A1_REASON body=$A1_BODY"
  # A failed ask is a 5xx OR no scored value (parent 10:32Z: the retry covers both, two consecutive failures of either
  # kind is HARD, and every attempt carries its own status and reason_code).
  A1_FAILED=0
  case "$A1_CODE" in 5*) A1_FAILED=1;; esac
  [ "$A1_RATE" = "null" ] && A1_FAILED=1
  if [ "$A1_FAILED" = "0" ]; then
    echo "== scored smoke clean on the first ask; no retry"
  else
    echo "== scored smoke failed on the first ask; one bounded retry in 10 s (scored field only, nothing else is retried)"
    sleep 10
    scored_smoke deploygate2
    A2_CODE=${SMOKE_CODE:-none}; A2_RATE=${SMOKE_RATE:-null}; A2_REASON=${SMOKE_REASON:-none}; A2_BODY=${SMOKE_BODY_KIND:-unknown}
    echo "== scored smoke attempt 2: http=$A2_CODE rate_pct=$A2_RATE reason=$A2_REASON body=$A2_BODY"
    A2_FAILED=0
    case "$A2_CODE" in 5*) A2_FAILED=1;; esac
    [ "$A2_RATE" = "null" ] && A2_FAILED=1
    if [ "$A2_FAILED" = "1" ]; then
      HARD="the scored smoke failed twice: attempt 1 http=$A1_CODE rate_pct=$A1_RATE reason=$A1_REASON body=$A1_BODY, attempt 2 http=$A2_CODE rate_pct=$A2_RATE reason=$A2_REASON body=$A2_BODY"
    else
      echo "== SOFT: attempt 1 failed (http=$A1_CODE rate_pct=$A1_RATE reason=$A1_REASON body=$A1_BODY) and attempt 2 answered. Reporting, not rolling back."
    fi
  fi
fi

# ONE ROLLBACK ARM, CALLED FROM TWO PLACES (2026-12-28). It used to live only inside the hard-gate branch, so a
# failed fast-forward push after a successful swap stopped the script with the service already on the new sha -
# serving ahead of main, which is the one state this script exists to prevent. The arm is now a function so a push
# failure can use it too, and the reason is passed in so the report says which failure caused it.
rollback_and_stop() {
  local reason="$1"
  # THE CLOSING LINE MUST NOT ASSERT WHAT THE REASON JUST DISCLAIMED (2026-12-28). The hard gate calls this before any
  # push, so "MAIN WAS NOT MOVED" is true there and worth saying. A push failure in the unreadable state cannot say it:
  # whether main moved is unknown, so the caller passes that state in and the sentence says what was actually read.
  local main_state="${2:-MAIN WAS NOT MOVED}"
  echo "== $reason"
  echo "== one automatic rollback to $ROLLBACK_SHA (the only automatic action this window takes)"
  curl -sK "$CURLRC" -X POST "https://api.render.com/v1/services/$SVC/deploys" \
    -H 'Content-Type: application/json' -d "{\"commitId\":\"$ROLLBACK_SHA\",\"clearCache\":\"do_not_clear\"}" | jq -r '.id // "no rollback id"'
  sleep 20
  local RS
  RS=$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)" | jq -r '.git_sha // empty' 2>/dev/null)
  case "$RS" in
    "$ROLLBACK_SHA"*) window_failed "$SHA" "rolled back to $ROLLBACK_SHA: $reason"; WINDOW_DONE=1; echo "== ROLLED BACK to $ROLLBACK_SHA and serving it (health reads ${RS}). ${main_state}. STOP AND REPORT." ;;
    *) window_failed "$SHA" "rollback did not verify (health reads ${RS:-no body}, target $ROLLBACK_SHA)"; WINDOW_DONE=1; echo "== ROLLBACK DID NOT VERIFY (health reads '${RS:-no body}', target was $ROLLBACK_SHA). SERVING MAY BE AHEAD OF MAIN: a human must reconcile. STOP AND REPORT IMMEDIATELY." ;;
  esac
  exit 1
}

if [ -n "$HARD" ]; then
  rollback_and_stop "HARD FAILURE: $HARD"
fi

echo "== hard gate passed: live, /health serves the deployed sha, scored smoke 200 with a value"
window_stage "$SHA" "hard-gate-passed"
echo "== running the full verify table; its failures are SOFT signals and do not roll back"
bash "$VERIFY" "${4:-}" > /tmp/vr/verify-last.log 2>&1
RC=$?
grep -E '^FAIL' /tmp/vr/verify-last.log || true
echo "== verify exit $RC at $(date -u +%H:%M:%SZ) (full table at /tmp/vr/verify-last.log)"
if [ "$RC" != "0" ]; then
  echo "== SOFT: verify table has failures above. Leaving $SHA live; report them for a decision."
fi

echo "== fast-forward main to the verified sha $SHA"
window_stage "$SHA" "main-fast-forward"
PUSH_LOG=/tmp/vr/deploy-push.log
# A FAST-FORWARD PUSH CAN BE REJECTED BY THE SERVER (2026-12-28). On 28 Dec the push after a successful swap failed
# with "remote: fatal error in commit_refs_rules" - a GitHub-side internal error in ref-rules evaluation, not a
# policy rejection (this repo has no ruleset and no branch protection: /rulesets is empty and
# /branches/main/protection returns 404) and not a non-fast-forward. A plain retry 55 seconds later succeeded. So the
# push is retried on that signature only, and a real rejection is not retried at all.
PUSH_RC=1
PUSH_TRIES=0
while [ "$PUSH_TRIES" -lt 3 ]; do
  PUSH_TRIES=$((PUSH_TRIES + 1))
  GH_TOKEN=$(cat /home/sandbox/.vault/verireceipt-github-token-941663/password) \
    git -c credential.helper='!f() { echo "username=x-access-token"; echo "password=$GH_TOKEN"; }; f' push origin HEAD:main > "$PUSH_LOG" 2>&1
  PUSH_RC=$?
  [ "$PUSH_RC" -eq 0 ] && break
  if grep -qiE 'commit_refs_rules|fatal error in commit_refs' "$PUSH_LOG"; then
    echo "== push attempt ${PUSH_TRIES} hit the server-side ref-rules error; retrying after a pause"
    sleep 5
    continue
  fi
  break
done
tail -2 "$PUSH_LOG"
# THE PUSH'S RETURN CODE IS NOT THE FACT (2026-12-28). A push can report failure after the ref was already updated -
# a client error, or a connection dropped after the server applied it - and rolling back then would undo a deploy that
# main records, leave main ahead of serving, and print "MAIN WAS NOT MOVED" over a main that did move. So main is read
# rather than assumed: if origin/main already carries this sha the push landed whatever the client said, and the
# deploy falls through to the final gate that compares the two.
# A FAILED FETCH IS NOT "MAIN DID NOT MOVE" (2026-12-28). The fetch's status is captured and required before the
# comparison may conclude anything: with the error discarded, a stale tracking ref reads as a non-empty sha, the
# equality test simply fails, and the script rolls back and prints "MAIN WAS NOT MOVED" over a main that did move.
# That is precisely the case this block exists for - a connection dropped after the server applied the ref is when
# the follow-up fetch also fails - so an unreadable main is treated as UNKNOWN, rolled back for the same reason an
# unreadable health is rolled back, and reported as unknown rather than as a fact.
FETCH_RC=0
git fetch -q origin 2>/dev/null || FETCH_RC=$?
MAIN_NOW=$(git rev-parse origin/main 2>/dev/null || true)
if [ "$FETCH_RC" -eq 0 ] && [ -n "$MAIN_NOW" ] && [ "$MAIN_NOW" = "$FULL" ]; then
  echo "== push reported rc=${PUSH_RC} but main already carries ${SHA} (${MAIN_NOW}); the push landed"
  PUSH_RC=0
fi
if ! deploy_push_gate "$PUSH_RC"; then
  # SERVING AHEAD OF MAIN IS NOT A STATE TO LEAVE BEHIND. The swap already happened, so the only way back to a state
  # we can defend is to serve the old sha again; the rollback arm does that and says so. It is the same arm the hard
  # gate uses, and it is still ONE automatic action per window. The reason says which of the three states we are in:
  # main was read and does not carry this sha, main could not be read at all, or main could not be resolved.
  PUSH_FAIL_WHY="main was read and does not carry ${FULL} (it reads ${MAIN_NOW:-<empty>})"
  MAIN_STATE="MAIN WAS NOT MOVED"
  if [ "$FETCH_RC" -ne 0 ]; then
    PUSH_FAIL_WHY="main could not be read: git fetch exited ${FETCH_RC}, so whether main moved is UNKNOWN and a human must reconcile main against ${FULL}"
    MAIN_STATE="MAIN STATE UNKNOWN: a human must reconcile main against ${FULL}"
  elif [ -z "$MAIN_NOW" ]; then
    PUSH_FAIL_WHY="origin/main could not be resolved after a successful fetch, so whether main moved is UNKNOWN and a human must reconcile main against ${FULL}"
    MAIN_STATE="MAIN STATE UNKNOWN: a human must reconcile main against ${FULL}"
  fi
  rollback_and_stop "PUSH FAILED after ${PUSH_TRIES} attempt(s) with rc=${PUSH_RC}: $(tail -1 "$PUSH_LOG" | tr -d '\n'). ${PUSH_FAIL_WHY}" "$MAIN_STATE"
fi
git fetch -q origin
MAIN_AFTER=$(git rev-parse origin/main 2>/dev/null)
echo "== deployed and serving $(date -u +%H:%M:%SZ)"
# COMPLETE IS THE LAST THING WRITTEN (finding 1). It used to be written before deploy_final_gate, so a window whose
# final gate failed printed "THIS WINDOW FAILED", exited 1, and still read COMPLETE to anyone reading the record.
deploy_final_gate "$MAIN_AFTER" "$FULL" || exit 1
window_complete "$SHA" "$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)" | jq -r '.git_sha // "unknown"' 2>/dev/null)"
WINDOW_DONE=1
exit 0
