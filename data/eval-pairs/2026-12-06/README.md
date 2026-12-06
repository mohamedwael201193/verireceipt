# Reproduce the discrimination measurement: 133 of 176

This directory is `data/eval-pairs/2026-12-06/` in the public repository
`github.com/mohamedwael201193/verireceipt`. Run every command below from inside it.

Three files beside this README, and one published model. No adapter, no node, no reference
answers, no state of ours.

| file | what it is |
|---|---|
| `pairs-176.jsonl` | the 176 pairs, one JSON object per line. 282,906 bytes, sha256 `c50b060050877358082e20f62d1ef3d0393d058119bcd242b16dd3ef70077ca8` |
| `score.py` | builds the input, runs the pinned foundation, writes per-pair scores, prints the table |
| `scores-reference-run.jsonl` | the per-pair output of this exact script on these exact pairs, from the verification run. A fresh run should match it byte for byte. `score.py` never reads it |

Each pair carries `pair_id`, `intent`, `question`, `chosen`, `rejected`, `set`, `split`, `mutation`,
`miner` and `source_row_id`.

- `set: "built"`: 117 pairs. `chosen` is a real miner answer taken from the public daemon feed
  (`GET /daemon/api/questions`), and `rejected` is that same answer with one detail changed.
  `source_row_id` is the feed row, so a reader can re-fetch and check it.
- `set: "pipeline"`: 59 pairs, all `NEWS_HEADLINES_GENERAL`, from the public repository's committed
  pair set `data/eval-pairs/2026-12-05`. That intent has no answers in the feed, so these are the
  only material for it. They are also why it sits outside the dev/held-out split.

## Setup

```
python3 -m pip install onnxruntime tokenizers safetensors numpy
mkdir -p model && cd model
gh release download minicheck-deberta-v3-large-512-with-ref-v1-with-training-base \
    --repo telegraphprotocol/telegraph-foundation
sha256sum -c SHA256SUMS
```

`gh` is GitHub's CLI. It fetches every asset of the tag, about 3.5 GB, including
`model.safetensors` (1.74 GB) which this script never reads; to fetch only what is needed:

```
gh release download minicheck-deberta-v3-large-512-with-ref-v1-with-training-base \
    --repo telegraphprotocol/telegraph-foundation \
    --pattern SHA256SUMS --pattern foundation.json --pattern foundation.onnx \
    --pattern foundation.onnx.data --pattern head.safetensors --pattern tokenizer.json
```

Without `gh`, download those same six files by hand from
`github.com/telegraphprotocol/telegraph-foundation/releases`. Every file `SHA256SUMS` lists must
read `OK`, and `foundation.json` must hash to
`ec915083f2861de46875bfafee1a9c93070d81d71a91cb22689a4adb4705b726`. The two large assets are
`foundation.onnx` (2 MB) and `foundation.onnx.data` (1.74 GB). If you verify only the files you
need, `sha256sum -c SHA256SUMS --ignore-missing` skips the wasm engine and the notices.

Disk: 1.7 GB for the model files you need. Peak memory: about 1.5 GB at fp32, measured. CPU only;
no GPU needed.

## Run

```
python3 score.py --pairs pairs-176.jsonl --model-dir model --out scores.jsonl
```

That command, then `python3 score.py --report --pairs pairs-176.jsonl --out scores.jsonl`, is the
whole reproduction: the report prints `POOLED 176 133 75.6%`.

Roughly 0.6-1 s per input over 352 inputs, so about four to six minutes on an ordinary CPU core. A
throttled or shared machine can be several times slower; the run is resumable, so you can slice it:

```
python3 score.py --pairs pairs-176.jsonl --model-dir model --out scores.jsonl --end 60
```

## Expected output

The last lines of `--report` on a complete run:

```
POOLED                                          176  133    75.6%   0.687-0.813
split=dev                                        56   37    66.1%   0.530-0.771
split=heldout                                    61   39    63.9%   0.514-0.748
outside the split: 59 pairs (NEWS_HEADLINES_GENERAL)
```

with the eleven per-intent rows above them: NEWS_HEADLINES 57/59, IP_GEOLOCATION 15/15,
VALIDATOR_PERFORMANCE 12/15, ROUTE_ETA 12/15, ACADEMIC_SEARCH 11/15, DNS 9/15, NEWS_SEARCH 9/15,
WEATHER_FORECAST 7/15, TRANSACTION_RISK 1/3, API_HEALTH 0/7, SERVER_UPTIME 0/2.

A win is `score(chosen) > score(rejected)`. Exact ties are not wins; this run has none.

## Method, stated plainly

- Input is `"### Task:\n<question>\n\n### Answer:\n<answer>"`, cut on the right at 512 tokens. This
  is the node's no-reference fallback shape, which the foundation was not trained on. That is a
  caveat on every number here.
- `lora.scale = 0` and every `lora.*` matrix zeroed, so the graph is the frozen foundation. The
  two-class head comes from `head.safetensors`. fp32, CPU, one thread.
- Reward is the graph's single logit output.
- `tokenizer.json` ships with truncation set to 512 tokens, so a long input is cut at the token
  limit and the model reads only its first 512 tokens. Two of the 176 pairs are affected, both
  sides, and the run reports them: `pairs with an input cut at 512 tokens: 2`. The other 174 read
  in full. This is the same cut the node applies.
- One built answer is link spam scraped from the feed rather than prose: 305 URLs, 15,530 characters.
  It is scored as it came, not excluded, and it is one of the two pairs cut at the 512-token cap.
- These pairs were used only to measure a model that predates them. Nothing was fitted, tuned or
  selected on them, and the split labels were fixed before the first score existed.
- The corruption is ours: one detail changed inside the first 1,000 characters, so the change lands
  inside the window the judge reads. Mutation kinds in the built set: number 58, integer 40, ISO
  date shifted one month 18, hex character flipped 1. This measures injected-error detection in an
  otherwise identical answer, not discrimination between two independently written answers.
- The dev/held-out split was fixed before any score existed, and every row carries its label.
  The derivation is not recomputable from this file, so the labels are published as data rather
  than as a rule: `dev` 56 pairs, `heldout` 61, and the 59 pipeline pairs marked `not-in-split`.
  Treat the split as a leakage check on the ten feed intents, not as a second estimate of the
  pooled figure.
- For all eleven intents `GET /api/wasm?resolve=<intent>` returns class judgment with
  `served_by: GENERIC` and `generic_fallback: true`, and GENERIC has no champion adapter, so the
  foundation's own score is the intent's live scorer. These numbers are against the live scorer.

## What changed to make this publishable

The `miner` field in the source file carried real handles. In this copy each handle is replaced by
a stable pseudonym (`miner-01` ... `miner-18`), the same pseudonym for the same handle across rows.
Nothing else in any row was touched: every question, both answers, every mutation label, split label
and row id is byte-identical to the scored set, and the pseudonym mapping is not published.

No handle appears inside any question, answer or provenance string in the original file, so no text
was trimmed and no row was dropped. The count is the same 133 of 176 as the run it reproduces.

## What this does not show

Three intents are too small to read on their own: API_HEALTH 0/7, SERVER_UPTIME 0/2 and
TRANSACTION_RISK 1/3. The two 0/n rows are the ones to read carefully: API_HEALTH's seven losses
all sit within 0.005 logits of a tie, and SERVER_UPTIME's two are -0.036 and -0.077, so on those
intents the foundation shows no discrimination rather than a preference for the wrong answer.
WEATHER_FORECAST at 46.7%, DNS and NEWS_SEARCH at 60.0% sit near noise. The median margin on the
117 built pairs is 0.066 logits, so on many pairs the model is barely more confident in the right
answer than the wrong one. Sample sizes are unequal by construction: the pooled figure is over all
176 pairs, and the thin intents carry proportionally less weight in it.
