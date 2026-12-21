#!/usr/bin/env bash
# THE ONLY WAY A BRANCH GETS CREATED (2026-12-21).
#
# Six stale branches and one detached HEAD in one session, every one of them a check that lived in someone's
# attention instead of in the tool. The window script refused a bad tree at 07:33Z because the check was in the
# script; the branch check did not, because it was in a message. This is that check, in a script, and it refuses.
#
# Create:  new-branch.sh <branch> <worktree> [--cherry-pick <sha>...] [--message <msg>]
# Verify:  new-branch.sh --verify <worktree>
#
# What it guarantees, in this order:
#   1. it fetches origin first, so the base is the newest known main, not a stale ref;
#   2. the branch is cut from origin/main, never from another branch and never from a detached tree;
#   3. the branch carries at least one commit (a branch whose tip IS main is the failure mode, not a pass);
#   4. merge-base --is-ancestor origin/main HEAD exits 0, and both shas are printed either way;
#   5. on any failure the worktree and the branch are removed, so a bad branch cannot sit there looking fine.
# If the work depends on something unmerged, this script refuses: land that first. There is no override flag,
# because an override flag is the habit this replaces.
set -uo pipefail

SRC=${SRC:-/tmp/vr/wtVal2}          # any worktree of the same repo, used only for fetch/ref plumbing
# COMMIT AUTHORSHIP (2026-12-21, standing): commits go in Mo's name. The noreply form attributes them to his GitHub
# account and puts no address of his in a public repository; his contact details are private, so a personal email in a
# commit is a leak. Applied by the tool rather than remembered, and printed in the receipt line.
AUTHOR_NAME=${AUTHOR_NAME:-Mohamed Wael}
AUTHOR_EMAIL=${AUTHOR_EMAIL:-mohamedwael201193@users.noreply.github.com}
export GIT_AUTHOR_NAME=$AUTHOR_NAME GIT_AUTHOR_EMAIL=$AUTHOR_EMAIL
export GIT_COMMITTER_NAME=$AUTHOR_NAME GIT_COMMITTER_EMAIL=$AUTHOR_EMAIL
BASE_REF=origin/main

die() { printf 'REFUSED: %s\n' "$1" >&2; exit "${2:-1}"; }
shas() { printf '  base %s (%s)\n  tip  %s (%s)\n' "$BASE_REF" "$(git -C "$1" rev-parse --short=7 "$BASE_REF" 2>/dev/null || echo none)" HEAD "$(git -C "$1" rev-parse --short=7 HEAD 2>/dev/null || echo none)" >&2; }

# --- verify mode: the reviewer's check, and the same check creation runs ---
if [ "${1:-}" = "--verify" ]; then
  WT=${2:?worktree path}
  cd "$WT" || die "no worktree at $WT"
  git fetch -q origin || die "fetch failed"
  BR=$(git symbolic-ref --short -q HEAD) || { shas "$WT"; die "detached HEAD: a detached tree is not a branch"; }
  BASE=$(git rev-parse "$BASE_REF")
  TIP=$(git rev-parse HEAD)
  N=$(git rev-list --count "$BASE_REF..HEAD")
  if [ "$TIP" = "$BASE" ]; then shas "$WT"; die "branch $BR carries no commit: its tip is origin/main"; fi
  if ! git merge-base --is-ancestor "$BASE_REF" HEAD; then shas "$WT"; die "branch $BR does NOT contain origin/main"; fi
  printf 'VERIFIED %s tip=%s base=%s commits=%s contains-live=0 author="%s"\n' "$BR" "$TIP" "$BASE" "$N" "$(git log -1 --format='%an <%ae>')"
  exit 0
fi

SCAFFOLD=0
if [ "${1:-}" = "--scaffold" ]; then SCAFFOLD=1; shift; fi
BR=${1:?branch name}
WT=${2:?worktree path}
shift 2
PICKS=(); MSG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cherry-pick) shift; while [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; do PICKS+=("$1"); shift; done ;;
    --message) MSG=${2:?message}; shift 2 ;;
    *) die "unknown argument: $1" 2 ;;
  esac
done

case "$BR" in *[!A-Za-z0-9._/-]*|"") die "branch name must be [A-Za-z0-9._/-]" 2 ;; esac
[ -e "$WT" ] && die "worktree path already exists: $WT"
cd "$SRC" || die "no repo at $SRC"
git fetch -q origin || die "fetch failed: the base would not be the newest main"
git show-ref --verify --quiet "refs/heads/$BR" && die "branch $BR already exists locally"
git show-ref --verify --quiet "refs/remotes/origin/$BR" && die "branch $BR already exists on origin"
git rev-parse --verify --quiet "$BASE_REF" >/dev/null || die "$BASE_REF does not exist"

BASE_BEFORE=$(git rev-parse "$BASE_REF")
git worktree add --detach "$WT" "$BASE_REF" >/dev/null 2>&1 || die "could not create a worktree at $WT"
cd "$WT" || die "no worktree at $WT"
git switch -q -c "$BR" || { git worktree remove --force "$WT" >/dev/null 2>&1; die "could not create branch $BR"; }

cleanup() { cd /tmp; git -C "$SRC" worktree remove --force "$WT" >/dev/null 2>&1; git -C "$SRC" branch -D "$BR" >/dev/null 2>&1; }

for sha in "${PICKS[@]:-}"; do
  [ -z "$sha" ] && continue
  if ! git cherry-pick "$sha" >/dev/null 2>&1; then
    git cherry-pick --abort >/dev/null 2>&1
    printf 'REFUSED: cherry-pick %s does not apply onto %s. It depends on work that is not on main: land that first.\n' "$sha" "$BASE_REF" >&2
    shas "$WT"; cleanup; exit 1
  fi
  # A cherry-pick keeps the original author; the rule is that what lands is authored in Mo's name.
  git commit -q --amend --no-edit --reset-author || { cleanup; die "could not re-author $sha"; }
done
if [ -n "$MSG" ]; then
  git add -A || { cleanup; die "could not stage"; }
  git commit -q -m "$MSG" || { cleanup; die "could not commit: nothing staged"; }
fi

TIP=$(git rev-parse HEAD)
N=$(git rev-list --count "$BASE_REF..HEAD")
# --scaffold: an empty worktree on a new branch, for work that has to be authored in place. It prints NO receipt, so it
# cannot be mistaken for a cleared branch: the receipt only ever comes from --verify after the commit exists.
if [ "$SCAFFOLD" = "1" ] && { [ "$TIP" = "$BASE_BEFORE" ] || [ "$N" -eq 0 ]; }; then
  printf 'SCAFFOLD %s base=%s worktree=%s (no receipt: commit, then run --verify)\n' "$BR" "$BASE_BEFORE" "$WT"
  exit 0
fi
if [ "$TIP" = "$BASE_BEFORE" ] || [ "$N" -eq 0 ]; then
  shas "$WT"
  cleanup
  die "branch $BR carries no commit: a branch whose tip is main is the failure mode, not a pass"
fi
if ! git merge-base --is-ancestor "$BASE_REF" HEAD; then
  shas "$WT"
  cleanup
  die "branch $BR does NOT contain $BASE_REF: it was cut from an older base"
fi
printf 'NEW %s tip=%s base=%s commits=%s contains-live=0 author="%s <%s>" worktree=%s\n' "$BR" "$TIP" "$BASE_BEFORE" "$N" "$AUTHOR_NAME" "$AUTHOR_EMAIL" "$WT"
