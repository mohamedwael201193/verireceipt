/** One comparable form for a place name, shared by every path that has to decide whether two spellings name the same
 *  place (2026-12-15).
 *
 *  WHY IT IS ITS OWN MODULE: the forecast path and the route path each had their own fold, and the route path's was
 *  behind - no stroked letters, no punctuation sweep - so a route ask could not match a place a weather ask matched.
 *  One implementation imported by both, the same lesson as the WMO vocabulary table.
 *
 *  THREE THINGS HAPPEN HERE, in this order, and the order is the point:
 *  1. APOSTROPHES ARE REMOVED, NOT TREATED AS BREAKS. The okina in "Hawaiʻi" (U+02BB), the modifier letter apostrophe in
 *     "Nukuʻalofa" (U+02BC), the curly and straight apostrophes, all join a name rather than split it. Turning them into
 *     spaces made "Hawaiʻi" fold to "hawai i" against "Hawaii" folding to "hawaii", which is the stroked-letter defect in
 *     another alphabet - and it is live: a real query "Hawaii" returns "Hawaiʻi Kai" with an okina.
 *  2. STROKED LETTERS ARE MAPPED TO THEIR BASE LETTER, because NFD does not decompose them and the punctuation sweep at
 *     the end would otherwise DELETE them: "Bodø" would fold to "bod", colliding with "Bod", and "Łódź" to "odz".
 *  3. THEN NFD, combining marks stripped, lower case, and everything that is not a letter or a digit becomes a space. A
 *     period and a hyphen MUST keep becoming spaces, or "St. Louis" stops matching "St Louis".
 *
 *  KNOWN AND DELIBERATELY NOT FIXED YET: ə, ŋ, ɔ and ɛ still fold to the empty string - the same failure mode as the
 *  stroked letters, in the same map, but they barely appear in this corpus's place space. They belong in the map below
 *  when they matter; listing them here so the next reader does not have to rediscover them.
 */

/** Letters with a stroke or a ligature that NFD does NOT decompose into a base letter plus a combining mark. */
const STROKED_LETTERS: Record<string, string> = {
  "\u00f8": "o", "\u00d8": "o",   // o-slash
  "\u0142": "l", "\u0141": "l",   // l-stroke
  "\u0111": "d", "\u0110": "d",   // d-stroke
  "\u00f0": "d", "\u00d0": "d",   // eth
  "\u00fe": "th", "\u00de": "th", // thorn
  "\u00df": "ss",                  // eszett
  "\u00e6": "ae", "\u00c6": "ae", // ae ligature
  "\u0153": "oe", "\u0152": "oe", // oe ligature
  "\u0127": "h",                   // h-stroke
  "\u0131": "i",                   // dotless i
  "\u0167": "t",                   // t-stroke
};

/** Characters that sit INSIDE a name. Removed before anything else so they join the halves instead of splitting them:
 *  straight apostrophe, left and right single quotation marks, the okina (U+02BB) and the modifier letter apostrophe
 *  (U+02BC). */
const NAME_INTERNAL_CHARS = /[\u0027\u2018\u2019\u02bb\u02bc]/g;

/** The comparable form of a place name. */
export function foldPlace(value: string): string {
  return value
    .replace(NAME_INTERNAL_CHARS, "")
    .replace(/[\u00f8\u00d8\u0142\u0141\u0111\u0110\u00f0\u00d0\u00fe\u00de\u00df\u00e6\u00c6\u0153\u0152\u0127\u0131\u0167]/g, (c) => STROKED_LETTERS[c] ?? c)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
