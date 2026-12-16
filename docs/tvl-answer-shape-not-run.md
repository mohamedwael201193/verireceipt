# TVL answer shape: an experiment that was built and NOT run

Status: **not run.** The branch `fix/tvl-answer-shape` carries the change; nothing from it is
deployed and it is not queued for a window. This note exists so that a later reader who finds
a trim branch does not have to guess why it never shipped.

## The hypothesis

`TVL_LOOKUP_GENERAL` answers carried a 470-character sentence built partly from the DeFiLlama
protocol-list cache: the category, the 1-day and 7-day change, and the top-three per-chain
split, all stamped with a list read that could be hours older than the measurement. The
proposal was that a shorter answer serving only the measured value, its time and its source
would score better against the intent's evaluator.

## The change on the branch

- Response loses `category`, `tvl_change_1d_pct`, `tvl_change_7d_pct` and the catalog-derived
  `chain_tvl_usd`; `lists_as_of` stays as metadata only.
- The sentence names the protocol, the slug, the value and the read time, and nothing else.
- `chain_tvl_usd` is served only when a measured per-protocol read produced it, or when the
  ask named a chain, where that figure is the answer itself.
- The value, `as_of`, the receipt bytes and the verdict are unchanged. The evidence still
  records the list read, its snapshot, the entry hash and the split with its source.

## The measurement plan

The test was the next two TVL epochs after it shipped, with the field's shape recorded beside
our row so a collapsed field could not be mistaken for a win. Revert criterion: if our row did
not move above 0.1, revert rather than defend.

## Why it was not run

The premise stopped being true before the branch shipped. One unchanged answer shape produced:

| epoch | our score | our rank | note |
| --- | --- | --- | --- |
| 198 | 0.0049 | 8 | field collapsed |
| 199 | 0.0125 | 7 | field collapsed |
| 200 | 0.0180 | 11 | field opened; competitors above us |
| 201 | 0.9989 | 1 | same shape, first of 16 |

All four rows read from `GET /scores?miner=verireceipt` on 2026-12-16. Epoch 201 was scored at
09:00:42Z with paydate 0.7623, nightshift 0.7485, finwire 0.6601, chainsight 0.6286 and praman
0.5412 behind us, seven of sixteen rows above 0.5, median 0.1257.

A shape that ranks first in a field that measures something is not being penalised for its
shape. The 199-to-201 movement is the ask class moving, not our answer being wrong, and the
same pattern has now been observed on several intents in one day: a collapsed field invites a
"it must be us" theory that the next epoch's data kills.

## What would revive it

A run of epochs in which our row sits consistently below the field while the field itself is
open, with the same ask class. Not a single collapsed epoch, and not a single low score inside
a field that is also low.

## Separable finding, not acted on

The answer embeds a catalog read whose timestamp can be hours older than the measurement. It
is recorded in the evidence and named in the sentence. Whether that ever costs anything is
unproven in both directions, so the prose and the field were left alone.
