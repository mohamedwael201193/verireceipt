# VeriReceipt

**A deterministic provider for the Telegraph network.** 59 intents registered, 32
approved on the network's own registration probes, 25 ranks in the last closed epoch (137)
as of 21:00 UTC on 7 December and 20 more so far in the running one, 57 HTTP endpoints, no
language model in the answer path (every host the miner can reach is enumerated in
[`docs/answer-path-hosts.md`](docs/answer-path-hosts.md)). Every answer that
measured something carries the SHA-256 of the exact upstream bytes it was derived from, and
the miner serves those bytes back at `/receipts/{id}/raw`, so anyone can recompute the digest
with `sha256sum` and compare. An answer that measured nothing - a missing parameter, an
input outside the intent, a source that did not answer - is served as `status: unverified`
with no receipt row, and says so in its own sentence; it is never dressed up as a verified
answer with a digest over nothing.

[Live app](https://verireceipt.vercel.app/) ·
[API docs](https://verireceipt.vercel.app/docs) ·
[Health](https://verireceipt.onrender.com/health) ·
[2-minute verification guide](JUDGE.md) ·
[Node record](https://devnode.telegraphprotocol.com/api/miners/6220)

## Status, read 2026-12-07 08:55 UTC

| | |
| --- | --- |
| Registration | `6220`, `active`, Telegraph testnet (Ethereum Sepolia) |
| Intents registered | 59, served by 57 endpoints |
| Registration probes | 32 approved, 13 rejected at registration, 14 inconclusive - the node could not validate those on its own side, and each one's reason is in the `validation` array of the miner record. All 59 stay registered and routable |
| Epoch 136 (newest closed at the time of writing; epoch 137 was still filling at 08:55 UTC on 2026-12-07) | 47 intents scored, all 47 ranked, of the 133 intents the node graded: 1st on 4, 2nd or 3rd on 9 more, 20 of the 47 at or above 0.5 |
| Price | 10,000 μUSDC ($0.01) per call, the protocol minimum |
| Bond | 5,300,000 Test USDC base units ($5.30): `minerBond(6220)` = `quoteMinerBond(59)`, read by `eth_call` on Sepolia at block 12,284,652, and again at head block 12,287,781 on 2026-12-07, both returning 5,300,000 |
| Demo film | Two films on the project's channel; each page states its own runtime, which a re-cut can change. [VeriReceipt - zero-LLM miner, receipt-first (Telegraph Season II, Miners track)](https://www.youtube.com/watch?v=ktaVWpWj5Y0) is the Miners-track film: what the miner is, then a stored receipt opened in place, with its intent, upstream URL, raw digest, 2-of-3 quorum votes and fetch time. [VeriReceipt - zero-LLM verification miner on Telegraph (Season II demo)](https://www.youtube.com/watch?v=5O77YASBndE) is an earlier walkthrough on the same channel: one paid request from quote to receipt. |
| Uptime check | `GET https://verireceipt.onrender.com/health` returns 200 with per-upstream status |

Source: `GET https://devnode.telegraphprotocol.com/api/miners/6220` for the registration,
read at the time above. The per-intent rank list for an epoch is
`GET https://devnode.telegraphprotocol.com/scores?epoch=136` (`limit` up to 500, paged
with `offset`; 1,784 score rows for epoch 136 across 133 intents and 1,115 miners, scored
02:17 to 04:00 UTC on 2026-12-07; epoch 137 was still filling at 08:51 UTC and is not
counted as closed), and the registration verdicts are in the `validation` array of the
miner record.

About the registration split: the 13 rejections are a verdict from the node's first
probes, recorded against a fixed set of test questions at registration time. They are
not removed intents. Every one of the 59 stays registered and routable, and several of
the rejected ones carry a rank in epoch 136, with TVL 7th, gas price 13th and event
outcome 30th among them. Those three placements sit on scores under 0.01, so they say the
node graded the answer, not that the answer was strong. The 14 inconclusive intents were
queued and the node could not decide them on its own side - its record gives the last cause
for each (`not_loaded`, `ours` or `adapter`) - so their verdict is unset rather than failed,
and the fix for them is a re-run rather than a change on our side.

## The build that serves traffic, read 2026-12-07 08:27 UTC

The commit serving traffic at that read is `5eefa2a43ba344254ed889326ac7f817f4e82314`, which was
`main`'s tip at that moment. `GET https://verireceipt.onrender.com/health` is the authority on this: the
Render service reports the commit the running process was built from, so read it rather
than inferring the build from this file. The Vercel frontend serves its single-page HTML
at `/health` and the same JSON at `/api/health`.

`main` carries both lines: the judge-facing documentation (this README, `JUDGE.md`, and
the app's `/docs` page, which the frontend is built from) and every commit the miner was
built from. That endpoint reported `5eefa2a4` at 08:27 UTC on 2026-12-07, equal to the
`main` tip at that moment. The commits above it change no code the miner runs, so a later
deploy reports a new tip over the same build; read `/health` and compare it with the
commit that deploy was cut from. Every claim in this file about what the miner answers
was checked against the build that endpoint reports, not against a branch name.

## The proof in one command

Any answer, right now, without an account or a key:

```bash
BASE=https://verireceipt.onrender.com

# 1. Ask for a live number
curl -s "$BASE/v1/tvl?protocol=aave-v3"

# 2. Take receipt.receipt_id and receipt.raw_response_sha256 from the reply,
#    fetch the stored evidence bytes and hash them
curl -s "$BASE/receipts/rcpt_BMLRYAJC3CGBZ7QL9N4QHD5348/raw" | sha256sum
```

The digest printed by step 2 is the `raw_response_sha256` in step 1. On 2026-12-06
02:00 UTC that pair was `fdb59918964565e551e778018a42e21abbe580f875d7df8c57a9f1dea8ef04ea`
for a live Aave V3 TVL answer (`$12.25B`), served in 0.18 s.

What that proves: the bytes the answer was parsed from have not changed since the
answer was served. What it does not prove: that the upstream source is correct, that
the answer is relevant to the question, or that an evaluator will score it well.
Those are separate claims and the sections below keep them separate.

## What this is

VeriReceipt is one registered Telegraph provider (miner) plus the app that buys from it.

- **The miner** answers 59 Telegraph intents from primary sources: archive-RPC
  quorums for chain state, SEC EDGAR for filings, DeFiLlama for TVL, on-chain DEX
  pools for execution quotes, official ISO and weather feeds for grid and weather
  data. It parses, normalises and returns, and it never invents a value: when a
  source is down, slow or unparseable, the endpoint refuses with 400, 422, 502 or 504.
- **The Desk** (`desk/`) is an autonomous buyer. It takes the Telegraph engine's
  402 challenge, signs an escrow payment on the Sepolia Diamond, buys the answer,
  and verifies the purchase end to end before writing it to a public ledger.

The claim this project is built on: a network of data providers is only worth
something if a buyer can check what it got. A hash over stored bytes is the cheapest
check that survives the provider changing its mind.

![The Try page: a heading reading Try the miner, five checks, no wallet, over the first live check with its curl command and a Run live call button](docs/images/01-try-the-miner.png)

## What this is not

Not an LLM wrapper. There is no model, no prompt and no generated text in any answer
path, and the reachable set is enumerated rather than asserted: the miner's source names 145
fixed upstream hosts, plus 39 status pages and the host named in the question for five
intents, and none of them is a model, inference or embedding endpoint. The list, with the
grep that reproduces it, is in [`docs/answer-path-hosts.md`](docs/answer-path-hosts.md). The
same upstream state always yields the same answer.

## Call it

Every endpoint is `GET`, keyless and unauthenticated. Parameter names, enums and
refusal rules for all 57 endpoints are in [`miner.yaml`](miner.yaml), which is the
file the registry serves.

```bash
BASE=https://verireceipt.onrender.com

# On-chain transaction, with the chain named explicitly
curl "$BASE/v1/tx?tx_hash=0x6ed42787fef7f854a1e8c95924a2f68b6ec113f48e141e95fe2dda1393b27005&chain=ethereum"

# SEC EDGAR filings for one company over a period, optionally one form type
curl "$BASE/v1/filings?entity=Apple%20Inc&period=last%2012%20months&form_type=10-Q"

# DeFi TVL for a protocol or chain
curl "$BASE/v1/tvl?protocol=aave-v3"

# Block-pinned quote: sell exactly 1 ETH for USDC on Ethereum mainnet
curl "$BASE/v1/route?pair=ETH%2FUSDC"

# USD to one currency right now. currency is required, and the only values served are
# EUR, CAD and SEK (case-insensitive), the three FX_NOW_* contracts in the catalogue.
# No currency: 400 MISSING_PARAM. A well-formed code outside those three, such as XYZ:
# 422 NO_DATA. Anything that is not a 3-letter ISO-4217 code, such as EURO: 400
# INVALID_CURRENCY. Extra parameters are ignored, so currency=eur&extra=1 answers 200.
curl "$BASE/v1/fx-now?currency=EUR"

# Wholesale grid price for one node and interval
curl "$BASE/v1/grid-price?node_or_zone=TH_NP15_GEN-APND&interval_start=2026-11-19T00%3A00%3A00Z"

# Ethereum validator effective balance at the finalized state
curl "$BASE/v1/validator?validator_index=1"
```

A success reply always carries the same four fields, whatever the intent:

```json
{
  "answer": "Aave V3 has a total value locked of $12.25B ($12253590387.242193) as of 2026-12-06.",
  "verdict": "verified",
  "confidence": 1,
  "source": "DeFiLlama API (https://api.llama.fi/tvl/aave-v3)",
  "receipt": {
    "receipt_id": "rcpt_BMLRYAJC3CGBZ7QL9N4QHD5348",
    "intent": "TVL_LOOKUP_GENERAL",
    "upstream_url": "https://api.llama.fi/tvl/aave-v3",
    "raw_response_sha256": "fdb59918964565e551e778018a42e21abbe580f875d7df8c57a9f1dea8ef04ea",
    "quorum_votes": null,
    "fetched_at": "2026-12-06T01:59:45.480Z",
    "audit_url": "https://verireceipt.onrender.com/receipts/rcpt_BMLRYAJC3CGBZ7QL9N4QHD5348"
  }
}
```

That is a real reply, trimmed to the receipt block. `quorum_votes` is populated on
the intents that need agreement between sources (transaction lookup, validator
balance, cross-chain state) and null on single-source intents.

### Refusals, not guesses

| Input | Response |
| --- | --- |
| Malformed transaction hash | 200 with nothing measured: every transaction field null, verdict `unverified`, `reason_code` `INVALID_TX_HASH`, no receipt stored |
| A pair the build cannot bind to an on-chain quote | No `amount_out`; the body names the pair and lists the pairs it can quote (HTTP 400 today) |
| Grid interval that has not finished | 200 with the nearest finished interval, `interval_substitution` `latest_finished`, and the requested interval in `requested_interval_start` |
| Grid interval that does not start on the market's settlement boundary | 200 from the window that contains it, `interval_substitution` `containing_window`, and the requested instant in `requested_interval_start` |
| Validator index written non-canonically (`01`) | 400 `INVALID_VALIDATOR_INDEX` |
| Required upstream down, slow or unparseable | 502, naming the failed upstream |
| Upstream slower than the request budget | 504 for that request, never a stale value presented as fresh |

A judge can test the first four directly. The 502 and 504 paths cannot be triggered
from outside, because they depend on third-party sources; the contract is stated in
[JUDGE.md](JUDGE.md) so it can be checked in code instead.

## The receipt

A receipt is three things: a hash, the bytes it hashes, and a pointer to where those
bytes came from.

| Field | Meaning |
| --- | --- |
| `receipt_id` | Handle for the stored evidence. `GET /receipts/{id}` returns the receipt, `GET /receipts/{id}/raw` returns the exact bytes |
| `raw_response_sha256` | 64 lowercase hex characters, no `0x`, SHA-256 over those bytes |
| `upstream_url` | Where the bytes came from. Provenance, not a second source of truth |
| `fetched_at` | When the fetch happened |
| `quorum_votes` | Per-source agreement, on intents that require a quorum |

Verification is deliberately boring:

```bash
curl -s "$BASE/receipts/$RECEIPT_ID/raw" | sha256sum
# compare with receipt.raw_response_sha256
```

![A live transaction lookup with verdict verified, confidence 1, source archive RPC quorum 2-of-3, and the receipt block showing the receipt id, upstream URL and response SHA-256](docs/images/02-receipt-verified.png)

Re-fetching `upstream_url` is not the check. Live sources change between calls; the
point of storing the bytes is that the check gives the same answer tomorrow. The raw
response also carries an `x-raw-sha256` header with the same digest.

Evidence survives deploys. Receipts live in a mounted disk at `SQLITE_PATH`
(`/var/data/verireceipt.sqlite`), and the original bytes for the ledger purchases are
committed under [`docs/proofs/`](docs/proofs) with a manifest that records, for each
one, whether it is a byte-identical fixture, a hash-verified rebuild, or not recoverable.
All seven recoverable sets were re-hashed against that manifest on 2026-12-06 and match.

![The Receipts Ledger page: three receipts collected in this browser session, each a transaction lookup with its timestamp, an API live badge and the service health panel below](docs/images/03-receipts-ledger.png)

## The 59 intents

Registered set, grouped by what the data is. Every intent maps to exactly one
endpoint except the three FX pairs, which share `/v1/fx-now` and are selected by
`currency=EUR`, `currency=CAD` or `currency=SEK`. All 59 are registered and
routable; the registration-probe split is explained above.

| Domain | Intents | Endpoints |
| --- | --- | --- |
| Chain and on-chain state | `ONCHAIN_TX_LOOKUP_GENERAL`, `GAS_PRICE_GENERAL`, `WALLET_BALANCE_CHECK_GENERAL`, `TOKEN_TOTAL_SUPPLY_VERIFY_GENERAL`, `TOKEN_HOLDER_COUNT_GENERAL`, `ONCHAIN_METRIC_VERIFY_GENERAL`, `CROSS_CHAIN_STATE_VERIFY_GENERAL`, `LIQUIDITY_DEPTH_VERIFY_GENERAL`, `ASSET_RESERVE_ATTESTATION_GENERAL`, `VALIDATOR_PERFORMANCE_VERIFY_GENERAL` | `/v1/tx`, `/v1/gas-price`, `/v1/balance`, `/v1/token-supply`, `/v1/token-holders`, `/v1/onchain-metric`, `/v1/cross-chain-state`, `/v1/liquidity`, `/v1/reserve-attestation`, `/v1/validator` |
| Markets and execution | `CRYPTO_PRICE_USD`, `CRYPTO_YIELD_RATE_GENERAL`, `OPTIMAL_EXECUTION_ROUTE_GENERAL`, `WASH_TRADING_DETECTION_GENERAL`, `MINING_HASHPRICE_VERIFY_GENERAL`, `TVL_LOOKUP_GENERAL`, `STOCK_PRICE_US_EQUITY`, `FINANCIAL_DATA_GENERAL`, `MACRO_ECONOMIC_INDICATOR_GENERAL`, `CURRENCY_EXCHANGE_CONVERT`, `FX_NOW_CAD`, `FX_NOW_EUR`, `FX_NOW_SEK` | `/v1/crypto-price`, `/v1/yield`, `/v1/route`, `/v1/wash-trading`, `/v1/mining-hashprice`, `/v1/tvl`, `/v1/stock-price`, `/v1/financial-data`, `/v1/macro`, `/v1/fx`, `/v1/fx-now` |
| Filings, registry, corporate | `REGULATORY_FILING_MONITOR_GENERAL`, `CORPORATE_REGISTRY_LOOKUP_GENERAL`, `VENDOR_VERIFY_GENERAL`, `PAYMENT_METHOD_VERIFY_GENERAL`, `RETURN_POLICY_VERIFY_GENERAL` | `/v1/filings`, `/v1/corporate-registry`, `/v1/vendor-verify`, `/v1/payment-method`, `/v1/return-policy` |
| Security and risk | `CVE_LOOKUP_CVSS`, `VULNERABILITY_TRIAGE_GENERAL`, `MALWARE_DETECTION_HASH`, `THREAT_INTELLIGENCE_INDICATOR`, `URL_SCAN_VERDICT`, `URL_SAFE_GENERAL`, `EMAIL_SECURITY_GENERAL`, `SSL_VERIFICATION_CERT`, `DNS_RECORD_LOOKUP_GENERAL`, `SECURITY_REVIEW_GENERAL`, `SANCTIONS_SCREENING_MATCH_GENERAL`, `TRANSACTION_RISK_GENERAL`, `CODE_PATCH_VERIFY_GENERAL`, `API_HEALTH_CHECK_GENERAL`, `SERVER_UPTIME_MONITOR_GENERAL`, `SLA_COMPLIANCE_GENERAL` | `/v1/cve`, `/v1/vulnerability-triage`, `/v1/malware-hash`, `/v1/threat-indicator`, `/v1/url-scan`, `/v1/url-safe`, `/v1/email-security`, `/v1/ssl`, `/v1/dns`, `/v1/security-review`, `/v1/sanctions-screen`, `/v1/transaction-risk`, `/v1/code-patch`, `/v1/api-health`, `/v1/server-uptime`, `/v1/sla-compliance` |
| Power, weather, physical | `GRID_POWER_PRICE_GENERAL`, `WEATHER_FORECAST_GENERAL`, `WEATHER_FORECAST_VERIFY_GENERAL`, `WEATHER_CHECK_TEMPERATURE`, `AIR_QUALITY_INDEX_GENERAL`, `STORM_ALERT_GENERAL`, `SENSOR_TELEMETRY_VERIFY_GENERAL` | `/v1/grid-price`, `/v1/weather-forecast`, `/v1/weather-history`, `/v1/weather-check`, `/v1/air-quality`, `/v1/storm-alert`, `/v1/sensor-telemetry` |
| News, research, places, events | `NEWS_HEADLINES_GENERAL`, `NEWS_SEARCH_GENERAL`, `ACADEMIC_SEARCH_GENERAL`, `IP_GEOLOCATION_GENERAL`, `ROUTE_ETA_GENERAL`, `TRAVEL_DISRUPTION_GENERAL`, `SPORTS_SCORE_GENERAL`, `EVENT_OUTCOME_RESOLUTION_GENERAL` | `/v1/news-headlines`, `/v1/news-search`, `/v1/academic-search`, `/v1/ip-geolocation`, `/v1/route-eta`, `/v1/travel-disruption`, `/v1/sports-score`, `/v1/event-outcome` |

Some intents are answered from more than one source rather than copied from one:
transaction lookup and validator balance need a quorum, cross-chain state needs two
chains, and the risk and security intents combine a feed with a rule set. On those,
the receipt hashes the aggregated evidence and `quorum_votes` records what each leg
returned.

## How it works

```text
caller or Telegraph engine
  |
  |  GET /v1/<endpoint>?<params>
  v
[ Fastify server ] --route--> [ intent handler ]
                                     |
                                     |  fetch, per-source deadline
                                     v
                            [ upstream sources ]
                            archive RPC quorum, SEC EDGAR,
                            DeFiLlama, DEX pools, ISO and weather feeds
                                     |
                                     |  raw bytes
                                     v
                            SHA-256 over those bytes
                                     |
                 +-------------------+-------------------+
                 |                                       |
                 v                                       v
     answer + receipt to caller          [ receipt store ] SQLite on a mounted
                                         disk, survives deploys
                                                         |
                                           GET /receipts/<id>/raw
                                                         v
                             judge: sha256sum == receipt.raw_response_sha256
```

The pieces:

| Path | What lives there |
| --- | --- |
| `src/server.ts` | Fastify app, route table, health, receipt read endpoints |
| `src/handlers/` | One handler per intent, a file each: fetch, parse, refuse, receipt |
| `src/core/` | Receipt store, evidence pins and restore, RPC helpers, deadlines, errors |
| `src/data/` | Reference data: chains, sources, category maps |
| `src/buyer/`, `src/visitor/` | The in-app buyer and the browser probe path |
| `desk/` | The autonomous Desk agent: escrow, policy, verification, ledger |
| `frontend/` | The Vercel app: landing, dashboard, receipts, benchmarks, status, docs, try, research |
| `docs/` | Design notes and committed proof bytes, one file per hard decision |
| `tests/` | the Vitest suite, 584 `*.test.ts` files (counted 2026-12-17) |

Deploy: the miner runs on Render from `render.yaml` (build `npm ci && npm run build`,
start `node dist/server.js`, health check `/health`, 1 GB disk at `/var/data`). The
frontend deploys to Vercel from `main`. Secrets (`DESK_PAYER_PRIVATE_KEY`,
`SEC_USER_AGENT`) are set in the Render dashboard and never in the repo.

## Telegraph integration

Everything below is on Telegraph testnet, Ethereum Sepolia (chainId 11155111).

| | |
| --- | --- |
| Registration | `6220`, created by `updateMiner(6205, ...)` in [tx `0x083b6a…7c24`](https://eth-sepolia.blockscout.com/tx/0x083b6aa1d130e241bc8a57c82fb7098ef35b902d14fa1e0c24dee5fcdd7f7c24), block 12229044, 2026-11-28 08:54 UTC |
| Owner and fee address | `0xf76e6B0920e9332fF4410f6dD53F01722AbC71a3` |
| Diamond | `0x72a70e949362670Bf8bceAd24eFC5b8f950aa08b` |
| Registered YAML | [`miner.yaml` @ `30780baf`](https://raw.githubusercontent.com/mohamedwael201193/verireceipt/30780baf2526d4b1f74583d3e804a2f50019e072/miner.yaml), SHA-256 `c334c69c…a9ad9`, the same `yaml_hash` the node reports |
| Floor price | `min_price_usdc = 10000`, the protocol minimum (node record, `GET /api/miners/6220`) |
| Bond | $5.30 Test USDC: `minerBond(6220)` = 5,300,000 base units, read on chain 2026-12-06; `quoteMinerBond(59)` returns the same |
| Miner id / slug | `774921` / `verireceipt` |

`updateMiner` keeps the owner, fee address, project name and YAML id, closes the
previous registration and issues a new one. This wallet has twelve registrations: 6150,
6152, 6160, 6171, 6174, 6176, 6177, 6181, 6188, 6196 and 6205 are all `deregistered`, and
6220 is the active one.

Two identifiers are easy to confuse: `6220` is the network registration, `774921` is
the YAML miner id inside `miner.yaml`. They are not the same number and neither is a
slug.

## The Desk: buying through Telegraph escrow

`desk/` is a separate package with its own lockfile. It shares two helpers with the miner
(`src/core/shapedFields`, `src/config/chains`) and otherwise buys from it the way any outside
caller would, through the network.

![The Mission Desk: mission tabs for the seven claimed missions, one-click scenarios, and the live execution stream panel](docs/images/04-mission-desk.png)

One run:

1. Reads the escrow balance (`GET /v1/ledger/account/{address}`).
2. Takes the node's 402 challenge for `POST /engine/v1/ask/774921`.
3. Refuses to sign unless the payment matches one flat call (10,000 μUSDC) and stays
   inside the Desk's daily cap and the escrow's `available`.
4. Signs the escrow template with EIP-191 and resends with `X-PAYMENT`.
5. Verifies the purchase: `X-PAYMENT-RESPONSE` matches what was signed, `keccak256`
   of the node's signal payload re-derives the signal hash, the engine's value equals
   the miner's answer, and `sha256` of `/receipts/{id}/raw` equals the receipt's
   `raw_response_sha256`.
6. Appends the row to `desk/ledger/purchases.jsonl`, which the dashboard shows under
   Receipts, Escrow Purchases.

```bash
cd desk && npm ci
npm test                                             # unit tests
DESK_SECRETS_FILE=/path/to/env.txt npm run purchase  # real escrow purchases, testnet
npm run verify                                       # re-verify the ledger from public data
npm run export                                       # copy the ledger into the frontend
```

The ten rows in the ledger are all 2026-11-21 and were run by the operator against
this miner, so the file itself shows both the date and the payer.

Escrow has no per-call transaction: each call is billed once in its epoch's ledger
root. `npm run verify -- --write` records the epoch delivery proof
(`GET /v1/blocks/{epoch}/deliveries/{receipt_hash}`) once the node has that epoch's
block. The official response also carries a Merkle `proof` and `deliveries_root`; the
ledger stores the root and the proof length and shape-checks the live proof. The
leaf hash algorithm is not in the protocol documentation we read, so there is no proof
walker here: inventing one would be worse than saying so.

## What is measured, and what is claimed

| Claim | Status | Where to check |
| --- | --- | --- |
| 59 intents registered and active | Measured 2026-12-06 | Node record 6220 |
| Registration probes: 32 approved, 13 rejected, 14 unprobed | Measured 2026-12-06 | Node record `validation` |
| 57 endpoints, one per intent except `/v1/fx-now` | Measured | `miner.yaml` |
| Ranked on 46 intents in epoch 131, 1st on 5 | Measured 2026-12-06 11:17 to 13:03 UTC | `GET /scores?epoch=131` |
| A live receipt recomputes to its digest | Measured 2026-12-06 | Command above |
| 10 escrow purchases, all 2026-11-21, $0.10 testnet | Measured | `desk/ledger/purchases.jsonl` |
| 7 of those 10 re-verify from stored bytes | Re-hashed 2026-12-06 | `docs/proofs/ledger-evidence/manifest.json`, bytes beside it |
| No model endpoint in the answer path | Enumerated 2026-12-06 | `docs/answer-path-hosts.md` |
| A top network score | Not guaranteed | Scores move every epoch |

About the ranks: a rank is relative to whoever else answered that intent in the epoch,
and the score beside it is the evaluator's quality measure. Several intents rank us
1st at a low score because every provider scored low there. Read the two columns
together, not the rank alone.

## Limits

- **`OPTIMAL_EXECUTION_ROUTE` is judgment-kind.** The quote is block-pinned and
  receipted. The evaluator's criteria are not public, so a placement is not promised.
- **Feed-dependent intents move.** Grid, weather, air quality and storm scores follow
  which feeds are reachable and fresh in that epoch.
- **Direct calls are unbilled and not rate-limited per IP today.** Paid calls go
  through the Telegraph engine's escrow rail. Sponsoring free checks for outside
  visitors is designed but not shipped.

## Run it locally

```bash
npm ci
npm run build
npm start          # Fastify on PORT, default 10000
npx tsc -p tsconfig.json --noEmit   # the build's typecheck; the same check npm run build runs
```

Run the tests on Node 24. The prebuilt `better-sqlite3` binding in the lockfile
targets Node 24; under Node 20 the grid tests fail at `new Database` with a
`NODE_MODULE_VERSION` mismatch. Production is unaffected: Render rebuilds the binding
natively for its own Node version during `npm ci`. Do not run
`npm rebuild better-sqlite3` locally, other test runs depend on the Node 24 binding.

Environment, all optional for local runs:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `10000` | Listen port |
| `SQLITE_PATH` | local file | Receipt store |
| `TELEGRAPH_NODE_URL` | `https://devnode.telegraphprotocol.com` | Node used by the Desk |
| `TELEGRAPH_DIAMOND` | `0x72a70e…08b` | Escrow contract |
| `DESK_PAYER_PRIVATE_KEY` | none | Desk signer. Render dashboard only, never in the repo |
| `SEC_USER_AGENT` | none | Required by SEC EDGAR fair-access policy |

## Evidence index

| What | Where |
| --- | --- |
| Independent verification guide | [`JUDGE.md`](JUDGE.md) |
| Developer walkthrough: what each intent answers, and how one request becomes a receipt | [`docs/telegraph-developer-walkthrough.md`](docs/telegraph-developer-walkthrough.md) |
| Design notes, one per hard decision | [`docs/`](docs) |
| Every outbound host the miner can reach | [`docs/answer-path-hosts.md`](docs/answer-path-hosts.md) |
| Committed proof bytes and manifest | [`docs/proofs/`](docs/proofs) |
| Desk purchase ledger | [`desk/ledger/purchases.jsonl`](desk/ledger/purchases.jsonl) |
| Desk policy and gate rules | [`desk/POLICY.md`](desk/POLICY.md), [`desk/GATE.md`](desk/GATE.md) |
| Committed evaluator pair sets | [`data/eval-pairs/`](data/eval-pairs) |
| Registered provider file | [`miner.yaml`](miner.yaml) |

## License

MIT. See [LICENSE](LICENSE).
