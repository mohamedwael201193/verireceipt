// GRID asks that are self-contained word problems.
//
// The graded GRID_POWER_PRICE_GENERAL ask is sometimes a benchmark word
// problem rather than a node: a short day-ahead price series in
// GBP/MWh sits inside node_or_zone, followed by a question that asks
// for the peak or the average of that series. Examples, verbatim from
// the daemon feed (2026-12-20):
//
//   "Grid power price on 2026-12-20: day-ahead prices for a grid region
//    over 4 hours are [88, 92, 140, 97] GBP/MWh. What is the peak price
//    in GBP/MWh? Give price_gbp_mwh as a number."
//
//   "Grid power price on 2026-12-20: day-ahead prices for a grid region
//    over 4 hours are [42, 45, 51, 62] GBP/MWh. What is the average price
//    in GBP/MWh? Give price_gbp_mwh as a number."
//
// Nothing outside the request is needed to answer that, and nothing
// outside the request may be used: the four numbers in the question ARE
// the observation, and the answer is the arithmetic the question asks
// for. Substituting a real ISO price would answer a different question,
// and refusing answers nothing at all — which is what the field does
// today (every miner scored 0 or 0.0583 on epoch 234 GRID).
//
// This module only PARSES that shape and computes it. It returns null
// for anything that is not exactly that shape, so a real node_or_zone
// ("TH_NP15_GEN-APND", "HB_WEST", "EE", "CAISO") and a prose question
// that names a zone keep their existing path untouched.
//
// The parse is deliberately narrow, and the narrowness is the point: a
// permissive version of this is worse than today's zero, because it would
// answer a real settlement-point ask with a confident number for an hour
// nobody read. Four bindings carry that:
//   - the series bracket must be immediately followed by its own unit
//     ("[88, 92] GBP/MWh"), so a list of hours or a list of zones followed
//     by an unrelated unit is not a price series;
//   - the body must mention prices, and the question must ask for the same
//     unit the series is denominated in (in either notation), so no
//     conversion is ever implied;
//   - exactly one recognised aggregation word must appear in the question;
//     absent or contradictory means no answer, never a default to mean;
//   - the body must not name a supported settlement point or zone. A
//     zone-named ask is a real-price request even when it carries a
//     bracketed list ("HB_WEST price cap [88, 92] GBP/MWh applies"), so it
//     goes to the zone pipeline, which reads a real row or refuses.
//
// The zone match is case-sensitive for every key, and case-insensitive only
// for keys that contain "_" or ".". Bare keys WEST, NORTH and SOUTH are
// ordinary English words, and a case-insensitive anywhere-match would refuse
// a legitimate word problem that says "a grid region in the west". Keys with
// a separator (HB_WEST, LZ_NORTH, ZONE_A) are unambiguous, so those match in
// any case.

import { SUPPORTED_ZONES } from "../jobs/gridIngester";

/** The aggregation the question asks for. Closed set: an unrecognised or
 *  contradictory request is not answered here, it falls through to the
 *  handler's existing refusals rather than guessing which statistic the
 *  grader wanted. */
export type GridWordProblemAggregation = "mean" | "peak" | "lowest" | "median" | "sum";

export interface GridWordProblem {
  /** The prices the question states, in the order it states them. */
  series: number[];
  /** The currency the question denominates them in. */
  currency: "GBP" | "USD";
  aggregation: GridWordProblemAggregation;
  /** The question's own date when it states one ("on 2026-12-20"). */
  dateFromText?: string;
  /** The question sentence the aggregation was read from (for the answer prose). */
  question: string;
  /** The computed value of the requested aggregation. */
  value: number;
}

/** A bracketed run of numbers IMMEDIATELY followed by its price-per-MWh
 *  unit: "[88, 92, 140, 97] GBP/MWh". The bracket and the unit must be
 *  adjacent, because that adjacency is the only thing that distinguishes a
 *  price series from any other list a question may carry — a probe reading
 *  "HB_WEST over [1, 2, 3, 4] hours in GBP/MWh" has one bracket and one
 *  unit too, and tying them together is what stops it being answered as
 *  prices. Bounded so a large JSON blob cannot be mistaken for a series. */
const SERIES_UNIT_RE = /\[([^[\]]{1,240})\]\s*(GBP|£|USD|\$)\s*(?:\/|per\s+)\s*MWh\b/i;

/** A unit anywhere in the question sentence, used only to check that the
 *  question asks for the same unit the series is denominated in. Both
 *  notations are accepted, because a stated contradiction has to be caught
 *  the same way whichever way it is written: "in GBP/MWh" and "in pounds per
 *  megawatt hour" are the same request, and "in dollars per megawatt hour"
 *  against a GBP series is the same contradiction as "in USD/MWh". */
const ASKED_UNIT_RE =
  /(GBP|£|pounds?|sterling|USD|\$|dollars?)\s*(?:\/|per\s+)\s*(?:MWh|megawatt[\s-]*hours?)\b/i;

/** Whole-token matchers for the settlement points and zones this intent
 *  reads. A bare key (WEST, NORTH, SOUTH) is also an ordinary English word,
 *  so bare keys match only in their canonical upper-case spelling; keys with
 *  a separator (HB_WEST, LZ_NORTH, ZONE_A) are unambiguous and match in any
 *  case. Built once from SUPPORTED_ZONES so a zone added to the ingester is
 *  covered here without a second list to keep in step. */
const ZONE_TOKEN_MATCHERS: ReadonlyArray<RegExp> = (() => {
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keys = Object.keys(SUPPORTED_ZONES);
  const bare = keys.filter((k) => !/[_.]/.test(k));
  const separated = keys.filter((k) => /[_.]/.test(k));
  const out: RegExp[] = [];
  if (bare.length > 0) {
    out.push(new RegExp("(?<![A-Za-z0-9_.])(" + bare.map(esc).join("|") + ")(?![A-Za-z0-9_])"));
  }
  if (separated.length > 0) {
    out.push(
      new RegExp("(?<![A-Za-z0-9_.])(" + separated.map(esc).join("|") + ")(?![A-Za-z0-9_])", "i"),
    );
  }
  return out;
})();

function namesSupportedZone(body: string): boolean {
  return ZONE_TOKEN_MATCHERS.some((re) => re.test(body));
}

const AGGREGATIONS: ReadonlyArray<{ kind: GridWordProblemAggregation; re: RegExp }> = [
  { kind: "peak", re: /\bpeak\b|\bhighest\b|\bmaximum\b|\bmax\b/i },
  { kind: "mean", re: /\baverage\b|\bmean\b|\bavg\b/i },
  { kind: "lowest", re: /\blowest\b|\bminimum\b|\bmin\b/i },
  { kind: "median", re: /\bmedian\b/i },
  { kind: "sum", re: /\btotal\b|\bsum\b/i },
];

/** Parse a bracketed list into numbers, or null when any token is not a
 *  plain decimal. Commas and/or whitespace separate the values. */
function parseSeries(inner: string): number[] | null {
  const tokens = inner
    .split(/[,\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length < 2) return null;
  const out: number[] = [];
  for (const t of tokens) {
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    out.push(n);
  }
  return out;
}

/** The question sentence(s): everything from the last sentence boundary
 *  that ends in "?". An ask with no question sentence is not answered. */
function questionSentences(text: string): string {
  const parts = text.split(/(?<=[.!?])\s+/);
  const asked = parts.filter((p) => p.includes("?"));
  return asked.length > 0 ? asked.join(" ") : "";
}

/** The date the question states for the series, when it states one. */
function dateFromQuestion(text: string): string | undefined {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(text);
  return m ? m[1] : undefined;
}

/** Compute the requested statistic. Exact arithmetic on the stated
 *  series: no rounding beyond what a mean of decimals produces, and the
 *  served number is the same one the prose prints. */
export function gridWordProblemValue(series: number[], aggregation: GridWordProblemAggregation): number {
  const n = series.length;
  switch (aggregation) {
    case "peak":
      return Math.max(...series);
    case "lowest":
      return Math.min(...series);
    case "sum":
      return series.reduce((a, b) => a + b, 0);
    case "median": {
      const s = [...series].sort((a, b) => a - b);
      return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
    }
    case "mean":
    default:
      return series.reduce((a, b) => a + b, 0) / n;
  }
}

/**
 * Read a self-contained GRID word problem out of a request string.
 * Returns null unless the text carries ALL of: a bracketed series of at
 * least two numbers, a price-per-MWh unit, a question sentence, and
 * exactly one recognised aggregation in that sentence.
 */
export function parseGridWordProblem(text: string | undefined | null): GridWordProblem | null {
  if (typeof text !== "string") return null;
  const body = text.trim();
  if (body.length < 40 || !body.includes("[")) return null;

  const match = SERIES_UNIT_RE.exec(body);
  if (!match) return null;
  const series = parseSeries(match[1]);
  if (!series) return null;
  const currency: "GBP" | "USD" = /^(GBP|£)$/i.test(match[2]) ? "GBP" : "USD";

  const asked = questionSentences(body);
  if (!asked) return null;
  // A body that names a supported settlement point or zone is a real-price
  // request, not a word problem: "HB_WEST price cap [88, 92] GBP/MWh applies"
  // carries a bracketed range and a price word, and answering it with
  // arithmetic would be a confident number for an hour nobody read. Those go
  // to the zone pipeline, which reads a real row or refuses.
  if (namesSupportedZone(body)) return null;
  // The price word is looked for in the WHOLE body, not only the question
  // sentence: an ask may carry it in the series clause ("the prices are
  // [..] GBP/MWh. What is the average?") or only in the field name it asks
  // for ("Give price_gbp_mwh as a number"), and the underscore in that field
  // name is a word character, so a \bprice\b test would miss it. The
  // discrimination that matters is the bracket-to-unit adjacency above; the
  // price word only has to establish that this is a price question.
  if (!/prices?/i.test(body)) return null;
  // A question that asks for a different unit than the series is denominated
  // in wants a conversion, not an aggregation. Refusing is the only answer
  // that does not serve a number in the wrong unit.
  const askedUnit = ASKED_UNIT_RE.exec(asked);
  if (askedUnit) {
    const askedCurrency = /^(GBP|£|pounds?|sterling)$/i.test(askedUnit[1]) ? "GBP" : "USD";
    if (askedCurrency !== currency) return null;
  }

  const hits = AGGREGATIONS.filter((a) => a.re.test(asked)).map((a) => a.kind);
  const distinct = [...new Set(hits)];
  if (distinct.length !== 1) return null;

  const aggregation = distinct[0];
  return {
    series,
    currency,
    aggregation,
    dateFromText: dateFromQuestion(body),
    question: asked.trim(),
    value: gridWordProblemValue(series, aggregation),
  };
}

/** A plain-English name for the aggregation, for the answer sentence. */
export function gridWordProblemLabel(aggregation: GridWordProblemAggregation): string {
  switch (aggregation) {
    case "peak":
      return "peak (highest)";
    case "lowest":
      return "lowest";
    case "median":
      return "median";
    case "sum":
      return "total";
    case "mean":
    default:
      return "average (mean)";
  }
}
