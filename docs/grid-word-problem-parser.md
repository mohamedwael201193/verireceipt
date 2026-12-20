# GRID word-problem parser: what it answers, what it refuses, what it lets through

Scope: `src/handlers/gridWordProblem.ts` and the `gridWordProblemAnswer` path in
`src/handlers/gridPrice.ts`. Written 2026-12-20, after four review rounds on the
branch that added it.

## What it answers

A GRID ask whose `node_or_zone` is a self-contained question rather than a
settlement point: a bracketed price series in GBP/MWh (or USD/MWh), immediately
followed by its unit, plus a question sentence that asks for one recognised
aggregation of that series (average/mean, peak/highest/maximum, lowest/minimum,
median, total/sum), and no settlement point named anywhere in the body.

The observation is the series the question states. Nothing is fetched, nothing
is substituted, and the served number is exact arithmetic on the question's own
figures. The receipt hashes the series, the aggregation and the served number,
so a reader can recheck the arithmetic from the stored evidence.

No currency conversion, deliberately. The question's own ground truth is in the
unit it states, and converting it to the scored field's USD label would answer a
different question with a moving number. `lmp_usd_per_mwh` therefore carries the
question's own figure, and the answer says so in as many words.

## The bindings, and why each one exists

1. **Bracket to unit, adjacent.** `[88, 92, 140, 97] GBP/MWh`. A list of hours
   or a list of zones followed by a unit somewhere else in the sentence is not a
   price series, and this adjacency is the only thing that distinguishes them.
2. **Price word in the whole body.** It may sit in the series clause ("the
   prices are [..]"), in the question, or only in the field name the ask
   requests ("price_gbp_mwh"), so it is looked for in the body without word
   boundaries.
3. **The question asks for the same unit the series is denominated in**, in
   either notation (GBP/MWh, pounds per megawatt hour). A contradiction is
   refused, because answering it would serve a number in the wrong unit.
4. **Exactly one aggregation.** Absent or contradictory means no answer, never a
   default to the mean.
5. **No settlement point or zone named anywhere in the body.** A zone-named ask
   is a real-price request even when it carries a bracketed list ("HB_WEST price
   cap [88, 92] GBP/MWh applies"), so it goes to the zone pipeline, which reads
   a real row or refuses.

## The zone match and its case rule

The matcher is built from `SUPPORTED_ZONES`, so a zone added to the ingester is
covered here without a second list to keep in step. Bare keys match only in
their canonical upper-case spelling; keys containing `_` or `.` match in any
case.

That split exists because three bare keys are ordinary English words: WEST,
NORTH and SOUTH. A case-insensitive anywhere-match would refuse a legitimate
word problem that says "a grid region in the west", which is a silent zero of
the kind this whole branch exists to remove. With the split, "in the west"
answers and "HB_WEST" / "hb_west" refuse.

Residual, accepted: an all-upper-case word problem containing WEST, NORTH or
SOUTH as a plain word would be refused, and a lower-case spelling of a bare zone
key (`north`) would be captured rather than refused. Neither shape appears in
the feed; both are recorded here so the next reader does not have to rediscover
them.

## What it refuses

- Any real settlement point as the whole `node_or_zone` (every key in
  `SUPPORTED_ZONES` is asserted to return null, upper and lower case).
- A zone in `node_or_zone` with a word problem in another parameter: the
  explicit node wins and the request takes the zone path.
- A zone named anywhere in the body, including the four capture shapes found in
  review: a zone with a price report, a zone with a price cap range, a zone
  named mid-sentence, and a lower-case zone with a series.
- Lists that are not bound to a unit: the hours probe ("HB_WEST over
  [1, 2, 3, 4] hours in GBP/MWh. What is the average price?") and the
  two-bracket probe ("zones [1, 2] in GBP/MWh, prices are [88, 92]"). Both
  carry the price word, so their refusal comes from the adjacency binding
  alone.
- A series whose unit differs from the unit the question asks for, in either
  notation.
- An ask that states its unit only in the question sentence: accepted cost of
  the adjacency binding. None of the observed asks take that shape.

## Tests

`tests/grid-word-problem.test.ts`, 20 tests. The three verbatim live asks produce
50, 140 and 37. Fetch is asserted by count, not only by a rejecting stub: zero
calls on every word-problem case, exactly one on the real `HB_WEST` control,
which still answers 502 `GRID_CACHE_MISS` and so shows the zone path still tries
the network and the counter works.
