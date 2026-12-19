# Rebase records

A rebase needs a force-push, and a force-push replaces the branch's old tip on the remote. The tree
that was cleared then exists only on the machine that rebased it, so a patch-hash comparison can no
longer be made from the remote and a proof with a shelf life is not a proof. Every rebase therefore
writes one entry here BEFORE the force-push: the pre-rebase tip, its base, the branch's own path set,
the patch hash computed from those two trees, and the exact command that produced it. Anyone can then
recompute the after side from git and compare it against a number that was written down, not
remembered.

## Read this before comparing any two hashes

There are two different hashes and they answer two different questions.

- **Path-filtered hash**, the number these entries use: `git diff <base> <tip> -- <path set> | sha256sum`.
  It covers only the branch's own path set, so a docs file added alongside does not move it.
- **Whole-diff hash**: `git diff <base> <tip> | sha256sum`. It covers everything the branch changes.

They are different numbers for the same branch whenever the branch touches anything outside its path
set. For `tests-sla-network-guard` the path-filtered hash is
`f69c23de3d947147755f3ff017711214bde9c06c456f1ac7fe4d0c8fda6ad798` (path set `tests/`) and the
whole-diff hash is `2764d2750824af14ee37c548419c7047d27452cce28711ca51e086d734e00440`, because the
whole diff also contains `docs/deploy-log.md`. `f69c23de` is the right number for the `tests/` path
set. `2764d275` is not a failed check against it; it is the answer to a different question. A record
with two hashes and no statement of which path set each covers will eventually be misread, and a
misread hash is worse than no hash, because it looks like a failed check.

## 2026-12-19 tests-sla-network-guard

- Pre-rebase tip `f7f13a905058f039c46794c68ad8e8aeb78a0c98`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `tests/`.
- BEFORE `f69c23de3d947147755f3ff017711214bde9c06c456f1ac7fe4d0c8fda6ad798`, from
  `git diff df51a8a f7f13a9 -- tests/ | sha256sum`.
- AFTER `f69c23de3d947147755f3ff017711214bde9c06c456f1ac7fe4d0c8fda6ad798`, from
  `git diff a7a2c1a d3ee60f -- tests/ | sha256sum`. Identical.
- After tip `d3ee60f774705f435bf80d05c042107a1a514919`, rebased onto `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Whole-diff AFTER `2764d2750824af14ee37c548419c7047d27452cce28711ca51e086d734e00440`, which includes
  `docs/deploy-log.md` and is therefore not comparable with the numbers above.
- Status: cleared on content and transfer, 2026-12-19 13:38Z, after the reviewer recomputed the after
  side and got `f69c23de` character for character.
- What is proved, and how strongly: the after side was recomputed independently and matched. The
  before side rests on this written record plus that after-side recomputation, not on two independent
  recomputations, because `f7f13a9` is no longer fetchable from the remote. This branch has the weaker
  of the two proofs, and the entry says so rather than implying the stronger one.

## 2026-12-19 event-market-refusal-fallback

- Pre-rebase tip `2774ca88a6aea5f77668dd3fa94eba794aeb43ba`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `src/handlers/eventOutcome.ts`, `tests/event-market-refusal-fallback.test.ts`,
  `tests/event-wikidata.test.ts`.
- BEFORE `8a4e6cfe74fa79a5f6d7b10f64de51a0c2ebc335ffb28ed8181aaab8bd47b05f`, from
  `git diff df51a8a 2774ca88 | sha256sum`. The path set is the whole diff for this branch, so the
  whole-diff and path-filtered hashes coincide.
- AFTER `8a4e6cfe74fa79a5f6d7b10f64de51a0c2ebc335ffb28ed8181aaab8bd47b05f`, from
  `git diff a7a2c1a 95d3d08 | sha256sum`. Identical.
- After tip `95d3d08f703e5b36f2f2a35e234c73239222be06`, rebased onto `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Stat against live: 3 files, +155 -19, no deletions against `a7a2c1a`.
- Status: cleared for the 16:30Z window on 2026-12-19 13:37Z.

## 2026-12-19 answer-sentence (TVL)

- Pre-rebase tip `d254e4801819cdbd01aaebeb63a386b24986c3db`, base `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Path set `src/handlers/tvl.ts`, `tests/tvl-answer-sentence.test.ts`, `tests/tvl-lists-context.test.ts`,
  `tests/tvl.test.ts`.
- BEFORE `20429341fcdf2572ec6dde0db3fe82a4cd9ed3874c0a2d2701d918e378c5d1f4`, from
  `git diff a7a2c1a d254e48 | sha256sum`. The path set is the whole diff for this branch.
- AFTER `20429341fcdf2572ec6dde0db3fe82a4cd9ed3874c0a2d2701d918e378c5d1f4`, from
  `git diff 95d3d08 557b414 | sha256sum`. Identical.
- After tip `557b4146f3a277707b76dfbcf2bc0865d75b0dc7`, rebased onto `95d3d08f703e5b36f2f2a35e234c73239222be06`
  (the event fallback that went live at 16:33:56Z). The old tip was not an ancestor of the new live: `git
  merge-base --is-ancestor 95d3d08 d254e48` exited 1, so shipping it unre-based would have reverted the
  fallback.
- Stat against live: 4 files, +96 -21.
- Status: awaiting the reviewer's rebase-only pass for the 19:30Z window.

## 2026-12-19 tests-sla-network-guard, second rebase (onto the event fallback)

- Pre-rebase tip `b137d809fd6ed15306dad6ec6728d08e3d464e89`, base `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Path set `tests/`.
- BEFORE `f69c23de3d947147755f3ff017711214bde9c06c456f1ac7fe4d0c8fda6ad798`, from
  `git diff a7a2c1a b137d80 -- tests/ | sha256sum`.
- AFTER `f69c23de3d947147755f3ff017711214bde9c06c456f1ac7fe4d0c8fda6ad798`, from
  `git diff 95d3d08 dd4cde6 -- tests/ | sha256sum`. Identical: the two docs files sit outside the
  `tests/` path set, so only the whole-diff number could have moved, and it did not either
  (`9b297fee4b07146d851073a5b217d76812bb7832cade6e3266e5cbb4f280f477` on both sides).
- After tip `dd4cde611173c589ad36b6e7c5e185c4a84ac129`, rebased onto
  `95d3d08f703e5b36f2f2a35e234c73239222be06`.
- `git merge-base --is-ancestor 95d3d08 b137d80` exited 1 before the rebase: shipped as it stood this
  branch would have reverted the event fallback and put the event answers back to 422 and
  AMBIGUOUS_EVENT.
- Status: awaiting review for the 19:30Z window on 20 December.
