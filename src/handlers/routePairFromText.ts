// A pair parameter that carries a question rather than a pair ("What is the best route to swap 10
// ETH for USDC?") is read, not refused. This module reads the two tokens out of the caller's own
// text and returns them as "<SELL>/<BUY>". The caller decides whether that pair is one it serves:
// anything this returns still has to resolve in the verified registry, so no route is invented.
import { isQuestionText } from "../core/deriveFromText";

/** One side of a pair as text writes it: a 0x address, or a symbol starting with a letter so an
 * amount ("10 ETH") never lands on the sell side. */
const SIDE = String.raw`(0x[0-9a-fA-F]{40}|[A-Za-z][A-Za-z0-9.]{1,15})`;

const PATTERNS: RegExp[] = [
  // An explicit pair written inside a sentence: "the ETH/USDC route".
  new RegExp(`${SIDE}\\s*\\/\\s*${SIDE}`),
  // A swap verb, then the two tokens around for/to/into: "swap 10 ETH for USDC".
  new RegExp(`\\b(?:swap|swapping|exchange|convert|sell|buy|trade|route|quote)\\b[^?]*?\\b${SIDE}\\b\\s+(?:for|to|into)\\s+${SIDE}\\b`, "i"),
  // No verb at all: "ETH to USDC", "USDC for ETH".
  new RegExp(`\\b${SIDE}\\s+(?:for|to|into)\\s+${SIDE}\\b`, "i"),
];

/**
 * The pair a caller's text names, as "<SELL>/<BUY>", or null when the text names none.
 * The first pattern that matches decides, and the two sides are returned exactly as written so
 * the caller can resolve them with the same parser a typed pair goes through.
 */
export function derivePairFromText(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  // A question ("what is the best route to swap...") or an instruction ("swap 10 ETH for USDC")
  // both carry a pair in prose. A typed pair carries neither shape, so this gate leaves it alone.
  const prose = isQuestionText(raw) || /\b(?:swap|swapping|exchange|convert|sell|buy|trade)\b/i.test(raw);
  if (!prose) return null;
  for (const pattern of PATTERNS) {
    const m = raw.match(pattern);
    if (!m) continue;
    const sell = m[1].trim();
    const buy = m[2].trim();
    if (!sell || !buy) continue;
    if (sell.toLowerCase() === buy.toLowerCase()) continue;
    return `${sell}/${buy}`;
  }
  return null;
}
