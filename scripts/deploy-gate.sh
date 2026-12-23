#!/usr/bin/env bash
# Window-class gate for deploy.sh (parent 12:19Z 2026-12-20).
#
# A deploy declares its CLASS and the gate checks the rule for that class. Two validations, not one validation and an
# exception:
#   pre-edge   the last quarter hour before a boundary (<=900 s). For changes that must be live for the next epoch's
#              first ask: by then this epoch's graded ask is almost certainly spent, so a bad build costs the tail of
#              an epoch rather than the epoch.
#   mid-epoch  at least 30 minutes clear of BOTH edges (>=1800 s each side). For changes that cannot affect scoring,
#              like a sentence: it buys soak time and keeps a restart off the boundary.
# Sourced by deploy.sh. Pure function of numbers, so it can be tested without a clock or a network.
EPOCH_DURATION_S=10800
PRE_EDGE_MAX_S=900
MID_EPOCH_CLEAR_S=1800

# The override is a refusal to CLASSIFY, not a refusal to check (parent 12:29Z 2026-12-21). Whoever overrides must say
# which class they think the deploy is and why the gate disagreed, and both go into the record. A bare
# ALLOW_OUTSIDE_WINDOW=1 said "outside window", which tells a later reader nothing about what was believed and why.
deploy_override_gate() {
  local cls="${1:-}" why="${2:-}"
  if [ -z "$cls" ] || [ -z "$why" ]; then
    echo "REFUSING: an override must name the class it claims and why the gate disagreed; 'outside window' tells a later reader nothing."
    return 1
  fi
  case "$cls" in
    pre-edge|mid-epoch) ;;
    *) echo "REFUSING: override class '${cls}' is not a class this gate knows (pre-edge, mid-epoch)."; return 1 ;;
  esac
  echo "== WARNING: OVERRIDE. Declared class: ${cls}. Operator's reason: ${why}"
  return 0
}

deploy_window_gate() {
  local class="$1" left="$2" dur="${3:-$EPOCH_DURATION_S}"
  case "$class" in
    pre-edge)
      if [ "$left" -le "$PRE_EDGE_MAX_S" ] && [ "$left" -ge 0 ]; then
        echo "== window ok: pre-edge, ${left}s to the boundary (<= ${PRE_EDGE_MAX_S}s)"
        return 0
      fi
      echo "REFUSING: pre-edge class fires inside the last quarter hour before a boundary (<= ${PRE_EDGE_MAX_S}s); the clock says ${left}s."
      return 1
      ;;
    mid-epoch)
      local elapsed=$(( dur - left ))
      if [ "$left" -ge "$MID_EPOCH_CLEAR_S" ] && [ "$elapsed" -ge "$MID_EPOCH_CLEAR_S" ]; then
        echo "== window ok: mid-epoch, ${elapsed}s after the last edge and ${left}s before the next (>= ${MID_EPOCH_CLEAR_S}s each side)"
        return 0
      fi
      echo "REFUSING: mid-epoch class needs ${MID_EPOCH_CLEAR_S}s clear of both edges; the clock says ${elapsed}s after the last edge and ${left}s before the next."
      return 1
      ;;
    *)
      echo "REFUSING: window class '${class}' is not one this gate knows (pre-edge, mid-epoch). Say which class the deploy is."
      return 2
      ;;
  esac
}

# CONTAINMENT AGAINST LIVE MAIN (main 23 Dec 17:51Z). The deploy TRIGGERS on the branch sha before main is touched, so a
# tree that does not contain what main carries is served live while main stays put - the push then fails, its status is
# swallowed, and the script exits 0. 684b3bf was that tree: based on 7370b58 while main was bd4f2db, and six of its
# seven files silently reverted the VENDOR change. The rule is a fact about two shas, not about the base anyone names:
# LIVE MAIN must be an ANCESTOR of the candidate.
deploy_containment_gate() {
  local live="$1" candidate="$2"
  if [ -z "$live" ] || [ -z "$candidate" ]; then
    echo "REFUSING: containment needs both the live main sha and the candidate sha; one of them was empty."
    return 1
  fi
  if ! git cat-file -e "${live}^{commit}" 2>/dev/null; then
    echo "REFUSING: live main ${live} is not a commit in this clone. Fetch it before trusting a deploy."
    return 1
  fi
  if ! git cat-file -e "${candidate}^{commit}" 2>/dev/null; then
    echo "REFUSING: the candidate ${candidate} is not a commit in this clone."
    return 1
  fi
  if ! git merge-base --is-ancestor "$live" "$candidate"; then
    echo "REFUSING: live main ${live} is NOT an ancestor of ${candidate}. Deploying it would serve a tree that does not contain what main carries:"
    git diff --stat "$candidate" "$live" | tail -12
    return 1
  fi
  echo "== containment ok: live main ${live} is an ancestor of ${candidate}"
  return 0
}

# THE PUSH STATUS IS NOT SWALLOWED (main 23 Dec 17:51Z). `git push ... 2>&1 | tail -2` reported tail's status, so a
# rejected push stopped nothing and the script ended 0. A push whose result cannot be read is not a push that worked.
deploy_push_gate() {
  local rc="${1:-}"
  if [ -z "$rc" ] || ! printf '%s' "$rc" | grep -qE '^[0-9]+$'; then
    echo "REFUSING: the fast-forward push status was not a number ('${rc}'); the result of the push is unknown."
    return 1
  fi
  if [ "$rc" -ne 0 ]; then
    echo "REFUSING: the fast-forward push to main FAILED (rc=${rc}). Main was not moved and this deploy is not recorded."
    return 1
  fi
  echo "== push ok: main moved to the verified sha"
  return 0
}

# SUCCESS IS A FACT ABOUT TWO SHAS (main 23 Dec 17:51Z). The script used to print a MISMATCH line and then exit 0, so a
# window could end successfully while claiming a build that was not the one serving. Print both shas, always.
deploy_final_gate() {
  local main_sha="$1" deployed_sha="$2"
  echo "== main is now ${main_sha:-<unreadable>}; deployed and serving ${deployed_sha:-<unreadable>}"
  if [ -z "$main_sha" ] || [ -z "$deployed_sha" ]; then
    echo "REFUSING: the final check needs both shas; one of them was unreadable, so success cannot be claimed."
    return 1
  fi
  if [ "$main_sha" != "$deployed_sha" ]; then
    echo "MISMATCH: main is ${main_sha} and the deployed sha is ${deployed_sha}. THIS WINDOW FAILED: report it, do not claim the build."
    return 1
  fi
  echo "== MAIN HEAD == DEPLOYED SHA"
  return 0
}

# THE SERVING SHA MUST BE AN ANCESTOR OF THE CANDIDATE, AND AN UNKNOWN SERVING SHA IS A REFUSAL (main 23 Dec 17:58Z).
# This check used to print "contains-live check skipped" and continue to the trigger when the serving sha was not a
# commit in the clone - a guard failing open on a read it could not make, which this file's own standard forbids.
deploy_contains_live_gate() {
  local serving="$1" candidate="$2"
  if [ -z "$serving" ] || [ -z "$candidate" ]; then
    echo "REFUSING: contains-live needs both the serving sha and the candidate sha; one of them was empty."
    return 1
  fi
  if ! git cat-file -e "${serving}^{commit}" 2>/dev/null; then
    echo "REFUSING: the serving sha ${serving} is not a commit in this clone, so the check that the candidate does not revert it cannot run. Fetch it before trusting a deploy."
    return 1
  fi
  if ! git merge-base --is-ancestor "$serving" "$candidate"; then
    echo "REFUSING: the serving sha ${serving} is NOT an ancestor of ${candidate}. Deploying it would revert what shipped after live:"
    git diff --stat "$candidate" "$serving" | tail -12
    return 1
  fi
  echo "== contains-live ok: serving sha ${serving} is an ancestor of ${candidate}"
  return 0
}
