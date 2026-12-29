#!/usr/bin/env bash
# WINDOW STATUS: the record a half-run window leaves behind (parent 11:17Z 2026-12-29, findings 2-5 at 11:27Z).
#
# A deploy now outlives the shell that started it, which fixes the termination but creates a new question: how does
# anyone know afterwards whether the checks ran? Before this file a killed script left nothing but a log a person had
# to read, so a window that half-ran looked exactly like a window that passed.
#
# FOUR STATES, and the differences are the whole point:
#   COMPLETE   the script reached its own end, after its final gate: checks ran, main moved, the window is finished.
#   FAILED     the script reached a failure path and said so, with the reason.
#   RUNNING    the last run opened a record and its process is still alive (checked with kill -0 on the pid the OPEN
#              line carries). A running window must not be reported as a dead one - the first version of this file
#              described a window at trigger, alive and healthy, exactly as it described the same window after kill -9.
#   HALF-RUN   the last run has neither COMPLETE nor FAILED and its process is gone. Whatever the service is now
#              serving, the checks did not all run.
#
# A recycled pid can lie, so RUNNING is best-effort and says so; the robust version is a heartbeat file, which is
# named here rather than pretended. NO RECORD means no file at all.
#
# ONE FILE PER SHA, READ BY RUN. The run id carries nanoseconds and the writer pid, so two opens in the same second do not
# share one. A sha can be deployed twice - a rolled-back window is re-run on the same tree - so the
# reader looks only at the block after the LAST OPEN line. Reading the last COMPLETE or FAILED anywhere in the file
# reported a fresh run with the previous run's outcome.
#
# window_read exits 0 only for COMPLETE, so a caller can gate on it without parsing prose.

window_status_path() { # window_status_path <sha>
  printf '%s' "${DEPLOY_STATUS_DIR:-/tmp/vr/windows}/$1.status"
}

window_lock_path() { # window_lock_path <sha>
  printf '%s' "${DEPLOY_STATUS_DIR:-/tmp/vr/windows}/$1.lock"
}

window_open() { # window_open <sha> <branch> <class>  -> prints the run id
  local f run
  f=$(window_status_path "$1")
  mkdir -p "$(dirname "$f")" || return 1
  run="r$(date -u +%Y%m%dT%H%M%S%NZ)-$$"  # %N: two opens in one second must not share a run id
  printf 'OPEN %s run=%s pid=%s sha=%s branch=%s class=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$run" "$$" "$1" "$2" "$3" >> "$f"
  printf '%s' "$run"
}

window_stage() { # window_stage <sha> <name>
  local f; f=$(window_status_path "$1")
  printf 'STAGE %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >> "$f"
}

window_complete() { # window_complete <sha> <serving-sha>
  local f; f=$(window_status_path "$1")
  printf 'COMPLETE %s serving=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >> "$f"
}

window_failed() { # window_failed <sha> <reason>
  local f; f=$(window_status_path "$1")
  printf 'FAILED %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >> "$f"
}

# THE LOCK (finding 2). Two invocations each detached and each opened a record, and in the real script both would
# have reached the trigger. The lock is a directory, because mkdir is atomic; a lock whose holder is gone is taken
# over rather than left to block every future window on that sha.
window_lock() { # window_lock <sha>; 0 = held by us, 1 = held by a live process
  local l holder
  l=$(window_lock_path "$1")
  mkdir -p "$(dirname "$l")" || return 1
  if mkdir "$l" 2>/dev/null; then printf '%s' "$$" > "$l/pid"; return 0; fi
  holder=$(cat "$l/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
    echo "REFUSING: another window for $1 is running as pid ${holder} (lock ${l}). One window per sha at a time."
    return 1
  fi
  echo "== taking over a stale lock for $1 (holder ${holder:-unknown} is not running)"
  printf '%s' "$$" > "$l/pid"
  return 0
}

window_unlock() { # window_unlock <sha>
  local l; l=$(window_lock_path "$1")
  [ "$(cat "$l/pid" 2>/dev/null || true)" = "$$" ] && rm -rf "$l"
  return 0
}

window_read() { # window_read <sha>; 0 COMPLETE, 1 FAILED, 2 NO RECORD, 3 HALF-RUN, 4 RUNNING
  local f block state last pid
  f=$(window_status_path "$1")
  if [ ! -f "$f" ]; then
    echo "NO RECORD: no status file for $1 at $f - the window never started, or it started before this record existed"
    return 2
  fi
  block=$(awk '/^OPEN /{buf=""} {buf=buf $0 "\n"} END{printf "%s", buf}' "$f")
  state=$(printf '%s' "$block" | grep -oE '^(COMPLETE|FAILED)' | tail -1)
  last=$(printf '%s' "$block" | grep -E '^(OPEN|STAGE)' | tail -1)
  pid=$(printf '%s' "$block" | head -1 | sed -n 's/.* pid=\([0-9]*\).*/\1/p')
  case "$state" in
    COMPLETE) echo "COMPLETE: $(printf '%s' "$block" | grep '^COMPLETE' | tail -1)"; return 0 ;;
    FAILED)   echo "FAILED: $(printf '%s' "$block" | grep '^FAILED' | tail -1)"; return 1 ;;
  esac
  # A ZOMBIE IS NOT A RUNNING WINDOW. kill -0 succeeds on a defunct process, and a killed child that has not been
  # reaped yet reads exactly like a live one - which is the defect this state exists to remove.
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && ! ps -o stat= -p "$pid" 2>/dev/null | tr -d ' ' | grep -q '^Z'; then
    echo "RUNNING: pid ${pid} is alive (best-effort: a recycled pid can lie). Last reached: ${last:-nothing}"
    return 4
  fi
  echo "HALF-RUN: neither COMPLETE nor FAILED in the last run, and its process is gone. Last reached: ${last:-nothing}"
  return 3
}
