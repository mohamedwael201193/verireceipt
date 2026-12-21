# DLAP_SDGE-APND: the refusal was wrong, the feed exists

Added 2026-12-21.

## What we did

We answered `422 UNSUPPORTED_ZONE` for `DLAP_SDGE-APND` twice (epochs 106 and
200) while serving the other two CAISO default load aggregation points. The
comment in `SUPPORTED_ZONES` said SDGE and VEA "stay unsupported", which read
as a decision but was a belief: nobody had measured the feed.

The feed exists. CAISO OASIS `PRC_LMP` (DAM, `resultformat=6`) returns a
`LMP_PRC` row for the node under exactly that id. Measured 2026-12-21 against
the 2026-12-10T08:00Z hour:

| Node | `LMP_PRC` (USD/MWh) | Other rows |
| --- | --- | --- |
| `DLAP_SDGE-APND` | 58.20305 | MCC 4.00222, MCE 53.67368, MCL 0.07037 |
| `DLAP_SCE-APND` (control) | 59.72437 | MCC 5.44776, MCE 53.67368, MCL 0.14615 |

Both asks were answered by other miners in the same epochs (e60's top was
0.9974), so the question was well-formed and the node was servable. The
refusals were lost rows.

## What changed

- `DLAP_SDGE-APND` is in `SUPPORTED_ZONES`, CAISO, served on demand exactly
  like the other two DLAPs. It is still **not** in `CAISO_NODES`, so the
  background ingester and the three-hub list are unchanged.
- It is in `CAISO_DLAP_NODES`, so the answer prose says "default load
  aggregation point" for it as it does for the other two.
- Natural names resolve to the node the person named: `SDG&E`, `SDGE`,
  `San Diego Gas and Electric`, and the `... DLAP` / `... default load
  aggregation point` forms.

## VEA: published, never asked

OASIS publishes `DLAP_VEA-APND` too ($50.23919 on the same hour), but it
appears in no scored row of ours. It stays out of `SUPPORTED_ZONES` here: that
is a coverage decision, not a refusal fix, and it should be taken deliberately
rather than folded into a branch whose evidence is the two SDGE rows. The
measurement is recorded so whoever takes it does not have to re-derive it.

## What it must not become

A DLAP is a load aggregation point, not a service territory. `SCE service
territory`, `Southern California Edison service area`, `SDG&E service
territory` and `PJM default load aggregation point` keep their
`422 UNSUPPORTED_ZONE`: we have no price for those, and answering one with a
DLAP price would be a substitution dressed as a lookup. The served answer
always names the node id it used, and the on-demand fetch still fails honestly
(502) for a node CAISO does not publish.

## How to check it

- `tests/grid-dlap.test.ts` — registration, on-demand fetch and answer for the
  DLAPs, the wrong-node-body 502, unknown spellings still 422.
- `tests/grid-dlap-natural-names.test.ts` — every natural name resolves to the
  node it names; the service-territory shapes still refuse.
