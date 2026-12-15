# Measured latency and cost - registration 6220 (VeriReceipt)

Measurement window (UTC): 2026-12-15T23:42:22.159Z to 2026-12-15T23:42:49.442Z. Client-side timing: request sent to response received, no proxy or CDN between the client and the service.

Client region: Seattle, Washington, US (Cirrascale Cloud Services, AS400494) - measured, not assumed.

Concurrency: 4 concurrent workers, 30 calls per Intent, 90 calls total. Raw results: `latency-cost-2026-12-15.jsonl` (one row per call: timestamp, intent, exact URL, HTTP status, client latency_ms, response SHA-256, served status field, receipt id).

## Results per Intent

| Intent | Class | Params | n | p50 ms | p95 ms | min | max | mean | non-2xx | no receipt |
|---|---|---|---|---|---|---|---|---|---|---|
| FX_NOW_EUR | deterministic | currency=EUR | 30 | 106 | 413 | 94 | 415 | 166 | 0 | 0 |
| DNS_RECORD_LOOKUP_GENERAL | judgment | name=google.com, record_type=A | 30 | 199 | 455 | 126 | 514 | 219 | 0 | 0 |
| SANCTIONS_SCREENING_MATCH_GENERAL | judgment | name=Viktor Vekselberg | 30 | 3468 | 3822 | 1702 | 3823 | 3387 | 0 | 0 |

Failure and timeout rate in the same window: 0 of 90 calls non-2xx, 0 timeouts, 0 answers without a receipt. The spread is the point: an ECB fixing read at 106 ms p50, a DNS quorum read at 199 ms, and a four-list sanctions screen at 3,468 ms, all with the same envelope and the same receipt guarantee.

## Price and cost per outcome

- Price per ask as the network charges it: `min_price_usdc` = 10000 base units = **0.01 USDC per ask** (registry read of registration 6220).
- What we charge: the same. The YAML declares `auth: none`, `rate_limit_per_sec: 20`, `cache_ttl_sec: 10`, `circuit_threshold: 5`, `circuit_cooldown_seconds: 30` and no separate price field, so the registry price is the price.
- Cost per completed outcome in this window: **0.01 USDC** - every one of the 90 calls produced a receipted answer, so there is no failed-call overhead to amortise here. Across the service's own counters since its last restart the non-2xx share was 3.5%, which would put the amortised cost of a completed outcome at about 0.0104 USDC.

## Reproduce it

```
curl -sS -w '\n%{http_code} %{time_total}\n' 'https://verireceipt.onrender.com/v1/fx-now?currency=EUR'
curl -sS -w '\n%{http_code} %{time_total}\n' 'https://verireceipt.onrender.com/v1/dns?name=google.com&record_type=A'
curl -sS -w '\n%{http_code} %{time_total}\n' 'https://verireceipt.onrender.com/v1/sanctions-screen?name=Viktor%20Vekselberg'
```

## Verify an answer without trusting us

Each answer carries `receipt.receipt_id`, `receipt.upstream_url` and `receipt.raw_response_sha256`. Fetching `https://verireceipt.onrender.com/receipts/{receipt_id}/raw` returns the exact upstream bytes, and their SHA-256 recomputes to the claimed value. Checked tonight on receipt `rcpt_HDH7D9G4JWVQM5CL9ZRSA29KIZ` (CRYPTO_PRICE_USD): 947 bytes, recomputed d696c02204b6bb20a37baecbf1c4f05977c743120a2843055f32bb126c7d4575, identical to the claim in the answer.

## Limits of this measurement

- n=30 per Intent, one client region, one warm instance. No p99 and no cold-start figure: a request to an idle instance may pay a start-up cost this run did not see.
- Upstream provider quotas are not modelled here; a rate-limited upstream shows up as a labelled refusal, not as latency.
- The three Intents chosen are representative by class and by cost (one deterministic with a parameter, two judgment, one of them the slowest family we serve), not a sample of all 59.
