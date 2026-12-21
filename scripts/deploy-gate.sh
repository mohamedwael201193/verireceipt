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
