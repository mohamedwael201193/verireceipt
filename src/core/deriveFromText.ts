// Text derivation for the rule "never refuse a request when a usable parameter can be derived
// from the text that was supplied".
//
// The rule is additive: a typed parameter that parses is handled exactly as before, and this
// module is only consulted once the typed path has failed. It never invents a value - every
// function here returns null when the text does not carry one, and the caller keeps its existing
// refusal in that case. What it does return is always the text's own words, carried back so the
// answer can say what was read.

/** A phrase found in a caller's text, with the span it occupied so the answer can name it. */
export interface Span {
  /** The matched words as they appear in the caller's own string. */
  text: string;
  /** The phrase from the caller's list that matched, normalized to lower case. */
  phrase: string;
  start: number;
  end: number;
}

/** Whether the string reads as a question or an instruction rather than a bare value. */
export function isQuestionText(raw: string | undefined | null): boolean {
  if (typeof raw !== "string") return false;
  const t = raw.trim();
  if (!t) return false;
  if (/\?/.test(t)) return true;
  return /^(?:what|which|who|whom|whose|where|when|why|how|tell\s+me|show\s+me|give\s+me|find|look\s+up|get|is|are|was|were|does|do|did|can|could|please)\b/i.test(t);
}

/**
 * A copy of the string, lowercased, with every non-letter and non-digit character replaced by a
 * space at the same index. Matching runs on this copy so a span's start and end are also valid
 * indices into the caller's original string, which is what gets carried back.
 */
export function maskForMatching(raw: string): string {
  // One character for one character, so a span found here is also a span of the original.
  return raw.toLowerCase().replace(/[^\p{L}\p{N}]/gu, " ");
}

function maskPhrase(phrase: string): string {
  return phrase.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

/**
 * Every place the phrase appears in the masked text as whole words. Whole-word matching is the
 * point: "eth" must not match inside "ethereum", and "us" must not match inside "USDC".
 */
export function findPhraseSpans(masked: string, phrase: string): Span[] {
  const p = maskPhrase(phrase);
  if (!p) return [];
  const hay = ` ${masked} `;
  const needle = ` ${p} `;
  const out: Span[] = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) break;
    out.push({ text: "", phrase: p, start: at, end: at + p.length });
    from = at + 1;
  }
  return out;
}

/** The longest phrases from the list that appear in the text, left to right, none overlapping. */
export function longestPhraseMatches(raw: string, phrases: string[]): Span[] {
  const masked = maskForMatching(raw);
  const found: Span[] = [];
  for (const phrase of phrases) for (const span of findPhraseSpans(masked, phrase)) found.push(span);
  found.sort((a, b) => a.start - b.start);
  // Keep only the longest phrase at each position: "inflation rate" beats "inflation".
  const kept: Span[] = [];
  for (const span of found) {
    const clash = kept.findIndex((k) => span.start < k.end && k.start < span.end);
    if (clash < 0) { kept.push(span); continue; }
    if (span.end - span.start > kept[clash].end - kept[clash].start) kept[clash] = span;
  }
  return kept.sort((a, b) => a.start - b.start).map((s) => ({ text: raw.slice(s.start, s.end).trim(), phrase: s.phrase, start: s.start, end: s.end }));
}

const LEADING_QUESTION = /^(?:what(?:'s|\s+is|\s+are)?|which|who(?:'s|\s+is)?|where|when|why|how(?:\s+many|\s+much)?|tell\s+me|show\s+me|give\s+me|find|look\s+up|get|check|please)\b[\s,:-]*/i;

/**
 * The text with a leading question or instruction removed and trailing punctuation and question
 * marks stripped: "What is the registration number of Acme Ltd?" -> "the registration number of
 * Acme Ltd". Used only to reach the part of a sentence that names the thing being asked about.
 */
export function stripQuestionScaffolding(raw: string): string {
  let text = raw.replace(/\s+/g, " ").trim().replace(/[?!.;,\s]+$/, "");
  for (let i = 0; i < 4 && LEADING_QUESTION.test(text); i++) text = text.replace(LEADING_QUESTION, "").trim();
  return text;
}

/** The text after the last of the given lead-in words, or null when none appears. */
export function textAfterLeadIn(raw: string, leadIns: string[]): string | null {
  const masked = maskForMatching(raw);
  let best = -1;
  for (const lead of leadIns) {
    for (const span of findPhraseSpans(masked, lead)) if (span.end > best) best = span.end;
  }
  if (best < 0) return null;
  const tail = raw.slice(best).replace(/^[\s,:-]+/, "").replace(/[?!.;,\s]+$/, "").trim();
  return tail || null;
}
