# Rebase records

A rebase needs a force-push, and a force-push replaces the branch's old tip on the remote. The tree
that was cleared then exists only on the machine that rebased it, so a patch comparison can no longer
be made from the remote, and a proof with a shelf life is not a proof. Every rebase therefore writes
one entry here BEFORE the force-push: the pre-rebase tip, its base, the branch's own path set, the
patch hash computed from those two trees, and the exact command that produced it.

## How to reproduce these numbers

Use `--full-index`:

    git diff --full-index <base> <tip> -- <path set> | sha256sum

Without it the number is not reproducible. A plain `git diff` abbreviates blob ids in its `index`
lines, and the abbreviation width scales with the number of objects in the repository, so the same two
trees hash differently as the repo grows or as it is cloned. This was not theoretical. The
answer-sentence entry below was first written as `20429341...` on 19 December at 18:35; a reviewer's
clone, holding 31,484 objects, computed `99de61ed...` from the same trees; both are the default
abbreviation and both are correct for their own repo. With `--full-index` the number is
`69db5197...` on both sides. Nothing had moved, and a reader following the old instruction would have
concluded the check failed and held a good branch.

So: every hash in this file is now taken with `--full-index`. Entries written earlier carry their old
abbreviated value alongside, named as such, so nobody has to work out which is which.

**The primary proof does not depend on diff formatting at all**, and it is the one to run first:

    git diff <old-tip> <new-tip> -- <the branch's own files>      # must print nothing
    git ls-tree <old-tip> -- <the branch's own files>             # blob ids
    git ls-tree <new-tip> -- <the branch's own files>             # must list the same ids

If those two trees carry the same bytes, the rebase changed nothing but the base. The hash is
corroboration.

Note the path set for that check is the branch's own files, not a directory: a rebase moves the branch
onto a new base, and the new base may have added files under the same directory, which would show up in
a directory-wide diff without anything having changed.

## A whole-diff number belongs to one tip

Every whole-diff number here names the tip it was computed at, and it is valid only at that tip.
Appending an entry to this file changes the whole diff of every later tip, because this file is inside
it: a reader who recomputes at the current tip will get a different number and must not read that as a
failed check. The path-filtered number is the invariant, and it is the one that must not move.

Concretely, for `tests-sla-network-guard` against `95d3d08`, the whole diff is
`653aae64...` at `dd4cde6`, `34682b36...` at `90806ba` (this entry added) and `9be9a745...` at
`0bafaac` (the reproducibility rewrite below added), while the `tests/` number is `c2cfb808...` at all
three. Same branch, same tests, three whole-diff numbers, one path-filtered number.

## Read this before comparing any two hashes

There are two different hashes and they answer two different questions.

- **Path-filtered hash**, the number these entries use: `git diff --full-index <base> <tip> -- <path set> | sha256sum`.
  It covers only the branch's own path set, so a docs file added alongside does not move it.
- **Whole-diff hash**: `git diff --full-index <base> <tip> | sha256sum`. It covers everything the branch
  changes.

They are different numbers for the same branch whenever the branch touches anything outside its path
set. For `tests-sla-network-guard` the path-filtered hash is
`c2cfb808d86b5a94ba02f1f45ca6bfc5a10d7cbb65b4b1ac602cfacf10da2190` (path set `tests/`) and the
whole-diff hash is `18c46effbe7f05c89c59a11f1dee3f42d9641b138bf3fda48be08f71cd2ccc7e`, because the
whole diff also contains `docs/deploy-log.md` and `docs/rebase-records.md`. `c2cfb808` is the right
number for the `tests/` path set. `18c46eff` is not a failed check against it; it is the answer to a
different question.

## 2026-12-19 tests-sla-network-guard

- Pre-rebase tip `f7f13a905058f039c46794c68ad8e8aeb78a0c98`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `tests/`.
- BEFORE `c2cfb808d86b5a94ba02f1f45ca6bfc5a10d7cbb65b4b1ac602cfacf10da2190`, from
  `git diff --full-index df51a8a f7f13a9 -- tests/ | sha256sum`.
- AFTER `c2cfb808d86b5a94ba02f1f45ca6bfc5a10d7cbb65b4b1ac602cfacf10da2190`, from
  `git diff --full-index a7a2c1a d3ee60f -- tests/ | sha256sum`. Identical.
- After tip `d3ee60f774705f435bf80d05c042107a1a514919`, rebased onto `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Whole-diff AFTER `18c46effbe7f05c89c59a11f1dee3f42d9641b138bf3fda48be08f71cd2ccc7e`, which includes
  `docs/deploy-log.md` and is therefore not comparable with the numbers above.
- Earlier abbreviated value, kept for reference and NOT reproducible at default settings: `f69c23de...`.
- Blob proof: `git diff f7f13a9 d3ee60f -- tests/sla-period.test.ts tests/sla-quiet-month-pacing.test.ts`
  is empty, and `git ls-tree` lists the same ids on both tips - `f7b633df` for `sla-period.test.ts`,
  `8362eb1a` for `sla-quiet-month-pacing.test.ts`.
- Status: cleared on content and transfer, 2026-12-19 13:38Z, after the reviewer recomputed the after
  side and matched.
- What is proved, and how strongly: the after side was recomputed independently. The before side rests
  on this written record plus that after-side recomputation, not on two independent recomputations,
  because `f7f13a9` is no longer fetchable from the remote. This branch has the weaker of the two
  proofs, and the entry says so rather than implying the stronger one.

## 2026-12-19 event-market-refusal-fallback

- Pre-rebase tip `2774ca88a6aea5f77668dd3fa94eba794aeb43ba`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `src/handlers/eventOutcome.ts`, `tests/event-market-refusal-fallback.test.ts`,
  `tests/event-wikidata.test.ts`.
- BEFORE `66b5ae9b2ed4c233f4a19577cbbdfe8a674963b5356fd838d762d5bd00d1d1ac`, from
  `git diff --full-index df51a8a 2774ca88 | sha256sum`. The path set is the whole diff for this
  branch, so the whole-diff and path-filtered hashes coincide.
- AFTER `66b5ae9b2ed4c233f4a19577cbbdfe8a674963b5356fd838d762d5bd00d1d1ac`, from
  `git diff --full-index a7a2c1a 95d3d08 | sha256sum`. Identical.
- After tip `95d3d08f703e5b36f2f2a35e234c73239222be06`, rebased onto `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Earlier abbreviated value: `8a4e6cfe...`.
- Blob proof: `git diff 2774ca88 95d3d08 -- <the three files>` is empty and `git ls-tree` lists the
  same ids on both tips.
- Stat against the base: 3 files, +155 -19.
- Status: cleared for the 16:30Z window on 2026-12-19 13:37Z; deployed 16:33:56Z as `95d3d08`.

## 2026-12-19 answer-sentence (TVL)

- Pre-rebase tip `d254e4801819cdbd01aaebeb63a386b24986c3db`, base `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Path set `src/handlers/tvl.ts`, `tests/tvl-answer-sentence.test.ts`, `tests/tvl-lists-context.test.ts`,
  `tests/tvl.test.ts`.
- BEFORE `69db519778511f4cd3e892281d80b940de6a9770e58b16ffad7fe6ad59d2e997`, from
  `git diff --full-index a7a2c1a d254e48 | sha256sum`.
- AFTER `69db519778511f4cd3e892281d80b940de6a9770e58b16ffad7fe6ad59d2e997`, from
  `git diff --full-index 95d3d08 557b414 | sha256sum`. Identical.
- After tip `557b4146f3a277707b76dfbcf2bc0865d75b0dc7`, rebased onto `95d3d08f703e5b36f2f2a35e234c73239222be06`
  (the event fallback that went live at 16:33:56Z). The old tip was not an ancestor of the new live:
  `git merge-base --is-ancestor 95d3d08 d254e48` exited 1, so shipping it unre-based would have
  reverted the fallback.
- Earlier abbreviated value, and the reason this file changed method: `20429341...` as recorded at
  18:35, `99de61ed...` as recomputed by the reviewer's clone at 31,484 objects, from the same trees.
  Neither reproduces at default settings. `69db5197...` with `--full-index` is the number to compare.
- Blob proof: `git diff d254e48 557b414 -- <the four files>` is empty, and both tips list the same ids
  - `a354bda3` `src/handlers/tvl.ts`, `0ae1117e` `tests/tvl-answer-sentence.test.ts`, `89681412`
  `tests/tvl-lists-context.test.ts`, `7073af09` `tests/tvl.test.ts`.
- Stat against live: 4 files, +96 -21.
- Status: cleared for the 19:30Z window on 2026-12-19 17:20Z.

## 2026-12-19 tests-sla-network-guard, second rebase (onto the event fallback)

- Pre-rebase tip `b137d809fd6ed15306dad6ec6728d08e3d464e89`, base `a7a2c1a347461f88c683b2e89fe02bb872d2221c`.
- Path set `tests/`.
- BEFORE `c2cfb808d86b5a94ba02f1f45ca6bfc5a10d7cbb65b4b1ac602cfacf10da2190`, from
  `git diff --full-index a7a2c1a b137d80 -- tests/ | sha256sum`.
- AFTER `c2cfb808d86b5a94ba02f1f45ca6bfc5a10d7cbb65b4b1ac602cfacf10da2190`, from
  `git diff --full-index 95d3d08 dd4cde6 -- tests/ | sha256sum`. Identical.
- Whole-diff `653aae6434d6a438be85305aa6a681dd54a6e561ae631eb968151afa98f758cd` at `dd4cde6` on both
  sides of the rebase: it did not move either, because the docs files were identical on both sides.
- After tip `dd4cde611173c589ad36b6e7c5e185c4a84ac129`, rebased onto
  `95d3d08f703e5b36f2f2a35e234c73239222be06`. Two docs-only commits were added on top afterwards:
  `90806baef538a8b3e1687b5ad7c44ad7bdd57909` (this entry) and
  `0bafaac7e1563b858ee0c604c3cf967b076ae69d` (the reproducibility rewrite). At those tips the whole
  diff is `34682b36...` and `9be9a745...` respectively, which is the whole diff moving because this
  file is inside it, not a change to the branch. The `tests/` number is `c2cfb808...` at all three.
- Earlier abbreviated value: `f69c23de...`.
- Blob proof: `git diff b137d80 dd4cde6 -- tests/sla-period.test.ts tests/sla-quiet-month-pacing.test.ts`
  is empty and the ids match on both tips (`f7b633df`, `8362eb1a`).
- `git merge-base --is-ancestor 95d3d08 b137d80` exited 1 before the rebase: shipped as it stood, this
  branch would have reverted the event fallback and put the event answers back to 422 and
  AMBIGUOUS_EVENT.
- Status: awaiting review for the 19:30Z window on 20 December.

## 2026-12-19 tvl-lists-age-aware-veto (the cap revised to 26 h)

- Pre-rebase tip `c5f4b289f92882ad254ae7152447f82a7b8bc386`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `src/handlers/tvl.ts`, `tests/tvl-compact-split-original.test.ts`,
  `tests/tvl-lists-age-aware.test.ts`, `tests/tvl.test.ts`.
- BEFORE `098472d0f2decaee91ae3650b8dd95c6a3f9c5f30e3031c71d2d17d0531cc9d9` at the pre-rebase tip
  `0f7bdcbdd7f42a3ccb0ce6d182f507067054f747` (the branch content after the parent's 26 h revision, before
  the rebase), from `git diff --full-index df51a8a 0f7bdcb | sha256sum`.
- AFTER the rebase: `098472d0f2decaee91ae3650b8dd95c6a3f9c5f30e3031c71d2d17d0531cc9d9` at `609e6806`,
  from `git diff --full-index 95d3d08 609e680 | sha256sum`. Identical.
- A further commit on top, `fd56ea699d41474e554b1af8236ddbd135e10c4f`, moved the bundled-seed test's date
  from twenty-five hours to twenty-seven, because the seed is weighed by the same cap. At that tip the
  patch hash is `3f656ea576a60753b7b3bebc0a1186211e1fddd7b55bf18306c81097f4a53df5` - a different number
  because the content changed after the rebase, not because the rebase changed anything.
- After tip `fd56ea699d41474e554b1af8236ddbd135e10c4f`, rebased onto
  `95d3d08f703e5b36f2f2a35e234c73239222be06`. `git merge-base --is-ancestor 95d3d08 c5f4b28` exited 1
  before the rebase.
- Stat against live: 4 files, +145 -10.
- Status: awaiting review for the 07:30Z window on 20 December.

## 2026-12-19 tvl-lists-age-aware-veto, second rebase (onto the TVL answer sentence)

- Pre-rebase tip `1bd4ce6b41b932fe1dc1a3cfc7a8f552e12ea25b`, base `95d3d08f703e5b36f2f2a35e234c73239222be06`.
- Path set `src/handlers/tvl.ts`, `tests/tvl-compact-split-original.test.ts`,
  `tests/tvl-lists-age-aware.test.ts`, `tests/tvl.test.ts`.
- BEFORE `4f439b361a2d66d62c94c82bdc435461af3e832200c8f57860d965f8b751af8c`, from
  `git diff --full-index 95d3d08 1bd4ce6 | sha256sum`.
- AFTER `0fc908be74150c95dec29858f875a996f71cd708c4d909413a7d88961511d851` at
  `bc02efd423d9a73a6840ea918687955d6d9d9b26`, from `git diff --full-index 557b414 bc02efd | sha256sum`.
  **This number is different from BEFORE on purpose**: the new base (557b414) rewrote the TVL answer
  sentence in the same file and the same test set, so the merged result is not the old patch moved. The
  blob-identity rule does not apply to a rebase onto a base that touched the same files; what replaces
  it is the mutation set below, re-run on the rebased tree.
- THREE files are NOT blob-identical to the pre-rebase tip, and that is the base, not a lost site:
  `src/handlers/tvl.ts` (e7747fd7 -> ed7b55dd) and `tests/tvl.test.ts` (2ee99b3d -> 4c91cd5b) carry the
  new sentence, and `tests/tvl-compact-split-original.test.ts` (9ef09314 -> 45ca0c4e) carries the one
  assertion that moved with it. Only `tests/tvl-lists-age-aware.test.ts` is identical. An earlier
  version of this entry said two; the tree says three, and the reviewer caught the difference.
- ALL FIVE SITES RE-PROVEN on the rebased tree, each mutation reverting only its own line to the 24 h
  cache TTL: S1 chainTvlUsdFor 2 tests fail, S2 chainTvlOnChainFor 1, S3 chainSplitForAnswer 1,
  S4 restoreListsChainSplit 1, S5 withParentMetadata 1. No site was dropped by the rebase.
- One test assertion moved with the base's sentence: the printed split now renders "$4,255.51 on
  Avalanche" instead of "$4,256 USD on Avalanche". Same subject, new spelling.
- Stat against live: 4 files, +162 -10. Green on the rebased tree: 54 tests across the three TVL files
  plus the seed test in tvl.test.ts; tsc 0.
- Status: awaiting review for the 07:30Z window on 20 December.

## 2026-12-19 vendor-vies-degraded (new branch, rebased before its first push)

- Pre-rebase tip `531df1cf023f2e92fb9b614a32e477b1620a9db0`, base `95d3d08f703e5b36f2f2a35e234c73239222be06`.
- Path set `src/handlers/vendorVerify.ts`, `tests/vendor-verify.test.ts`.
- BEFORE `c99a345aba66958ae871b9e7b62aa063941b0225b1e23abd472316bdaf30ceb4`, from
  `git diff --full-index 95d3d08 531df1c | sha256sum`.
- AFTER `c99a345aba66958ae871b9e7b62aa063941b0225b1e23abd472316bdaf30ceb4`, from
  `git diff --full-index 557b414 4b6b7af | sha256sum`. Identical: the base change did not touch this
  branch's files.
- After tip `4b6b7af29067ec88550487d5ea7b71dbfedf1bdd`, rebased onto
  `557b4146f3a277707b76dfbcf2bc0865d75b0dc7`.
- This entry was first written with a placeholder in the BEFORE line. That is the one thing this file
  exists to prevent, and it is corrected here rather than deleted: a record that admits a gap is worth
  more than one that hides it, and the number above was computed from the two trees, not remembered.
- Status: awaiting review.

## 2026-12-19 cve-record-not-found-gate (rebased for the 22:30Z window)

- Pre-rebase tip `593c80e894dd8f32e8e84148e21944caf86385a5`, base `df51a8a303a1efe2e587f332c32600b2ecb7c703`.
- Path set `src/handlers/cveLookup.ts`, `tests/cve-record-not-found.test.ts`.
- BEFORE `f5129e01de3f771378798d6c7f2e48cc8dcd77e1a840d25595ab9701f1e9d581`, from
  `git diff --full-index df51a8a 593c80e | sha256sum`.
- AFTER `f5129e01de3f771378798d6c7f2e48cc8dcd77e1a840d25595ab9701f1e9d581`, from
  `git diff --full-index 557b414 294ae46 | sha256sum`. Identical.
- After tip `294ae460565c3dbf078a666561cedc63aed12b69`, rebased onto
  `557b4146f3a277707b76dfbcf2bc0865d75b0dc7`. Ancestry vs the old live (`df51a8a`) had exited 1.
- Stat against live: 2 files, +44 -2. tsc 0, 10 tests in cve-record-not-found.test.ts.
- Status: awaiting the rebase-only pass for the 22:30Z window.
