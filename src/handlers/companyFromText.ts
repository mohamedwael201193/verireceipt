// A company parameter that carries a question rather than a name ("What is the registration number
// of Acme Ltd?") is read, not searched verbatim. This module takes the entity name, and the
// jurisdiction when the text names one, out of the caller's own words.
//
// It never guesses. Text with no company left in it returns null and the caller keeps its existing
// answer, and a country is only returned when the registry's own jurisdiction parser accepts it.
import { textAfterLeadIn } from "../core/deriveFromText";

/**
 * What makes a company parameter a question rather than a name: a question word anywhere in it,
 * or a trailing question mark. Nothing else qualifies. A typed name - "Do It For You Ltd",
 * "Look Up Media Ltd", "Is of Sound Mind Ltd" - contains none of these, so it can never be
 * rewritten by the derivation, which is the whole safety of the rule.
 */
const QUESTION_TRIGGER = /\?\s*$|\b(?:what|which|who|whom|whose|where|when|why|how)\b/i;
import { gleifJurisdiction } from "./gleifRegistry";

/** Phrases a question puts in front of the entity it is asking about, longest first. */
const LEAD_INS = [
  "legal name and registration number of",
  "legal name and registration of",
  "registration number of",
  "registered name of",
  "legal name of",
  "registration of",
  "company registration for",
  "registration number for",
  "registered as",
  "registered under the name",
  "registered under",
];

const QUESTION_WORD = /\b(?:what|which|who|whom|whose|how|when|where|why|is|are|was|were|does|do|did|can|could|the|a|an)\b/i;

/** A trailing jurisdiction phrase: "Acme Ltd in the UK", "Acme Ltd, Germany". */
const TRAILING_JURISDICTION = /(?:,|\s)\s*(?:registered\s+in|based\s+in|incorporated\s+in|domiciled\s+in|in)\s+([\p{L}][\p{L}\p{M}.'\u2019 -]{1,30})$/iu;

export interface DerivedCompany {
  /** The entity name as the caller's own text wrote it. */
  company: string;
  /** The jurisdiction the text named, as an ISO code the registry parser accepted, or null. */
  jurisdiction: string | null;
}

/**
 * The company a caller's text names, or null when the text is not a question or names no company.
 *
 * "What is the registration number of Acme Ltd?" -> { company: "Acme Ltd" }
 * "Who is registered as Siemens AG in Germany?" -> { company: "Siemens AG", jurisdiction: "DE" }
 */
export function deriveCompanyFromText(raw: string | undefined | null): DerivedCompany | null {
  if (typeof raw !== "string" || !QUESTION_TRIGGER.test(raw)) return null;
  const text = raw.replace(/\s+/g, " ").trim().replace(/[?!.;,\s]+$/, "");
  const tail = textAfterLeadIn(text, LEAD_INS);
  if (!tail) return null;
  let company = tail;
  let jurisdiction: string | null = null;
  const country = company.match(TRAILING_JURISDICTION);
  if (country) {
    try {
      // "the UK" and "the Netherlands" name a country with an article in front of it.
      jurisdiction = gleifJurisdiction(country[1].trim().replace(/^the\s+/i, ""));
      company = company.slice(0, country.index).replace(/[\s,]+$/, "").trim();
    } catch {
      // A phrase the registry's parser does not recognise as a country is part of the name, not a
      // jurisdiction, so nothing is stripped and no country is claimed.
      jurisdiction = null;
    }
  }
  if (company.length < 2 || company.length > 120) return null;
  if (!/\p{L}/u.test(company)) return null;
  if (QUESTION_WORD.test(company)) return null;
  if (company.split(/\s+/).length > 8) return null;
  return { company, jurisdiction };
}
