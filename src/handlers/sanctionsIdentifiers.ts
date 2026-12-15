// Pure identifier parsing, normalisation and indexing for the sanctions screen. Zero I/O.
//
// The name path is fuzzy on purpose. This path is the opposite: exact only. A sanctions identifier is a
// document number, a wallet address, an IMO number; a near miss on one of those is not a weaker match, it is
// a different entity. So there is no scoring here at all - a value either normalises to the same key as a
// listed value or it does not - and the index is keyed by (class, normalised value) so a bare number can never
// be reported as if it identified someone without saying which published field it hit.

/** The identifier fields the OFAC SDN export publishes in its remarks column, as it spells them. */
const IDENTIFIER_FIELDS = [
  "Digital Currency Address",
  "Passport",
  "National ID No.",
  "Registration Number",
  "Tax ID No.",
  "Vessel Registration Identification (IMO)",
  "MMSI",
  "SWIFT/BIC",
  "Email Address",
  "Phone Number",
  "Aircraft Tail Number",
  "Aircraft Model",
  "Call Sign",
  "Vessel Type",
  "Website",
  "IMO",
] as const;

export type IdentifierField = (typeof IDENTIFIER_FIELDS)[number];

export interface ParsedIdentifier {
  /** The published field name, e.g. "Digital Currency Address". */
  field: string;
  /** For digital currency addresses, the asset the list names it under (XBT, ETH, USDT, ...). */
  asset?: string;
  /** The identifier itself, with the list's own annotations removed: "7019934211", not "7019934211 (Russia)". */
  value: string;
  /** What the list published beside the value, kept for display: "Russia" in "7019934211 (Russia)". */
  note?: string;
  /**
   * The published string exactly as the list printed it, annotation and trailing text included
   * ("484824 (Egypt) issued 18 Jan 1984"). This is what an answer shows; `value` is what it keys on.
   */
  published?: string;
}

const ALT_PREFIX = /^(alt\.|formerly|f\.k\.a\.|a\.k\.a\.)\s*/i;

/**
 * Pull every published identifier out of one entry's remarks column. Remarks are "Field value; Field value; ..."
 * with an "alt." prefix on alternates; a field may carry an asset qualifier ("Digital Currency Address - XBT").
 * Anything that is not a known identifier field is ignored, never guessed at.
 */
export function parseIdentifiers(remarks: string): ParsedIdentifier[] {
  const out: ParsedIdentifier[] = [];
  for (const part of remarks.split(";")) {
    const cleaned = part.trim().replace(ALT_PREFIX, "");
    if (!cleaned) continue;
    for (const field of IDENTIFIER_FIELDS) {
      if (!cleaned.startsWith(field)) continue;
      let rest = cleaned.slice(field.length).trim();
      let asset: string | undefined;
      if (field === "Digital Currency Address") {
        const m = /^-\s*([A-Za-z0-9]{2,10})\s+(.+)$/.exec(rest);
        if (m) { asset = m[1].toUpperCase(); rest = m[2].trim(); }
      } else if (rest.startsWith("-")) {
        // "Passport - 12345" style separators.
        rest = rest.replace(/^-\s*/, "").trim();
      }
      const raw = rest.replace(/^[:\s]+/, "").replace(/[;,.]+$/, "").trim();
      if (!raw || raw === "-0-") continue;
      // The lists annotate document numbers with the issuing country in parentheses ("7019934211 (Russia)"),
      // and 90-odd percent of passport, national ID, tax ID and registration values carry one. The number is the
      // identifier; the annotation is a display note. Keying the annotated string is what made a plain number
      // unmatchable, which is the false negative this whole path exists to fix.
      // OFAC prints the annotation in two forms: "484824 (Egypt)" and "484824 (Egypt) issued 18 Jan 1984". The
      // number is what precedes the FIRST parenthetical; everything after it is the list's own note, kept whole
      // for display. Anchoring this to the end of the string left 1,262 published passport values unmatchable.
      const annotated = /^(.*?)\s*\(([^()]*)\)(.*)$/.exec(raw);
      const value = (annotated ? annotated[1] : raw).replace(/\s*\.$/, "").trim();
      const tail = annotated ? annotated[3].replace(/[;,.]+$/, "").trim() : "";
      const note = annotated ? `${annotated[2].trim()}${tail ? ` ${tail}` : ""}`.trim() : undefined;
      if (!value) continue;
      const published = annotated ? `${value} (${annotated[2].trim()})${tail ? ` ${tail}` : ""}` : raw;
      out.push({ field, ...(asset ? { asset } : {}), value, ...(note ? { note } : {}), ...(published !== value ? { published } : {}) });
      break;
    }
  }
  return out;
}

/**
 * Normalisation, and nothing else: trim and case-fold hex, digits-only for IMO/MMSI/phone, upper-and-trim for
 * document numbers. No stemming, no punctuation removal beyond what the list itself uses, no similarity. A
 * normalisation that is too clever turns one document number into another entity's.
 */
export function normalizeIdentifier(field: string, value: string): string {
  const v = value.trim();
  switch (field) {
    case "Digital Currency Address":
      return v.toLowerCase();
    case "Vessel Registration Identification (IMO)":
    case "IMO":
    case "MMSI":
    case "Phone Number":
      return v.replace(/\D+/g, "");
    case "Email Address":
    case "Website":
      return v.toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");
    case "SWIFT/BIC":
      return v.toUpperCase().replace(/[^A-Z0-9]/g, "");
    default:
      // Passport, National ID No., Registration Number, Tax ID No., Call Sign, Aircraft Tail Number: document
      // numbers are compared upper case with internal spaces dropped, because the lists print the same number as
      // "472410022" and "472 410 022" and a person typing one form must match the other. No other edit is made.
      return v.toUpperCase().replace(/\s+/g, "");
  }
}

export interface IdentifierHit {
  field: string;
  asset?: string;
  /** The value as the list publishes it, annotation included, so the answer can show what the list shows. */
  listed_value: string;
  /** The list's own annotation beside the value, when it published one (an issuing country, for instance). */
  listed_note?: string;
  /** The normalised key the query and the list shared. */
  matched_value: string;
  entry_ids: string[];
}

export type IdentifierIndex = Map<string, Map<string, { field: string; asset?: string; value: string; entryIds: string[] }>>;

const keyOf = (field: string, normalized: string): string => `${field}\u0000${normalized}`;

/** Build the index once, when the list cache is built: field -> normalised value -> entries carrying it. */
export function buildIdentifierIndex(entries: { id: string; remarks: string }[]): IdentifierIndex {
  const index: IdentifierIndex = new Map();
  for (const entry of entries) {
    for (const id of parseIdentifiers(entry.remarks)) {
      const normalized = normalizeIdentifier(id.field, id.value);
      if (!normalized) continue;
      const k = keyOf(id.field, normalized);
      let byValue = index.get(id.field);
      if (!byValue) { byValue = new Map(); index.set(id.field, byValue); }
      const slot = byValue.get(normalized) ?? { field: id.field, asset: id.asset, value: id.published ?? id.value, entryIds: [] };
      if (!slot.entryIds.includes(entry.id)) slot.entryIds.push(entry.id);
      byValue.set(normalized, slot);
    }
  }
  return index;
}

/**
 * Look the query up in every class. The request carries no type, so trying every class is the only honest
 * reading of it; the answer then names the class that actually hit.
 */
export function matchIdentifiers(query: string, index: IdentifierIndex): IdentifierHit[] {
  const hits: IdentifierHit[] = [];
  const q = query.trim();
  if (!q) return hits;
  for (const [field, byValue] of index) {
    const normalized = normalizeIdentifier(field, q);
    if (!normalized) continue;
    const slot = byValue.get(normalized);
    if (!slot) continue;
    hits.push({ field, ...(slot.asset ? { asset: slot.asset } : {}), listed_value: slot.value, matched_value: normalized, entry_ids: [...slot.entryIds] });
  }
  // Currency addresses first, then document numbers: an address is the most specific identifier a screen sees.
  return hits.sort((a, b) => (a.field === "Digital Currency Address" ? -1 : 0) - (b.field === "Digital Currency Address" ? -1 : 0));
}

/** The sentence a hit earns: it names the class it matched, and never calls a shared value a single person. */
export function describeIdentifierHit(hit: IdentifierHit, entryNames: string[], moreThanTen: boolean): string {
  const cls = hit.field === "Digital Currency Address"
    ? `a listed digital currency address${hit.asset ? ` (${hit.asset})` : ""}`
    : `a listed ${hit.field}`;
  const count = hit.entry_ids.length;
  if (moreThanTen) {
    return `The query is ${cls} on ${count} listed entries. A bare identifier of that class does not identify anyone on its own, so the entries are counted rather than enumerated.`;
  }
  const named = entryNames.slice(0, 10).join("; ");
  return count === 1
    ? `The query is ${cls} of ${named}.`
    : `The query is ${cls} on ${count} listed entries: ${named}. A shared identifier is ${count} entries carrying it, not one person.`;
}
