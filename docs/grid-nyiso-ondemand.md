# GRID NYISO: a missing hour is fetched while MIS still publishes the file

Scope: the NYISO path of `/v1/grid-price`. Added 2026-12-21.

## What changed

A NYISO hour with **no cache row** is now fetched from the same dated MIS
realtime CSV the ingester reads (`https://mis.nyiso.com/public/csv/realtime/
YYYYMMDDrealtime_zone.csv`), and the row is written to the cache **before** it
is served, so a retry is a cache hit. Until 2026-12-21 the handler only used
that fetch to revalidate a row it already held; a missing hour went straight
to 502 `GRID_CACHE_MISS`.

Nothing else on the NYISO path moved. The stale path is unchanged (see below),
no log field was added, and the Elering path is untouched: its dashboard API is
a short rolling window, so there is nothing to re-fetch and a miss stays 502.

## The incident

Two GRID asks were answered 502 `GRID_CACHE_MISS` on 2026-12-20, and both
named a NYISO zone at an hour the ingester had never written:

- `N.Y.C.` at `2026-12-05T00:00:00Z` (epoch 213)
- `N.Y.C.` at `2026-12-12T20:00:00Z` (epoch 214)

The ingester writes only its recent window, so an older hour had no row. The
dated MIS file for 2026-12-12 still exists and carries the row
(`"12/12/2026 15:00:00","N.Y.C.",61761,31.15`), so the fix answers that ask with
a real price: measured 2026-12-21, the handler returned `$31.15 USD per MWh`,
`verified`, confidence 1, receipt `upstream_url` naming
`20261212realtime_zone.csv`, in 398 ms; the same call again was a 3 ms cache
hit. The 2026-12-05 hour is a different story — see the archive window below.

## How far back it reaches

MIS keeps a rolling set of dated files. Measured 2026-12-21 (HTTP status for
each `YYYYMMDDrealtime_zone.csv`):

| Dates sampled | Status |
| --- | --- |
| 2026-12-10, 11, 12, 13, 14, 15, 19, 20 | 200 |
| 2026-12-06, 07, 08, 09 | 404 |
| 2026-12-01, 05, 2026-11-15, 2026-10-01, 2026-06-01, 2026-01-01 | 404 |

So the fetch reaches roughly the last ten days and no further. An hour older
than that still answers 502, which is the point: a price for an hour NYISO no
longer publishes is refused, never estimated (2026-12-20: `N.Y.C.` at
`2026-12-05T00:00Z`). Measured 2026-12-21: that request answers 502
`GRID_CACHE_MISS` in 1.24 s — three attempts at the 404, then the refusal.

## Checking a NYISO 502, in the order to check it

1. **Is the interval on a 5-minute boundary?** NYISO's realtime product settles
   every 5 minutes. Off-boundary asks answer with the containing window, and a
   refusal names the floor it moved to.
2. **Does the dated file still exist?** Take the interval, convert to the New
   York operating day (a `2026-12-12T20:00Z` interval is 15:00 EST on 12/12,
   so the file is `20261212…`), and fetch it. A 404 means the hour is past the
   archive window and the 502 is correct.
3. **Does the file carry a usable row for that zone and hour?** A row whose
   LBMP is empty, whitespace or not a decimal is a missing price, not `$0.00`,
   and the answer is 502 with nothing cached.
4. **Is there a row at all, and is it stale?** A stale row inside the
   provisional window still answers 200 `GRID_CACHE_STALE` with
   `lmp_usd_per_mwh` null — the fetch fills misses only, it does not turn that
   disclosure into a fetch. A settled row past the TTL is refreshed through the
   revalidation path that was already there.

## The bound

The on-demand fetch runs inside a request, so it carries a 20 s wall-clock
budget for all its attempts (`GRID_NYISO_ONDEMAND_TIMEOUT_MS`), not the 120 s
ingester budget. MIS answers in well under a second; the bound only bites when
the upstream hangs, and a hung fetch must not hold a GRID request open. A
timeout fails closed: 502, nothing cached.
