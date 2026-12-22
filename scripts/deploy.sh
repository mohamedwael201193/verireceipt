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
# Asks Render to deploy exactly that commit from the branch it is pushed on, waits for live, runs a HARD gate, then
# runs the full verify table, then fast-forwards main to the verified sha. MAIN IS NEVER AHEAD OF WHAT IS SERVING.
set -u
BRANCH=${1:?branch}
SHA=${2:?short sha}
REPO=${REPO:-/tmp/vr/repo}
SVC=srv-dbvu6tqjnfac738f20k0
CURLRC=/tmp/.curlrc
VERIFY=${3:-/tmp/vr/verify.sh}
# ROLLBACK_SHA is read from the serving build at run time (parent 07:48Z 18 DEC); never a literal.
ROLLBACK_SHA=""

cd "$REPO" || exit 1
echo "== now $(date -u +%H:%M:%SZ)"
echo "== epoch clock"
EPOCH_JSON=$(curl -s -m 20 https://devnode.telegraphprotocol.com/api/epoch)
printf '%s' "$EPOCH_JSON" | head -c 200; echo
# EPOCH WINDOW, BY CLASS (parent 12:29Z 2026-12-21). The gate used to encode ONE class - "a window is the last quarter
# hour before a boundary" - so a legitimate mid-epoch deploy was refused by construction, and the only way to use the
# other class was a boolean override. That is what happened on 5d049a0 at 12:15Z: the gate refused, the override was
# taken, and the gate proved nothing while reading as protection. A bypassed check is worse than no check.
# Now the deploy DECLARES its class and the matching rule runs:
#   pre-edge   inside the last quarter hour before a boundary (<= 900 s)
#   mid-epoch  at least 30 minutes clear of BOTH edges (>= 1800 s each side)
# WINDOW_CLASS defaults to pre-edge, which is what every queued window is.
LEFT=$(printf '%s' "$EPOCH_JSON" | jq -r '.time_until_next_epoch_seconds // empty' 2>/dev/null)
GATE_LIB="$(cd "$(dirname "$0")" && pwd)/deploy-gate.sh"
if [ ! -f "$GATE_LIB" ]; then echo "REFUSING: the window gate $GATE_LIB is missing; a gate that cannot run is not a gate that passed."; exit 1; fi
. "$GATE_LIB"
# THE BOUNDARY MUST STILL BE IN THE FUTURE (22 Dec): the endpoint saturates its countdown at 0, so a clock that stopped
# rolling hands the gate "0 s to the boundary" and the pre-edge rule allows it as the boundary instant. Check the
# boundary itself against the clock, before the class rule, and refuse by name. Not overridable: with a stale boundary
# there is no margin to classify, and "the window is due" is exactly the reasoning that would make an override look right.
NEXT_AT=$(printf '%s' "$EPOCH_JSON" | jq -r '.next_epoch_at // empty' 2>/dev/null)
if ! deploy_boundary_sanity "$NEXT_AT" "$(date -u +%s)"; then
  echo "REFUSING: the window cannot be timed against a boundary that has already passed. No deploy, no override."
  exit 1
fi
# Fail CLOSED on an unreadable clock and on a malformed one (reviewer 08:47Z): LEFT=abc used to skip the -gt test with
# a shell error and fall through to "window ok", which is a guard that fails open.
if [ -z "$LEFT" ] || ! printf '%s' "$LEFT" | grep -qE '^[0-9]+$'; then
  if [ "${ALLOW_OUTSIDE_WINDOW:-0}" = "1" ]; then
    deploy_override_gate "${WINDOW_OVERRIDE_CLASS:-}" "${WINDOW_OVERRIDE_REASON:-}" || exit 1
    echo "== WARNING: the epoch clock is unusable ('${LEFT}') and an override was declared; deploying untimed"
  else
    echo "REFUSING: the epoch clock returned no usable time_until_next_epoch_seconds ('${LEFT}'), so the window cannot be timed. An override must set ALLOW_OUTSIDE_WINDOW=1 with WINDOW_OVERRIDE_CLASS and WINDOW_OVERRIDE_REASON."
    exit 1
  fi
else
  WINDOW_CLASS=${WINDOW_CLASS:-pre-edge}
  GATE_OUT=$(deploy_window_gate "$WINDOW_CLASS" "$LEFT"); GATE_RC=$?
  echo "$GATE_OUT"
  if [ "$GATE_RC" -ne 0 ]; then
    if [ "${ALLOW_OUTSIDE_WINDOW:-0}" = "1" ]; then
      # The override is a refusal to CLASSIFY, not a refusal to check: the operator must say which class they think it
      # is and why the gate disagreed, and both go into the record.
      deploy_override_gate "${WINDOW_OVERRIDE_CLASS:-}" "${WINDOW_OVERRIDE_REASON:-}" || exit 1
      echo "== WARNING: the gate disagreed: ${GATE_OUT}"
    else
      echo "REFUSING: the window gate disagreed and no override was declared. Declare WINDOW_CLASS=pre-edge or WINDOW_CLASS=mid-epoch; to override, set ALLOW_OUTSIDE_WINDOW=1 with WINDOW_OVERRIDE_CLASS and WINDOW_OVERRIDE_REASON."
      exit 1
    fi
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

git fetch -q origin || exit 1
git checkout -q "$BRANCH" || exit 1
HEAD_SHA=$(git rev-parse --short=7 HEAD)
if [ "$HEAD_SHA" != "$SHA" ]; then echo "REFUSING: $BRANCH is at $HEAD_SHA, expected $SHA"; exit 1; fi
FULL=$(git rev-parse HEAD)

echo "== trigger deploy of $SHA (main is NOT touched yet)"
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

if [ -n "$HARD" ]; then
  echo "== HARD FAILURE: $HARD"
  echo "== one automatic rollback to $ROLLBACK_SHA (the only automatic action this window takes)"
  curl -sK "$CURLRC" -X POST "https://api.render.com/v1/services/$SVC/deploys" \
    -H 'Content-Type: application/json' -d "{\"commitId\":\"$ROLLBACK_SHA\",\"clearCache\":\"do_not_clear\"}" | jq -r '.id // "no rollback id"'
  sleep 20
  # The old arm tested against a hardcoded f1d68fa, so every successful rollback was reported as a failure and the
  # message invited a human to take the second action the script exists to prevent (reviewer, 07:48Z 18 DEC). The
  # read is cache-busted for the same reason the gate's is: a cached body has already fooled two of us tonight.
  RS=$(curl -s -m 15 "https://verireceipt.onrender.com/health?cb=$(date +%s%N)" | jq -r '.git_sha // empty' 2>/dev/null)
  case "$RS" in
    "$ROLLBACK_SHA"*) echo "== ROLLED BACK to $ROLLBACK_SHA and serving it (health reads ${RS}). MAIN WAS NOT MOVED. STOP AND REPORT." ;;
    *) echo "== ROLLBACK DID NOT VERIFY (health reads '${RS:-no body}', target was $ROLLBACK_SHA). STOPPING: no second automatic action. REPORT IMMEDIATELY." ;;
  esac
  exit 1
fi

echo "== hard gate passed: live, /health serves the deployed sha, scored smoke 200 with a value"
echo "== running the full verify table; its failures are SOFT signals and do not roll back"
bash "$VERIFY" "${4:-}" > /tmp/vr/verify-last.log 2>&1
RC=$?
grep -E '^FAIL' /tmp/vr/verify-last.log || true
echo "== verify exit $RC at $(date -u +%H:%M:%SZ) (full table at /tmp/vr/verify-last.log)"
if [ "$RC" != "0" ]; then
  echo "== SOFT: verify table has failures above. Leaving $SHA live; report them for a decision."
fi

echo "== fast-forward main to the verified sha $SHA"
GH_TOKEN=$(cat /home/sandbox/.vault/verireceipt-github-token-941663/password) \
  git -c credential.helper='!f() { echo "username=x-access-token"; echo "password=$GH_TOKEN"; }; f' push origin HEAD:main 2>&1 | tail -2
git fetch -q origin
echo "== main is now $(git rev-parse --short=7 origin/main); deployed and serving $(date -u +%H:%M:%SZ)"
if [ "$(git rev-parse origin/main)" = "$FULL" ]; then echo "== MAIN HEAD == DEPLOYED SHA"; else echo "== MISMATCH: main and the deployed sha differ, report it"; fi
exit 0
