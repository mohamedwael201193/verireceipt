# The GRID request budget: why a request-path fetch may not run on an ingester default

Scope: every live grid fetch the `/v1/grid-price` handler makes on a request.
Added 2026-12-21.

## What was wrong

`fetchCaisoDamLmp` and `fetchNyisoRtLbmp` default to a **120 s** budget. That
default is an ingester budget: a background job may spend two minutes on a
source and nobody is waiting on it.

The handler's post-close **revalidation** calls passed no budget at all, so
they inherited that 120 s default **on the request path**. A scored ask whose
cached hour needed revalidation, against an upstream that hung, could hold the
request open for two minutes. On a scored ask that is the difference between a
slow row and no row.

MISO and ERCOT were not at 120 s, but only because `fetchText` happens to
default to the ingester's own `FETCH_TIMEOUT_MS`. That is the same accident one
default away: a request that is bounded by whatever the ingester was set to.

## What changed

One constant, read by every request-path call site:

```ts
export const GRID_REQUEST_FETCH_TIMEOUT_MS = 20_000;
```

| Call site | Market | Path |
| --- | --- | --- |
| `fetchCaisoDamLmp` | CAISO | post-close revalidation |
| `fetchMisoDaLmp` | MISO | on-demand miss fill, revalidation |
| `fetchErcotDamSpp` | ERCOT | on-demand miss fill, revalidation |
| `fetchNyisoRtLbmp` | NYISO | post-close revalidation |

`fetchMisoDaLmp` and `fetchErcotDamSpp` gained an optional `timeoutMs` so the
handler can pass the request budget explicitly; the ingester omits it and keeps
its own.

Two exceptions, deliberately unchanged: the CAISO demo-interval path already
races its fetch against `gridDemoDeadline` (15 s) and passes 15 s to the
fetcher, so it is bounded below the request budget already.

## What it does not change

- The ingester's own budgets. A background run may still spend 120 s.
- Any answer. A timed-out revalidation still means what it meant before: the
  cached price is served but never labelled verified / 1.0, and the answer
  carries the failed-revalidation disclosure.
- Which hours are fetched. Only how long a request will wait for one.

## How to check it

`tests/grid-request-deadline.test.ts`:

- asserts every revalidation call site passes `GRID_REQUEST_FETCH_TIMEOUT_MS`
  as its third argument (remove one and that market's test fails);
- hangs a NYISO revalidation and asserts the request settles inside the budget
  with the disclosed limitation (remove the argument and the test times out
  instead, because the 120 s default is back).
