# Replaying a saved paid research run

`desk/scripts/replay-paid-response.ts` re-verifies a run folder left by
`npm run research -- buy`, without a wallet, without a signature and without
paying again.

A judge, a reviewer or you can take a run directory and check the payment terms,
the frozen policy and the answer, on a machine that has the repository and
nothing else.

Prerequisites: Node 20.18+ and `npm --prefix desk ci` once, from the repository
root. The script itself needs no key, no wallet and no network in its default mode.
Its tests also use `python3` to build the corruption cases.

```bash
# from the desk directory
npx tsx scripts/replay-paid-response.ts <run-directory>

# add the read-only network verification (node signal, stored evidence bytes, SEC recount)
npx tsx scripts/replay-paid-response.ts <run-directory> --online

# write report.json and appendix.md from an --online replay, for a run that has none
npx tsx scripts/replay-paid-response.ts <run-directory> --online --write-report

# bind the replay to an expected payer address
npx tsx scripts/replay-paid-response.ts <run-directory> --online --payer 0xf76e...
```

Exit code 0 means every check passed. Exit code 1 means HOLD, with the failing
checks printed. Nothing is written unless `--write-report` is passed, and that
refuses to overwrite an existing `report.json`, so an original run record is never
replaced.

## What a run folder holds

| File | Written when | What it is |
|---|---|---|
| `plan.json` | before payment | the frozen policy: CIK, calendar year, exact form, criterion, freshness bound, network, per-call ceiling |
| `plan.sha256` | before payment | the policy hash, bound into the signed ask's nonce |
| `attempt.json` | before payment | the no-retry marker |
| `paid-response.json` | after the paid call | the answer body, the base64 payment receipt header, the authorization and the signed message. No private key |
| `report.json`, `appendix.md` | on a completed run, or assembled by a replay | the verification checks, the result and the human-readable note. A replay-written `report.json` carries a `replay` block saying it was assembled after the payment from the saved response; the NVIDIA folder holds one next to its original `incomplete.json`. |
| `incomplete.json` | on a failed or interrupted run | the HOLD marker, kept as the original record |

## What each mode proves

| Check | Offline (default) | With `--online` |
|---|---|---|
| Plan is canonical and its hash matches `plan.sha256` | yes | yes |
| Receipt is an escrow receipt on the Telegraph chain | yes | yes |
| Receipt and signed authorization are within the frozen per-call ceiling | yes | yes |
| Receipt amount and payer match the signed authorization | yes | yes |
| Saved authorization nonce binds this plan's hash | yes | yes |
| Signed message carries this receipt's amount, nonce and network | yes | yes |
| Receipt was issued after the plan and inside its freshness bound | yes | yes |
| Paid request equals the frozen request | yes | yes |
| Answer is internally consistent and priced as receipted | yes | yes |
| Node signal exists and its hash re-derives from the payload | no | yes |
| Miner's stored evidence bytes hash to the receipt digest | no | yes |
| Independent SEC recount of the exact form and calendar year | no | yes |
| Delivery state and epoch consistency | no | yes |

Offline proves the saved files agree with each other and with the policy that was
frozen before payment. It cannot prove the answer is true, that the stored
upstream bytes are unaltered, or that the payment settled, because all three live
outside the folder.

No signature is stored in a run folder, only the message that was signed and the
authorization that carries the nonce. The three signed-message checks tie that saved
text to the saved fields; they do not verify the miner's key or the signature itself. `--online` repeats the read-only chain the buy command ran;
it uses GET requests only and never signs or pays.

## It fails when it should

`desk/tests/fixtures/make-replay-cases.py` builds one full copy of the Microsoft
run per case, each with a single mutation, and `desk/tests/replay-paid-response.test.ts`
replays every copy and asserts the verdict below. Run the builder yourself from the
repository root (`python3 desk/tests/fixtures/make-replay-cases.py /tmp/replay-cases`)
to get the same folders without the test runner.

| Case | Corruption | Result |
|---|---|---|
| c1 | `filing_count` 3 → 4 in the saved answer | `HOLD · answer shape is consistent` |
| c2 | authorization value 10,000 → 30,000, receipt left at 10,000 | `HOLD · receipt and signed authorization are within the frozen per-call ceiling`, `HOLD · receipt amount and payer match the signed authorization` |
| c3 | `minimum_count` 3 → 1, `plan.sha256` left unchanged | `HOLD · plan hash matches plan.sha256` |
| c4 | `signal_hash` replaced | green offline, by design: the signal binding is checked only with `--online` |
| c5 | `minimum_count` 3 → 1 with `plan.sha256` re-cut to match | `HOLD · saved authorization nonce binds the frozen plan hash` |
| c6 | receipt dated plan + 1 hour | `HOLD · receipt was issued after the plan and inside its freshness bound` |
| c7 | receipt dated in the future | `HOLD · receipt was issued after the plan and inside its freshness bound` |

c5 is the case that used to pass: a re-cut hash made a swapped policy look
self-consistent, because nothing tied the saved authorization to the policy that was
frozen before payment. The nonce does: it is `vr-research-<plan hash>-<uuid>`, and the
replay now requires that prefix to be the hash of the `plan.json` in the folder.

## Two freshness rules, on purpose

The buy path and the replay measure freshness differently, and the difference is
deliberate:

- `receiptFreshAtCallTime(plan, receiptTimeMs, anchorMs, clockMs)` takes the plan's
  `created_at` as the anchor and the clock at the moment of the call, floors the anchor
  to whole seconds, and allows 5 s of skew for a receipt dated slightly ahead of this
  machine's clock.
- `receiptFreshAgainstPlan(plan, receiptTimeMs, anchorMs, clockMs)` passes the plan's
  `created_at` as both anchor and clock, so a folder replayed days later is judged by the
  plan's own 300 s window and never by the wall clock. It does not floor the anchor.

Neither function reads a clock of its own: both take the clock and the anchor as
parameters. The rest of the receipt-level checks (delivery identity and proof shape,
epoch consistency, and the HOLD that clears the count) are one shared implementation in
`desk/src/research.ts`, called by both the buy path and the replay.

`desk/tests/fixtures/receipt-level-golden.json` pins the buy path's behaviour across
twelve boundary cases: a receipt at the plan's floor second, at `created_at`, at
`created_at` + 999 ms, at now + 5000 ms and + 5001 ms, at now − max_age and one
millisecond past it, and the five delivery states. The fixture was captured by
`desk/tests/capture-receipt-golden.ts` against commit `7bea618`, before the checks were
extracted, so checking that commit out and re-running the capture reproduces it. The
regression test then requires the extracted code to produce the same verdicts exactly.

## Limits

- `--online` needs the miner's stored-evidence service to be up. On the free
  instance it can return HTTP 502 for a short window while it restarts; the replay
  then reports HOLD rather than guessing. Retry, or use the offline mode, which
  needs no network at all.
- The replay checks what the run recorded. It does not turn a related-party
  testnet purchase into independent adoption, ranked routing or revenue.
- A pending delivery stays pending. The replay reports the delivery state and does
  not claim settlement.
- Offline, the two committed run folders score 19/19 checks each; with `--online`,
  48/48.
