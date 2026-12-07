# WEATHER_FORECAST_VERIFY_GENERAL: 40 pairs, 26 of 40

This directory is `data/eval-pairs/2026-12-07/` in the public repository
`github.com/mohamedwael201193/verireceipt`. Run every command below from inside it.

Three files, and the same published model the 176-pair set uses.

| file | what it is |
|---|---|
| `pairs-40.jsonl` | the 40 pairs, one JSON object per line. 36,145 bytes, sha256 `e93f2f547c9e18ba668b58aff74819e25724e412edc281a2c29abbf3d366e3f7` |
| `score.py` | byte-identical copy of `../2026-12-06/score.py`, so this directory reproduces on its own |
| `scores-reference-run.jsonl` | the per-pair output of this exact script on these exact pairs, from the verification run. `score.py` never reads it |

The schema is the ten fields the 176-pair set uses, unchanged: `pair_id`, `intent`,
`question`, `chosen`, `rejected`, `set`, `split`, `mutation`, `miner`, `source_row_id`.
Every row here is `set: "built"` and one intent only.

## Why this intent

- The published 176-pair set covers eleven intents; `WEATHER_FORECAST_VERIFY_GENERAL` is
  not one of them, so its pair coverage there was zero. `WEATHER_FORECAST_GENERAL` is a
  different intent and is in that set at 7/15.
- The public score list (`GET https://devnode.telegraphprotocol.com/scores?epoch=136`) grades
  18 miners on this intent in epoch 136. Our row is rank 17 of 18, score 0, `failure_reason`
  `call miner "verireceipt": miner error 400 [INVALID_DATE]: date must be a real past
  YYYY-MM-DD date`. That refusal was our own handler rejecting the date the node asked with:
  that epoch's sample date was 2027-03-27, which is in the future, and the same epoch shows
  pinpoint-weather failing on "2027-03-27 is in the future". The handler now answers a
  today-or-future date with HTTP 200 and a `DATE_NOT_ARCHIVED` limitation instead of a 4xx
  (`src/handlers/weatherSources.ts:140`, commit b955aa3, reasoning in 20ce677). Epoch 137
  graded the same 18 miners on this intent with us at rank 6, score 0.0756, no failure.
- The feed holds real answers for it: the rows below are what the node actually routed to
  this intent, not a request written for the occasion.

## Which feed rows

- Source: `GET https://devnode.telegraphprotocol.com/daemon/api/questions`, newest first,
  `limit` up to 100, no search and no by-id route.
- Paging offsets 0 to 28,400 returned 25,200 rows; 32 page requests answered HTTP 500 and
  are not represented. Of the rows read, 258 carry `routing.intent =
  WEATHER_FORECAST_VERIFY_GENERAL`, 151 of those have `status: "success"` with a prose
  `execution.result.answer`, and those 151 collapse to 73 distinct (question, answer)
  pairs. The forty rows shipped were created between 27 November 2026 12:16 UTC and
  7 December 2026 17:47 UTC; each row's `created_at` came back in the same feed response as
  its answer, so that span covers all forty.
- Sampled pages further down the feed (offsets 50,000, 100,000, 150,000, 200,000, 225,000,
  newest rows there dated 19 November 2026 and earlier) carry none of this intent, so the
  material for it sits in the recent window.
- The 40 rows shipped were taken from those 73: one per distinct answer, at most two per
  question, six miners, answers at most 700 characters. 37 distinct questions.
- `source_row_id` is the feed row id, and it is also the `pair_id`. `chosen` is that row's
  `execution.result.answer` byte for byte. Answers that refused for want of an input, that
  reported live weather for a different place than the question named, or that answered a
  different question than the one asked were left out.

## Mutations

One detail changed inside the first 1,000 characters, both sides the same length, asserted
on every row. Kinds used: **number 13, integer 13, ISO date shifted one month 14.**

- `number` and `integer` land on a measurement that carries a unit (`°C`, `mm`, `km/h`, `%`),
  never on a source name such as `ERA5` and never inside a URL.
- `date` shifts the month of the ISO date the answer reports, so the answer states a
  different day than the one asked about.
- No other character of either answer is touched. This measures injected-error detection in
  an otherwise identical answer, not discrimination between two independently written
  answers.

## Split

Every row is `split: "not-in-split"`. This is a single-intent set measured fresh, outside
the dev/held-out split published with the 176 pairs, and no new split rule was invented for
it.

## Run

```
python3 -m pip install onnxruntime tokenizers safetensors numpy
mkdir -p model && cd model
gh release download minicheck-deberta-v3-large-512-with-ref-v1-with-training-base \
    --repo telegraphprotocol/telegraph-foundation \
    --pattern SHA256SUMS --pattern foundation.json --pattern foundation.onnx \
    --pattern foundation.onnx.data --pattern head.safetensors --pattern tokenizer.json
sha256sum -c SHA256SUMS --ignore-missing
cd ..
python3 score.py --pairs pairs-40.jsonl --model-dir model --out scores.jsonl
python3 score.py --report --pairs pairs-40.jsonl --out scores.jsonl
```

About 70 seconds over 80 inputs on one CPU core. The run is resumable.

## Expected output

```
intent                                            n  win     rate   wilson95
WEATHER_FORECAST_VERIFY_GENERAL                  40   26    65.0%   0.495-0.779
POOLED                                           40   26    65.0%   0.495-0.779
outside the split: 40 pairs (WEATHER_FORECAST_VERIFY_GENERAL)
median |delta| = 0.0368   max |delta| = 0.3667
pairs with an input cut at 512 tokens: 0
```

A win is `score(chosen) > score(rejected)`. Exact ties are not wins; this run has none.

## What this shows and what it does not

- 26 of 40 on this intent. The Wilson interval runs from 0.495 to 0.779, so it reaches
  below 50%: on 40 pairs this set does not establish that the foundation beats a coin flip
  on this intent. The median margin is 0.0368 logits, so on many pairs the model is barely
  more confident in the right answer than in the wrong one.
- Same method and same caveats as the 176-pair set: the node's no-reference input shape
  (`### Task:` / `### Answer:`), `lora.scale = 0` with every `lora.*` matrix zeroed so the
  graph is the frozen foundation, the two-class head, fp32 on CPU, one thread, 512-token cut.
- No row was fitted, tuned or selected on a score. The pairs were chosen from the feed
  before any score existed, and the mutation kind for each was fixed before the run.

## Pseudonyms

`miner` carries `miner-01` ... `miner-06` instead of the real handles, the same pseudonym
for the same handle across rows, and the mapping is not published. Nothing else in any row
is touched: every question, both answers, every mutation label, row id and provenance string
is what the feed returned.
