#!/usr/bin/env bash
# WINDOW STATUS: the record a half-run window leaves behind (parent 11:17Z 2026-12-29).
#
# A deploy now outlives the shell that started it, which fixes the termination but creates a new question: how does
# anyone know afterwards whether the checks ran? Before this file a killed script left nothing but a log a person had
# to read, so a window that half-ran looked exactly like a window that passed - the swap had happened, and nobody
# could tell whether the warm-up, the hard gate, the scored smoke, the verify table or the main fast-forward had run.
#
# The file records three outcomes that matter, and the reader is the point of it:
#   COMPLETE   the script reached its own end: checks ran, main moved, the window is finished.
#   FAILED     the script reached a failure path and said so, with the reason.
#   HALF-RUN   neither of the above. The process went away mid-window - killed, host recycled, or an error path that
#              did not call window_failed. Whatever the service is now serving, the checks did not all run.
#
# window_read exits 0 only for COMPLETE, so a caller can gate on it without parsing prose.

window_status_path() { # window_status_path <sha>
  printf '%s' "${DEPLOY_STATUS_DIR:-/tmp/vr/windows}/$1.status"
}

window_open() { # window_open <sha> <branch> <class>
  local f; f=$(window_status_path "$1")
  mkdir -p "$(dirname "$f")" || return 1
  printf 'OPEN %s sha=%s branch=%s class=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "$3" >> "$f"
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

window_read() { # window_read <sha>; 0 = COMPLETE, 1 = FAILED, 2 = no record, 3 = HALF-RUN
  local f state last
  f=$(window_status_path "$1")
  if [ ! -f "$f" ]; then
    echo "NO RECORD: no status file for $1 at $f - the window never started, or it started before this record existed"
    return 2
  fi
  state=$(grep -oE '^(COMPLETE|FAILED)' "$f" | tail -1)
  last=$(grep -E '^(OPEN|STAGE)' "$f" | tail -1)
  case "$state" in
    COMPLETE) echo "COMPLETE: $(grep '^COMPLETE' "$f" | tail -1)"; return 0 ;;
    FAILED)   echo "FAILED: $(grep '^FAILED' "$f" | tail -1)"; return 1 ;;
    *)        echo "HALF-RUN: neither COMPLETE nor FAILED in $f. Last reached: ${last:-nothing}"; return 3 ;;
  esac
}
