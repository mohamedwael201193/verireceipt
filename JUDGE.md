# JUDGE.md — 2-minute verification guide for VeriReceipt

Verify every claim below against the live service at
`https://verireceipt.onrender.com`. No account, no key, no login is needed.
Each check is a single `curl`; the whole guide takes about two minutes.

## 1. Six endpoints to call

```bash
BASE=https://verireceipt.onrender.com

# 1. Transaction lookup — replace the hash with any real transaction hash
curl "$BASE/v1/tx?tx_hash=0x6ed42787fef7f854a1e8c95924a2f68b6ec113f48e141e95fe2dda1393b27005&chain=ethereum"

# 2. Filings — SEC EDGAR filings for a company over a period (optional form_type)
curl "$BASE/v1/filings?entity=Apple%20Inc&period=last%2012%20months"

# 3. TVL — DeFiLlama protocol TVL
curl "$BASE/v1/tvl?protocol=aave-v3"

# 4. Execution quote — sell exactly 1 ETH for USDC on Ethereum mainnet
curl "$BASE/v1/route?pair=ETH%2FUSDC"

# 5. Grid price — wholesale LMP for a node and interval (CAISO example)
curl "$BASE/v1/grid-price?node_or_zone=TH_NP15_GEN-APND&interval_start=2026-11-19T00%3A00%3A00Z"

# 6. Validator effective balance at the finalized Ethereum state (gwei)
curl "$BASE/v1/validator?validator_index=1"
```

**What to check on each success response:**

- The requested fields are present (`tx_hash`/`status`/`from`/`to`/
  `block_number`/`value_eth`; `entity`/`filing_count`/`filings`/`urls`;
  `protocol_or_chain`/`tvl_usd`/`chain_tvl_usd`/`as_of`; `amount_out`;
  `lmp_usd_per_mwh`/`node_or_zone`/`market`/`interval_start`/`currency`;
  `validator_index`/`effective_balance`/`status`).
- `confidence`, `verdict`, and `source` are present.
- `receipt.raw_response_sha256` is present and is a 64-character
  lowercase hex string.

Validator `effective_balance` is in gwei, not ETH. The endpoint reports effective
balance and status at a finalized beacon state, not uptime, missed attestations
or future returns. At least two of four public beacon sources must agree;
conflicting in-budget replies or fewer than two agreements fail closed (502).
The receipt digest checks stored evidence bytes, not independent source truth.

## 2. Drills: nothing is invented

Three of these four answer with HTTP 200 and a body that says no value was
measured; only the last one is an HTTP error. Read the body, not just the status.

```bash
BASE=https://verireceipt.onrender.com

# Malformed transaction hash (not 0x + 64 hex chars)
curl -i "$BASE/v1/tx?tx_hash=not-a-hash&chain=ethereum"
# Expect: HTTP 200 with nothing measured. tx_hash, chain, status, from, to,
# block_number and value_eth are all null, "measured" is false, the verdict is
# "unverified", reason_code is INVALID_TX_HASH and "receipt_stored" is false.
# No transaction is attributed to the hash and no receipt is written.

# A pair this build cannot bind to an on-chain quote
curl -i "$BASE/v1/route?pair=BTC%2FUSD"
# Expect: no amount_out. The body names the pair, says no verifiable route exists
# for it, and lists the pairs this build can quote. The HTTP status on this path
# is not stable (400 today); the refusal is what to check, not the code.

# Grid interval that has not finished yet
curl -i "$BASE/v1/grid-price?node_or_zone=TH_NP15_GEN-APND&interval_start=2999-01-01T00%3A00%3A00Z"
# Expect: HTTP 200 carrying the nearest finished interval, with
# "interval_substitution": "latest_finished", requested_interval_start set to the
# interval you asked for, and an answer sentence saying why the requested interval
# was not served (still in progress, or not yet published). No price is invented
# for the future interval.

# Noncanonical validator index (leading zero)
curl -i "$BASE/v1/validator?validator_index=01"
# Expect: HTTP 400 INVALID_VALIDATOR_INDEX, no invented balance.
```

## 3. The 502 contract (upstream failure)

A judge cannot test this by stopping the upstreams — they are third-party
services outside the judge's control. The contract is:

- If any required upstream is unreachable, times out, or returns
  unparseable data, the endpoint returns **HTTP 502** with an error body
  naming the failed upstream.
- It **never** returns a fabricated value, a cached stale value presented
  as fresh, or a success response with a missing/empty receipt.
- A 502 is a fail-closed refusal, not a wrong answer: the request can
  simply be retried.

## 4. 30-second receipt recomputation

Every answer is receipted: `receipt.raw_response_sha256` is the SHA-256 of
the evidence bytes the answer was derived from, and the miner serves those
exact stored bytes at `/receipts/:id/raw`.

```bash
# Take receipt.receipt_id from any response, fetch the stored evidence bytes, hash them:
curl -s "$BASE/receipts/$RECEIPT_ID/raw" | sha256sum
# Compare the output with receipt.raw_response_sha256 in the same response.
# (Re-fetching the live upstream_url is not a proof: live upstreams such as
# DeFiLlama change between calls.)
```

Notes:

- The upstream URL is named in the receipt (`receipt.upstream_url`) and the
  fetch time in `receipt.fetched_at`; that is provenance, not the hash input
  to re-fetch.
- `/receipts/:id/raw` serves the stored bytes, so the check gives the same
  result whenever it is run; the response header `x-raw-sha256` carries the
  same digest. `GET /receipts/:id` returns the stored receipt itself.
- For the `/v1/tx` quorum, the stored bytes are the quorum's aggregated raw
  response; the same procedure applies.

## 5. What is NOT claimed

- No language model is used anywhere in the answer path. The service is
  deterministic: the same upstream state yields the same answer.
- No number in any response is estimated, interpolated, or backfilled. If
  the source does not have the data, the answer says so (`measured: false`
  with a `reason_code`, or `verdict: "no_data"`) instead of inventing a
  value. Where the build answers with a different but finished interval than
  the one asked for (the latest finished one, or the settlement window that
  contains an instant that is not on a boundary, `containing_window`), it says so in
  `interval_substitution` and keeps the requested interval in
  `requested_interval_start`.
- `OPTIMAL_EXECUTION_ROUTE` is judgment-kind: its ranking depends on an
  evaluator whose criteria are not public, so no placement is guaranteed.
  The quote itself is block-pinned and receipted.
- `GRID_POWER_PRICE` scores vary epoch to epoch with ISO feed availability.
