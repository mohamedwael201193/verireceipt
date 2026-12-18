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
elif [ "$LEFT" -gt 900 ]; then
  case "${ALLOW_OUTSIDE_WINDOW:-0}" in
    1) echo "== WARNING: ${LEFT}s to the boundary, outside the last quarter hour, and ALLOW_OUTSIDE_WINDOW=1" ;;
    *) echo "REFUSING: ${LEFT}s to the next boundary. A window is the last quarter hour before it (<=900 s)."; exit 1 ;;
  esac
else
  echo "== window ok: ${LEFT}s to the boundary"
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
}
if [ -z "$HARD" ]; then
  scored_smoke deploygate
  echo "== scored smoke attempt 1: http=${SMOKE_CODE:-none} rate_pct=${SMOKE_RATE:-null} reason=${SMOKE_REASON:-none}"
  case "$SMOKE_CODE" in 5*) HARD="a scored route answered HTTP $SMOKE_CODE";; esac
  if [ -z "$HARD" ] && [ -z "$SMOKE_RATE" ]; then
    echo "== scored field null on the first ask; one bounded retry in 10 s (scored field only, nothing else is retried)"
    sleep 10
    scored_smoke deploygate2
    echo "== scored smoke attempt 2: http=${SMOKE_CODE:-none} rate_pct=${SMOKE_RATE:-null} reason=${SMOKE_REASON:-none}"
    case "$SMOKE_CODE" in 5*) HARD="a scored route answered HTTP $SMOKE_CODE on the retry";; esac
    if [ -z "$HARD" ] && [ -z "$SMOKE_RATE" ]; then
      HARD="a scored field (macro rate_pct) came back null on two asks ten seconds apart (reason=${SMOKE_REASON:-none})"
    elif [ -z "$HARD" ]; then
      echo "== SOFT: the first ask returned no scored value, the retry did. Reporting, not rolling back."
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
