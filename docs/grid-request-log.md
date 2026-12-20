# GRID request log: telling a direct hit from a substitution

Scope: the `request_complete` line for `/v1/grid-price`. Added 2026-12-20.

## The three fields

- `grid_requested_interval` — the `interval_start` the request carried, under
  whichever accepted name it used. An ISO-8601 instant is logged as its value;
  a date-only or epoch request is logged as `date_only` / `epoch`; anything else
  is `other`; a request with no interval at all is `absent`. Caller text is
  never logged.
- `grid_served_interval` — the interval the answer actually covers, from the
  answer body (`interval_start`), or `none` when no answer body was produced.
- `grid_interval_substituted` — true only when the answer says it served a
  different window than the one asked for (`interval_substitution` present:
  `latest_finished` or `containing_window`).

Logging only. Nothing here changes what the handler answers.

## Why they exist

A GRID receipt covers the served interval and nothing else. Before these
fields, a direct hit and a substitution produced the same receipt, so a
scoring question could not be settled after the fact. The six GRID requests in
epoch 234 included exactly one pair that could not be told apart for this
reason.

## What the 2026-12-20 six showed

Six requests between 10:33:48Z and 11:44:07Z, four distinct asks because two
were exact duplicates one second apart:

1. TH_NP15_GEN-APND, served 2026-12-20T09:00Z, 46.45415 (twice). Could be a
   direct hit on 09:00Z or a substitution from the in-progress 10:00Z hour;
   that is the pair these fields now settle.
2. TH_NP15_GEN-APND, served 2026-11-20T05:00Z, 66.94117 (twice). A direct hit:
   the upstream was an OASIS query for exactly that hour.
3. ZONE_J (NYISO, five-minute product), served 2026-12-20T11:35Z, 30.35. A
   direct hit: that interval had finished at 11:40Z.
4. No `interval_start` in the request at all — `MISSING_PARAM`, nothing
   measured, no receipt. The request builder dropped the field; from our side
   the only possible answer is the one it got.

Two of the four distinct asks were answered with a real price for the hour
asked, and neither produced a GRID row after epoch 214. That is the open
question, and it is a response-shape question rather than a price question.

## Duplicates

Four of the six requests were exact duplicate pairs one second apart (same
zone, same interval). Whether the network scores both or one is not known from
our side; when weighing a single ask in a diagnosis, remember the request count
is roughly twice the distinct ask count.

## When the next graded ask lands

Read the three fields first. If `grid_interval_substituted` is true on a graded
ask, the answer covered the wrong hour and the clock rule is the next thing to
look at. If it is false and the row still does not appear, the answer was for
the right hour and the problem is in the response shape, which is a different
investigation.

## Reading the three fields, in the order to read them

Written as a diagnosis order, because the next reader will have one ask in hand
and no time:

1. `grid_interval_substituted` true — the clock rule bit. The answer covers a
   different hour than the one asked, so the number is real but it is the wrong
   hour's. The substitution policy is the thing to look at.
2. `grid_interval_substituted` false and no GRID row appeared — the price was
   for the hour that was asked, so the price is not the problem and the response
   shape is. That is a different investigation: what the grader read, not what we
   measured.
3. `grid_requested_interval` reads `absent` — the request builder dropped
   `interval_start`. The field is always on the line; when the request carried no
   interval its VALUE is the label `absent`, not a missing key, so a reader who
   finds no absent key has found the wrong thing. Nothing was measured, no
   receipt exists, and nothing on our side can recover an hour the request never
   named.

## Branching rules learned on this change (2026-12-20)

Both from the same incident: a logging branch cut from a clone whose
`origin/main` was an hour stale, which would have reverted the GRID word-problem
work and the TVL sentence had it been placed.

1. **Fetch immediately before branching.** Not before the work, not when the
   clone was made: immediately before `git checkout -b`. A stale `origin/main`
   is a silent, confident wrong answer about what is live.
2. **Check ancestry against the serving sha, never against `origin/main`.**
   `origin/main` is only as fresh as the last fetch; the serving sha is a fact
   readable from the service (`/health` `git_sha`). `git merge-base
   --is-ancestor <serving-sha> HEAD` is the check that matters, and it belongs at
   branch time. The deploy gate enforces it at the far end, but catching it there
   spends a review cycle on a tree that could never ship.
