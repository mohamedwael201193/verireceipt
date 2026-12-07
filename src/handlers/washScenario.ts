// WASH_TRADING_DETECTION_GENERAL, the described-scenario half.
//
// The drawn pool contains two kinds of subject. One names a pool ("UNI pool 0x1d42... on Ethereum"),
// which is measured from the pool's trades. The other describes a pattern in words: "five wallets in a
// closed loop trade the same 1,000 TOKEN in sequence and return it to the first wallet each cycle,
// repeated 40 times", "a retail buyer purchased 500 USDC on Uniswap in one trade, no other transfers".
// Those are not measurements we failed to take. They are questions with a determinate answer, and the
// contract asks for a judgement: verdict, the share judged to be wash trading, the patterns behind it
// and a one- or two-sentence summary.
//
// This module reads the described scenario and judges it. It is zero-LLM and deterministic. The judged
// share comes only from what the text states: a scenario that states no quantity gets a null share and
// an inconclusive verdict naming what it did not say, never a default number. No pool is read and no
// source is queried for these answers, and the answer says so.
export type ScenarioPattern = "circular_loop" | "self_trade" | "single_trade" | "none";

export interface ScenarioReading {
  pattern: ScenarioPattern;
  /** The share judged to be wash trading, percent. Only ever a value the text supports. */
  judged_pct: number | null;
  /** The patterns the text describes, in the contract's own vocabulary. */
  signals: string[];
  summary: string;
  /** What the text did not say, when the share is null. */
  missing: string | null;
}

const LOOP = /\b(?:closed\s+loop|circular|return(?:s|ed)?\s+(?:it\s+)?to\s+the\s+(?:first|same|original)\s+wallet|each\s+cycle|in\s+sequence)\b/i;
// "wash trading" itself is the topic word, not a described pattern: a denial or a bare question must not score
// as a self-trade. The signals are the described behaviour only.
const SELF_TRADE = /\b(?:back\s+and\s+forth|identical\s+prices?|same\s+prices?|self[-\s]?trades?)\b/i;
const SINGLE = /\b(?:(?:single|one)\s+trade|no\s+other\s+(?:trades?|transfers?|wallets?)|never\s+(?:sent|sold|returned))\b/i;
/** A quantity the scenario states: an amount, a repeat count, or a wallet count. */
const QUANTITY = /\b\d[\d,.]*\s*(?:TOKEN|TOKENS|USDC|USDT|ETH|WETH|BTC|WBTC|DAI)\b|\b(?:once|twice|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|\d+)\s+times\b|\b\d+\s+(?:wallets?|cycles?|trades?|participants?)\b/i;
/** Activity the text describes beyond the pattern. "no other transfers" is a totality cue, not other activity. */
const OTHER_ACTIVITY = /(?<!no\s)\b(?:other|also|as\s+well|unrelated|separately)\b/i;

/** The pattern the text describes, or "none" when it describes no wash pattern at all. */
export function scenarioPattern(text: string): ScenarioPattern {
  const loop = LOOP.test(text), self = SELF_TRADE.test(text), single = SINGLE.test(text);
  if (single && !loop) return "single_trade";
  if (loop) return "circular_loop";
  if (self) return "self_trade";
  return "none";
}

/**
 * Read the described scenario into a judgement. The share is 100 only when the text describes a loop or
 * self-trade pattern AND states a quantity AND describes nothing else happening; 0 only when it describes
 * a single unrelated trade and states a quantity; null otherwise, with the gap named.
 */
export function readScenario(text: string): ScenarioReading {
  const pattern = scenarioPattern(text);
  const stated = QUANTITY.test(text);
  const otherActivity = OTHER_ACTIVITY.test(text);

  if (pattern === "none") {
    return { pattern, judged_pct: null, signals: [], summary: "No wash-trading pattern is described in the text.", missing: "no pattern is described" };
  }
  if (pattern === "single_trade") {
    if (!stated) {
      return {
        pattern, judged_pct: null, signals: [],
        summary: "A single trade is described, but not enough of it to judge.",
        missing: "the text states no trade size or count, so no share is judged",
      };
    }
    return {
      pattern, judged_pct: 0, signals: [],
      summary: "A single unrelated trade with no return flow is not a wash pattern: nothing is circular and the volume is not wash trading.",
      missing: null,
    };
  }

  const signals = [pattern === "circular_loop" ? "circular flow" : "self-trade"];
  if (!stated) {
    return {
      pattern, judged_pct: null, signals,
      summary: `The text describes ${signals[0]}, but states no quantity, so no share of volume is judged.`,
      missing: "the text states no amount, repeat count or wallet count, so no share is judged",
    };
  }
  if (otherActivity) {
    return {
      pattern, judged_pct: null, signals,
      summary: `The text describes ${signals[0]} alongside other activity, so the share of volume that is wash trading is not stated.`,
      missing: "the text describes other activity as well, and gives no split between the two, so no share is judged",
    };
  }
  return {
    pattern, judged_pct: 100, signals,
    summary: `Every trade the text describes is part of the same ${pattern === "circular_loop" ? "closed loop" : "back-and-forth pair"} with no other activity named, so the described volume is wash trading.`,
    missing: null,
  };
}

/** The contract's verdict for a judged share. One rubric for both shapes: measured and described. */
export function verdictForShare(pct: number | null, washAt = 50, likelyAt = 25, organicBelow = 10): "wash_trading" | "likely_wash_trading" | "inconclusive" | "organic" {
  if (pct === null) return "inconclusive";
  if (pct >= washAt) return "wash_trading";
  if (pct >= likelyAt) return "likely_wash_trading";
  if (pct < organicBelow) return "organic";
  return "inconclusive";
}
