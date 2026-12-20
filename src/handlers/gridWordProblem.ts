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

/** A bracketed run of numbers: "[88, 92, 140, 97]". Bounded so a large
 *  JSON blob in the request cannot be mistaken for a price series. */
const BRACKET_RE = /\[([^[\]]{1,240})\]/;

/** The unit the series is denominated in. GBP is what the live asks use;
 *  USD is accepted because the intent's own field is USD-denominated and a
 *  future ask may state dollars, and both are handled identically. */
const UNIT_RE = /(GBP|£|USD|\$)\s*(?:\/|per\s+)\s*MWh\b/i;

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

  const bracket = BRACKET_RE.exec(body);
  if (!bracket) return null;
  const series = parseSeries(bracket[1]);
  if (!series) return null;

  const unit = UNIT_RE.exec(body);
  if (!unit) return null;
  const currency: "GBP" | "USD" = /^(GBP|£)$/i.test(unit[1]) ? "GBP" : "USD";

  const asked = questionSentences(body);
  if (!asked) return null;
  // The question must actually ask about a price: a series plus a question
  // about something else is not this shape.
  if (!/\bprices?\b|\bprice\b/i.test(asked)) return null;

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
