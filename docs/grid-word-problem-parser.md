# GRID word-problem parser: what it answers, what it refuses, what it lets through

Scope: `src/handlers/gridWordProblem.ts` and the `gridWordProblemAnswer` path in
`src/handlers/gridPrice.ts`. Written 2026-12-20, after three review rounds on
the branch that added it.

## What it answers

A GRID ask whose `node_or_zone` is a self-contained question rather than a
settlement point: a bracketed price series in GBP/MWh (or USD/MWh), immediately
followed by its unit, plus a question sentence that asks for one recognised
aggregation of that series (average/mean, peak/highest/maximum, lowest/minimum,
median, total/sum).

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
   prices are [..]") or only in the field name the ask requests
   ("price_gbp_mwh"), so it is looked for in the body rather than the question.
3. **The question asks for the same unit the series is denominated in**, in
   either notation (GBP/MWh, pounds per megawatt hour). A contradiction is
   refused, because answering it would serve a number in the wrong unit.
4. **Exactly one aggregation.** Absent or contradictory means no answer, never a
   default to the mean.

## What it refuses

- Any real settlement point as the whole `node_or_zone` (every key in
  `SUPPORTED_ZONES` is asserted to return null).
- A zone in `node_or_zone` with a word problem in another parameter: the
  explicit node wins and the request takes the zone path.
- Lists that are not bound to a unit: the hours probe
  ("HB_WEST over [1, 2, 3, 4] hours in GBP/MWh. What is the average price?")
  and the two-bracket probe ("zones [1, 2] in GBP/MWh, prices are [88, 92]").
  Both carry the price word, so their refusal comes from the adjacency binding
  alone.
- A series whose unit differs from the unit the question asks for.
- An ask that states its unit only in the question sentence: accepted cost of
  the adjacency binding. None of the observed asks take that shape.

## Known narrow capture, recorded not fixed

`HB_WEST[1,2] GBP/MWh. What is the peak price?` parses and is answered as 2.
The bracket is immediately followed by its unit, so the adjacency binding holds
even though the text also starts with a settlement-point identifier.

This is accepted: a real settlement-point ask does not carry a bracketed list
glued to a price unit. It becomes reachable if the protocol ever emits a zone
string containing a bracketed list followed by a unit; if that happens, this is
the line to revisit, and the fix belongs with the protocol shape rather than
another regex round here.

## Tests

`tests/grid-word-problem.test.ts`. The three verbatim live asks produce 50, 140
and 37; the network stub is a spy asserted to be called zero times on every
word-problem case, while a real `HB_WEST` request still answers 502
`GRID_CACHE_MISS` after one fetch, which shows the zone path still tries the
network.
