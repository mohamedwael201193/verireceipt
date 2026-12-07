// A token parameter that carries a question rather than a symbol ("What is the total supply of
// USDC?") is read, not refused. This module reads a symbol or a 0x address and any chain word out
// of the caller's own text. It never guesses: no symbol in the text, or two symbols that disagree,
// returns null and the caller keeps its existing MISSING_CHAIN answer.
import { findPhraseSpans, isQuestionText, maskForMatching, textAfterLeadIn } from "../core/deriveFromText";
import { TOKEN_CONTRACTS } from "./tokenContracts";

/** Chain names as a question writes them, longest phrase first so "binance smart chain" wins over "bsc". */
const CHAIN_WORDS: Array<[string, string]> = [
  ["binance smart chain", "bsc"],
  ["base sepolia", "base-sepolia"],
  ["ethereum mainnet", "ethereum"],
  ["ethereum", "ethereum"],
  ["arbitrum", "arbitrum"],
  ["optimism", "optimism"],
  ["polygon", "polygon"],
  ["solana", "solana"],
  ["avalanche", "avalanche"],
  ["sepolia", "sepolia"],
  ["bnb chain", "bsc"],
  ["bsc", "bsc"],
];

/** Every symbol this intent can place on a chain, from the same registry the handler serves. */
function registrySymbols(): string[] {
  const out = new Set<string>();
  for (const chain of Object.keys(TOKEN_CONTRACTS)) for (const symbol of Object.keys(TOKEN_CONTRACTS[chain] ?? {})) out.add(symbol);
  return [...out].filter((s) => s.length >= 2);
}

function symbolsIn(text: string, symbols: string[]): string[] {
  const masked = maskForMatching(text);
  return symbols.filter((symbol) => findPhraseSpans(masked, symbol).length > 0);
}

function chainIn(text: string): string | null {
  const masked = maskForMatching(text);
  const hits = CHAIN_WORDS.filter(([words]) => findPhraseSpans(masked, words).length > 0);
  if (!hits.length) return null;
  return hits.sort((a, b) => b[0].length - a[0].length)[0][1];
}

/**
 * The token a caller's text names, or null when the text names none or names more than one.
 *
 * A 0x address in the text wins outright, because it is exact. Otherwise every registry symbol the
 * text names is collected; a single symbol is the answer, and when several appear the one after a
 * supply lead-in ("the total supply of X") decides it. Two symbols and no lead-in stays null.
 */
export function deriveTokenFromText(raw: string | undefined | null): { symbol: string; chain: string | null } | null {
  if (typeof raw !== "string" || !isQuestionText(raw)) return null;
  const address = raw.match(/0x[0-9a-fA-F]{40}/)?.[0] ?? null;
  const chain = chainIn(raw);
  if (address) return { symbol: address, chain };
  const symbols = registrySymbols();
  const named = symbolsIn(raw, symbols);
  if (named.length === 0) return null;
  const distinct = new Set(named.map((s) => s.toUpperCase()));
  if (distinct.size === 1) return { symbol: named[0], chain };
  const tail = textAfterLeadIn(raw, ["total supply of", "supply of", "supply for", "of", "for"]);
  if (tail) {
    const afterLeadIn = symbolsIn(tail, symbols);
    if (new Set(afterLeadIn.map((s) => s.toUpperCase())).size === 1) return { symbol: afterLeadIn[0], chain };
  }
  return null;
}
