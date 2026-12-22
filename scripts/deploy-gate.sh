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

# THE BOUNDARY MUST STILL BE IN THE FUTURE (22 Dec, live defect). At 08:20Z the epoch endpoint reported current_epoch
# 248 with next_epoch_at 2026-12-22T07:42:25Z - thirty-eight minutes PAST - and a countdown clamped at exactly 0 rather
# than going negative. So the endpoint did not freeze; it saturated. A clamped 0 reaches deploy_window_gate as "0 s to
# the boundary", and the pre-edge rule allows that as the boundary instant itself, so a clock that has stopped rolling
# reads to the gate as a perfect window. That is a check reporting success while the thing it controls is not happening,
# which is the defect this whole gate exists to remove.
#
# A boundary in the past is an ERROR, not a margin, and it is not overridable: an override names a CLASS it believes in
# and a reason the gate disagreed, and with a stale boundary there is no margin to classify. Saturation at 0 is why this
# has to compare the boundary against the clock instead of trusting the countdown.
deploy_boundary_sanity() {
  local next_iso="${1:-}" now="${2:-}"
  if [ -z "$next_iso" ] || [ -z "$now" ]; then
    echo "REFUSING: the epoch clock gave no boundary ('${next_iso}') or no local time ('${now}'), so there is no boundary to measure against."
    return 1
  fi
  local next_ep
  next_ep=$(date -u -d "$next_iso" +%s 2>/dev/null)
  if [ -z "$next_ep" ]; then
    echo "REFUSING: the epoch clock's boundary '${next_iso}' is not a time this gate can read, so the window cannot be timed."
    return 1
  fi
  if [ "$next_ep" -lt "$now" ]; then
    echo "REFUSING: the boundary the gate measures against (${next_iso}) is already $(( now - next_ep ))s in the past, so the epoch clock has not rolled and a stale boundary cannot be used as a margin. This refusal cannot be overridden: there is no class to claim."
    return 1
  fi
  echo "== boundary ok: ${next_iso} is $(( next_ep - now ))s ahead of now"
  return 0
}

deploy_window_gate() {
  local class="$1" left="$2" dur="${3:-$EPOCH_DURATION_S}"
  case "$class" in
    pre-edge)
      # A ZERO margin is not the boundary instant, it is an unusable clock (reviewer F1, 22 Dec). The endpoint saturates
      # its countdown at 0 instead of going negative, so `-ge 0` let a stopped clock read as a perfect window: the same
      # defect as a test that goes green on a stub. The margin has to be strictly positive, which means the boundary is
      # genuinely ahead; deploy_boundary_sanity names the stale-boundary case separately so the two refusals stay
      # distinguishable in the record.
      if [ "$left" -le "$PRE_EDGE_MAX_S" ] && [ "$left" -gt 0 ]; then
        echo "== window ok: pre-edge, ${left}s to the boundary (<= ${PRE_EDGE_MAX_S}s)"
        return 0
      fi
      if [ "$left" -le 0 ]; then
        echo "REFUSING: pre-edge needs a margin strictly greater than zero; the clock says ${left}s, which is a saturated or unreadable countdown rather than the boundary instant. Check the boundary itself, not the countdown."
        return 1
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
