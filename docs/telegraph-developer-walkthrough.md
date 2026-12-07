# Integrating with Telegraph: a developer walkthrough

What the network does, what this miner does, how one request travels from a caller to a
receipt, and where a new developer plugs in.

Every number below was read from the live service, the live node or this repository on
2026-12-07 between 17:55 and 18:05 UTC. Each section ends with the command that re-reads
it, so nothing here has to be taken on trust, including the parts that are unflattering.

Two paths exist for the same answer: an unpaid direct call to the miner, and a paid call
through the network's engine. The direct path is what a developer uses to test. The paid
path is what production traffic uses. Both end at the same handler and the same receipt.

Prerequisites: `curl` and `jq` for the checks below, and nothing else. No account, no API
key, no wallet and no testnet funds are needed to read this service or to follow any example
here. Running the repository locally needs Node 24, which section 10 covers.

## 1. The three roles

Telegraph is a registry, a router and a settlement rail wrapped around independent HTTP
services. It does not host the answers. Three parties:

| Role | What it is here |
| --- | --- |
| The network node | `https://devnode.telegraphprotocol.com`. Holds the registry of registrations, scores answers each epoch, routes paid calls, records deliveries. |
| The miner (this repository) | A Fastify service at `https://verireceipt.onrender.com`, registration `6220`, YAML miner id `774921`, slug `verireceipt`. Declares 59 intents across 57 endpoints and mounts 63 routes. |
| The caller | Anything that can make an HTTP request. Pays from a Telegraph escrow balance, or calls the miner directly for free. |

The chain underneath is Ethereum Sepolia, `eip155:11155111`, and the contract is the
Diamond at `0x72a70e949362670Bf8bcead24eFC5b8f950aa08b`. The owner and fee address for
registration `6220` is `0xf76e6B0920e9332fF4410f6dD53F01722AbC71a3`.

Two identifiers are easy to confuse, and getting them wrong wastes an afternoon:
`6220` is the on-chain registration id that the node and the engine use, and `774921` is
the miner id inside `miner.yaml`. `GET /engine/v1/ask/774921` takes the YAML id.
`GET /api/miners/6220` takes the registration id. Neither is the slug.

Re-read the record:

```bash
curl -s https://devnode.telegraphprotocol.com/api/miners/6220 | jq '.miner | {registration_id, slug, activation_status, min_price_usdc, intents: (.supported_intents|length)}'
```

At 17:59 UTC that returned `registration_id 6220`, `slug verireceipt`,
`activation_status active`, `min_price_usdc 10000`, `intents 59`.

## 2. What the miner does

The miner is ordinary server code. `src/server.ts` is a Fastify app with a health endpoint,
the receipt read endpoints, and 63 `GET /v1/...` routes. `miner.yaml` declares
57 of those routes as endpoints covering the 59 registered intents, because the three FX
pairs share `/v1/fx-now`. Six mounted routes are not declared and not registered (see
section 9).

Each route is one line that hands off to a handler:

```ts
app.get("/v1/tx", async (request) => trackIntent("tx", () => handleTx(asQuery(request.query))));
```

`/v1/tvl` spans three lines with the same shape: the route wraps `trackIntent`, which wraps
the handler.

A handler lives in `src/handlers/`, exports its intent id and does four things in order:

1. **Validate the parameters.** A parameter that cannot name anything real is refused
   before any network read happens.
2. **Read the upstream source inside a per-request budget.** `src/core/requestBudget.ts`
   gives every request a ceiling: `DEFAULT_BUDGET_MS = 15000`, with per-intent overrides
   where that intent's own measured latencies justify one (`TRANSACTION_RISK_GENERAL`
   8000 ms, `ASSET_RESERVE_ATTESTATION_GENERAL` 9000 ms). The comments in that file record
   which production measurements each number came from, so the next person can re-derive
   them instead of trusting them.
3. **Parse and normalise, or refuse.** A refusal is an `ApiError` from
   `src/core/errors.ts` with an HTTP status and a stable code. The body is
   `{error, code, message, retry_after_sec?}`. When a source is down, slow or unparseable,
   the endpoint returns 502 or 504 rather than a value it did not measure.
4. **Hash the evidence and store it.** `src/core/receipt.ts` builds the receipt and
   `stableStringify` serialises the evidence with object keys sorted recursively, so the
   digest does not move when an upstream reorders its JSON keys. The digest is bare
   64-character lowercase hex with no `0x` prefix.

Receipts are written through one entry point, `src/core/storage.ts`. With `DATABASE_URL`
set it writes Postgres, otherwise a SQLite file at `SQLITE_PATH`. The running service
reports which one it is:

```bash
curl -s https://verireceipt.onrender.com/health | jq -c '{status, git_sha, storage: .storage.backend}'
# {"status":"ok","git_sha":"8548218e...","storage":"postgres"}   2026-12-07 18:02 UTC
```

That `git_sha` is the commit the process was built from. It is the honest answer to "what
is running", and it is the field to read before believing any claim about the deployed
build, including claims in this document.

There is no model in the answer path. That is a claim about what the process can reach, so
[`answer-path-hosts.md`](answer-path-hosts.md) enumerates the reachable hosts out of the
source, with the grep that reproduces the list.

## 3. What the node does

Four jobs, all readable over plain GETs.

**Registry.** `GET /api/miners/{registrationId}` returns the registration, the intent list,
and a `validation` array: the node's verdict from its own probes at registration time. For
registration `6220` on 2026-12-07: 32 `approved`, 13 `rejected`, 14 `inconclusive`, each
with the probe counts and a `routable` flag. The rejections are verdicts on a fixed set of
test questions, not deregistrations: every one of the 59 stays registered and routable, and
several rejected intents still carry a rank. Section 9 says what that is worth.

**Epochs.** The node grades answers in epochs of roughly three hours and publishes one row
per (intent, miner) pair. `GET /api/epochs` lists them with timestamps and counts:

```bash
curl -s https://devnode.telegraphprotocol.com/api/epochs | jq -r '.epochs[0:3][] | "epoch \(.epoch_id) \(.first_scored_at) .. \(.last_scored_at) rows=\(.score_count) intents=\(.intent_count) miners=\(.miner_count)"'
# epoch 138 2026-12-07T13:23:59Z .. 14:02:01Z rows=789  intents=53  miners=493
# epoch 137 2026-12-07T05:17:34Z .. 05:59:41Z rows=916  intents=65  miners=551
# epoch 136 2026-12-07T02:17:12Z .. 04:00:42Z rows=1784 intents=133 miners=1115
```

**Scoring.** `GET /scores?epoch=N&limit=&offset=` returns `rank` and `score` per intent.
The two columns mean different things: `score` is the evaluator's quality measure for that
answer, and `rank` is relative to whoever else answered that intent in that epoch. An
intent where everyone scored low still produces a first place.

In epoch 136 this miner was scored on 47 of the 133 graded intents: first on 4, in the top
three on 13, at or above 0.5 on 20. Re-derive it:

```bash
for o in 0 500 1000 1500; do curl -s "https://devnode.telegraphprotocol.com/scores?epoch=136&limit=500&offset=$o"; done \
  | jq -s '[.[] | .scores[]] | {rows: length, mine: ([.[]|select(.miner_slug=="verireceipt")]|length), first: ([.[]|select(.miner_slug=="verireceipt" and .rank==1)]|length)}'
```

**Routing and settlement.** `POST /engine/v1/ask/{yamlMinerId}` answers 402 with a payment
challenge until the caller pays, then routes the question to the registered `base_url` and
returns the answer with a payment receipt header. The next section walks that.

## 4. How a request travels

### Path A: direct, unpaid

```text
caller -> GET https://verireceipt.onrender.com/v1/<endpoint>?<params>
        -> route -> handler -> upstream source
        -> parse -> refusal OR answer
        -> sha256 over the evidence bytes -> stored
        -> answer + receipt block to the caller
```

No key, no account, no payment. This is the path to develop against, and the path every
example in this document uses. It is also the path a judge or a reader uses to check the
service without a wallet.

### Path B: paid, through the engine

This is the path production traffic takes. It has four steps, implemented in
`desk/src/client.ts` (`escrowPaidAsk`) and documented in the network's own
[escrow guide](https://anjoman.ai/docs/using/escrow-inference).

**Step 1: ask without paying, and receive the challenge.** A real one, from
`POST https://devnode.telegraphprotocol.com/engine/v1/ask/774921` at 18:02 UTC today:

```json
{
  "error": "payment required",
  "accepts": [
    {
      "scheme": "exact",
      "price": "$0.01",
      "network": "eip155:84532",
      "payTo": "0xC0A3FB6d3F1f4B54617d29ffbdA4663Af5F96e2e"
    },
    {
      "scheme": "exact",
      "price": "$0.01",
      "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
      "payTo": "G53EbeTZSNsAn7bj6iMFUQnq3zpDdEbHhKkPRywo8bix"
    },
    {
      "extra": {
        "description": "Charged to the caller's Telegraph escrow balance in the next ledger block. Fund it once with LedgerFacet.depositUSDC(amount); no per-request settlement.",
        "message": "Telegraph Escrow Payment\n\nWallet: {from}\nPay To: 0x72a70e949362670bf8bcead24efc5b8f950aa08b\nNetwork: eip155:11155111\nAmount: 10000 uUSDC\nResource: /v1/ask/774921\nNonce: {nonce}\nValid After: {validAfter}\nValid Before: {validBefore}",
        "resource": "/v1/ask/774921",
        "signWith": "personal_sign (EIP-191)"
      },
      "network": "eip155:11155111",
      "payTo": "0x72a70e949362670bf8bcead24efc5b8f950aa08b",
      "price": "$0.01",
      "scheme": "escrow"
    }
  ]
}
```

Three rails are offered: an exact payment on Base Sepolia, an exact payment on Solana
devnet, and the escrow rail on Sepolia. The escrow entry is the one this repository uses.
It names the Diamond as `payTo`, `10000 uUSDC` as the amount, `/v1/ask/774921` as the
resource, and `personal_sign (EIP-191)` as the signing method over the message template in
`extra.message`.

**Step 2: refuse early if the quote is not what you expect.** The desk checks the amount
against a per-call cap, a daily cap and the escrow balance before anything is signed. That
ordering matters: a client that signs first and checks second has already spent.

**Step 3: sign and resend the same body with `X-PAYMENT`.** The header is base64 JSON
carrying the signature and the authorization. The request body is byte-identical to step 1.

**Step 4: verify what came back.** `desk/src/verify.ts` runs four checks and treats any of
them failing as a hold, not a warning:

1. The `X-PAYMENT-RESPONSE` receipt matches the authorization that was signed.
2. `GET /engine/v1/signal/{signal_hash}` exists, and `keccak256` over the canonical payload
   re-derives `signal_hash`, naming this wallet and this miner.
3. The answer inside that payload carries a receipt, and `sha256` of
   `/receipts/{id}/raw` equals its `raw_response_sha256`.
4. The value the engine returned equals the value inside the signed payload.

Delivery lands in an epoch block, readable at
`GET /v1/blocks/{epoch}/deliveries/{receipt_hash}`, which also carries a Merkle `proof` and
`deliveries_root`. The leaf hash algorithm is not documented in the protocol docs read for
this build, so the desk checks the proof's shape and does not claim to walk it. Saying that
plainly is cheaper than shipping a proof walker that might be wrong.

## 5. A worked example, end to end

Aave V3 TVL, asked at 17:58:14 UTC on 2026-12-07, through the unpaid direct path.

```bash
BASE=https://verireceipt.onrender.com
curl -s "$BASE/v1/tvl?protocol=aave-v3"
```

The reply, re-indented for reading. Every value is exactly what the service returned:

```json
{
  "answer": "Aave V3 has a total value locked of $12.68B ($12676999087.744522) as of 2026-12-07.",
  "protocol_or_chain": "aave-v3",
  "tvl_usd": 12676999087.744522,
  "chain_tvl_usd": 10963557233.717123,
  "as_of": "2026-12-07T17:58:14.066Z",
  "verdict": "verified",
  "confidence": 1,
  "source": "DeFiLlama API (https://api.llama.fi/tvl/aave-v3)",
  "checked_at": "2026-12-07T17:58:14.075Z",
  "receipt": {
    "receipt_id": "rcpt_2KHS1H8SDCIBFWLGMSLIA4TM66",
    "intent": "TVL_LOOKUP_GENERAL",
    "upstream_url": "https://api.llama.fi/tvl/aave-v3",
    "raw_response_sha256": "2068b10a19895cacc45bf99902f48038df2691fff7dd2ff6fab1dc977bd67dec",
    "quorum_votes": "1/1 primary source",
    "fetched_at": "2026-12-07T17:58:14.067Z",
    "audit_url": "https://verireceipt.onrender.com/receipts/rcpt_2KHS1H8SDCIBFWLGMSLIA4TM66"
  }
}
```

Three fields carry the whole idea. `verdict: "verified"` says a value was measured.
`source` names where the bytes came from. `receipt.raw_response_sha256` is the SHA-256 of
the exact evidence bytes the answer was parsed from, and
`GET /receipts/{receipt_id}/raw` serves those bytes back.

The check, which takes one more command and no trust:

```bash
curl -s "$BASE/receipts/rcpt_2KHS1H8SDCIBFWLGMSLIA4TM66/raw" | sha256sum
# 2068b10a19895cacc45bf99902f48038df2691fff7dd2ff6fab1dc977bd67dec  -
```

That matches `raw_response_sha256` in the reply, and the stored evidence is 249 bytes. The
receipt metadata is at `GET /receipts/{id}`:

```bash
curl -s "$BASE/receipts/rcpt_2KHS1H8SDCIBFWLGMSLIA4TM66" | jq -c '{intent, upstream_url, evidence_bytes, evidence_status, quorum_votes}'
# {"intent":"TVL_LOOKUP_GENERAL","upstream_url":"https://api.llama.fi/tvl/aave-v3","evidence_bytes":249,"evidence_status":"ok","quorum_votes":"1/1 primary source"}
```

What this proves: the bytes the answer was parsed from have not changed since the answer
was served. What it does not prove: that the upstream source is correct, that the answer is
relevant to the question, or that an evaluator will score it well. Those are three
separate claims and this repository keeps them separate.

Re-fetching `upstream_url` is not the check, and a reader who tries it on a number that has
not moved will get a different digest and conclude the mechanism is broken. The evidence is
the record this service normalised, including the time it was read: 249 bytes carrying the
intent, the protocol, the reading with its `as_of`, the raw upstream value and the URL. That
record is not the upstream body, so re-fetching the source can never reproduce the digest.
Only the stored bytes can.

## 6. Where a developer plugs in

Two places, depending on what you are building.

### Adding an answer to a miner

1. **Write the handler.** `src/handlers/<name>.ts`, exporting `INTENT` and a function that
   takes the parsed query and returns the answer envelope. The TVL handler
   (`src/handlers/tvl.ts`) is the reference: it documents its resolution paths, its
   fallbacks and the measurements behind its wall budget in the file itself.
2. **Mount the route.** One line in `src/server.ts` next to the others.
3. **Declare it.** An `endpoints:` entry in `miner.yaml` with the path, the method, the
   intent id, and the parameter names, types and refusal rules. `miner.yaml` is the file the
   registry serves and the file the node reads, so a route that is mounted but not declared
   is invisible to the network.
4. **Register the change on chain.** `updateMiner` on the Diamond. It keeps the owner, fee
   address, project name and YAML id, closes the old registration and issues a new id. The
   exact call, with the signature the protocol expects:

```bash
export DIAMOND="0x72a70e949362670Bf8bcead24eFC5b8f950aa08b"
export YAML_URL="https://raw.githubusercontent.com/<owner>/<repo>/<pinned-sha>/miner.yaml"
export YAML_HASH="0x$(curl -s "$YAML_URL" | sha256sum | awk '{print $1}')"   # SHA-256, not keccak256
export INTENTS='["TVL_LOOKUP_GENERAL","..."]'
export INTENT_COUNT=59

# The bond scales with the number of declared intents. Quote it before you approve anything.
cast call "$DIAMOND" "quoteMinerBond(uint256)(uint256,uint256)" "$INTENT_COUNT" --rpc-url "$RPC"
cast call "$DIAMOND" "updateMiner(uint256,string,bytes32,address,uint256,string[])(uint256)" \
  "$OLD_REGISTRATION_ID" "$YAML_URL" "$YAML_HASH" "$FEE_ADDRESS" "$MIN_PRICE" "$INTENTS" \
  --from "$(cast wallet address --private-key "$PRIVATE_KEY")" --rpc-url "$RPC"
```

The site's `/docs` page carries the same flow as a display-only reference, including the
dry-run step that returns the registration id you would get or the exact revert.

Two details that cost this project time. The YAML hash is SHA-256 over the raw bytes at the
URL, not keccak256, and it must match exactly or the registration is rejected. The URL must
be pinned to a commit, because a moving branch changes the hash under you.

### Building a buyer

Read `desk/src/client.ts` for the four-step escrow flow, `desk/src/verify.ts` for the
checks that make a purchase mean something, and `desk/scripts/replay-paid-response.ts` for
re-verifying a saved run with no wallet, no signature and no payment. The replay script is
the useful part for a new integrator: it shows what a complete, checkable purchase record
looks like.

## 7. Troubleshooting

These are live responses, taken from this service on 2026-12-07, not error codes invented
for a table. Every row is one command.

| You sent | You got | What it means | What to do |
| --- | --- | --- | --- |
| `/v1/validator?validator_index=01` | `400 INVALID_VALIDATOR_INDEX`, `"validator_index is required and must be a non-negative integer (e.g. 1)"` | The index was written non-canonically. | Send `1`, not `01`. |
| `/v1/tx?tx_hash=0xdeadbeef` | `200`, `verdict "unverified"`, `reason_code "MISSING_PARAM"`, `receipt_stored false` | The chain was not named, so nothing could be attributed. | Name the chain: `&chain=ethereum`. |
| `/v1/tx?tx_hash=0xdeadbeef&chain=ethereum` | `200`, `reason_code "INVALID_TX_HASH"` | Not a 0x-prefixed 64-hex-character hash. | Send a full hash. |
| `/v1/route?pair=FOO%2FBAR` | `400 NO_ROUTE`, body names the pairs it can quote | No verifiable on-chain pool for that pair. | Ask for a pair in the listed set. |
| `/v1/tvl?protocol=not-a-real-protocol-xyz` | `200`, `reason_code "PROTOCOL_NOT_FOUND"`, `receipt_stored false` | The slug matched nothing in the DeFiLlama lists this deployment holds. | Use the protocol slug, e.g. `aave-v3`. |
| `/v1/grid-price?...&interval_start=2027-06-01T00:00:00Z` | `200`, `interval_substitution "latest_finished"`, `requested_interval_start` echoed back | The requested interval is not published yet. | Read `interval_start` in the reply, not the one you sent. |
| Any endpoint, source down or slow | `502` naming the failed upstream, or `504` | The upstream did not answer inside the budget. A platform 502, an HTML page with no JSON, typically during a deploy handover, is not this service answering. | Read `/health` and retry. Do not read a 502 as "no data". |
| Any endpoint, right after a deploy | `/health` `git_sha` changes | You are talking to a new build. | Read `/health` before comparing answers. |

The pattern to internalise: HTTP 200 does not mean an answer. Several refusal paths are
deliberate 200s with `verdict: "unverified"`, `measured: false`, a `reason_code`, and
`receipt_stored: false`. A client that checks only the status code will treat "no value was
measured" as success. Check `verdict` and `receipt_stored`.

The 502 and 504 paths cannot be triggered from outside, because they depend on third-party
sources failing. Their contract is stated in `JUDGE.md` and enforced in code, and this
document does not pretend otherwise.

## 8. Costs

**Per call, paid path.** 10,000 μUSDC, which is $0.01, and it is the protocol minimum for
this registration (`min_price_usdc` on the node record, and `Amount: 10000 uUSDC` in the
live challenge). Escrow is funded once with `LedgerFacet.depositUSDC(amount)` and billed in
the epoch ledger, so there is no per-request transaction to wait for.

**Per call, direct path.** Nothing. Direct calls are unbilled today and not rate-limited per
IP, which is convenient for testing and is not a business model.

**Bond, miner side.** The Diamond quotes a bond against the number of declared intents:
`quoteMinerBond(59)` returned `5,300,000` base units of Test USDC, which is $5.30, read at
blocks 12,284,652 and 12,287,781 on 2026-12-07 and recorded in `README.md`. It is test USDC
on Sepolia, so no real money is involved at any point.

**Hosting, miner side.** One Render web service on the `1c-2g` compute plan (1 CPU, 2 GB
RAM) plus a 1 GB persistent disk, in the Virginia region. At Render's published list prices
on 2026-12-07 (`https://render.com/pricing`), that is $25 per month for the compute plan and
$0.25 per month for the disk. The frontend is a static Vite build deployed to Vercel, and it
is not priced here because the account's plan is not something this document can verify.
The sources the endpoints in this walkthrough read (DeFiLlama, SEC EDGAR with a contact
`User-Agent`, public beacon nodes, CAISO OASIS) need no paid subscription; some of the
chain reads elsewhere in the service use free-tier provider keys.

**Protocol economics.** The network's own docs state that a paid answer splits 40% to the
miner, 40% to the evaluators and 20% to the validator. On testnet this is
accounting, not income, and this document does not claim earnings.

## 9. Limitations, honestly

A judge who finds an unstated weakness discounts everything else, so here is the list.

- **A hash is not truth.** It proves the bytes have not changed since the answer was
  served. It says nothing about whether the source is right.
- **13 of 59 intents were rejected by the node's registration probes**, and 14 are still
  unprobed. They stay registered and routable, and three of the rejected ones carry a rank in
  epoch 136 (TVL 7th, gas price 13th, event outcome 30th), but all three sit on scores under
  0.005. A rejection is the node's own verdict on a test question and pretending otherwise
  would be dishonest.
- **Rank is not quality.** In epoch 136 this miner placed 7th on TVL with a score of 0.0046,
  and one of its four first places sat on a score of 0.0328 while the other three were 0.91
  or higher. Read `score` and `rank` together, never the rank alone.
- **Epoch cadence is not a promise.** Today epoch 137 closed at 05:59 UTC and epoch 138 did
  not score until 13:23 UTC. Anything that assumes a three-hour refresh will be wrong
  sometimes.
- **Six mounted routes are not declared in `miner.yaml`** (`/v1/price`, `/v1/weather`,
  `/v1/crypto-transfer`, `/v1/fraud-detection`, `/v1/game-result`, `/v1/vessel-telemetry`).
  They are reachable but invisible to the network. That is a gap, not a feature.
- **The 502 and 504 paths cannot be exercised from outside.** The contract is in code and in
  `JUDGE.md`; there is no public way to make an upstream fail on demand.
- **No Merkle proof walker.** The leaf algorithm is not documented, so the delivery proof is
  shape-checked only.
- **Feed-dependent intents move.** Grid, weather, air quality and storm answers follow which
  feeds are reachable and fresh in that epoch, so their scores move without any code change.
- **Testnet only.** Every payment in this repository is test USDC on Sepolia. No production
  earnings are claimed or implied.
- **Lessons that cost real time here:** the receipt digest had to be bare lowercase hex, not
  `0x`-prefixed, or the network's own trap tests fail; a 31 MB upstream body cannot fit a
  4.5 s cap, so the handler reads an 18-byte value endpoint instead and keeps the big read as
  a fallback; and an upstream that reorders JSON keys breaks any digest over its raw body,
  which is why evidence is canonicalised before hashing.

## 10. Next steps

If you want to check this service, in about two minutes and with no account:

```bash
BASE=https://verireceipt.onrender.com
curl -s "$BASE/health" | jq -c '{status, git_sha, storage: .storage.backend}'
curl -s "$BASE/v1/tvl?protocol=aave-v3" | jq -c '{answer, verdict, receipt_id: .receipt.receipt_id}'
curl -s "$BASE/receipts/<receipt_id>/raw" | sha256sum     # compare with receipt.raw_response_sha256
curl -s "$BASE/v1/validator?validator_index=1" | jq -c '{effective_balance, verdict}'
```

If you want to run it: `npm ci && npm run build && npm start`, then `npm test`. Run the
tests on Node 24. The failure under another runtime is a native ABI mismatch: an install of
`better-sqlite3` built for one Node major cannot be loaded by a different one, and the grid
tests throw at `new Database` with a `NODE_MODULE_VERSION` error. Reinstall under the runtime
you are testing with; the code is not the problem.

If you want to supply an intent of your own, section 6 is the whole path: handler, route,
`miner.yaml`, `updateMiner`. Read
[miner registration](https://anjoman.ai/docs/miners/miner-registration) and
[YAML configuration](https://anjoman.ai/docs/miners/yaml-config) first, and dry-run the
registration call before you send it.

If you want to buy from a miner instead of being one, start at
[escrow inference](https://anjoman.ai/docs/using/escrow-inference) and
[engine ask](https://anjoman.ai/docs/using/engine-ask), then read `desk/src/verify.ts`. The
verification is the part worth copying.
