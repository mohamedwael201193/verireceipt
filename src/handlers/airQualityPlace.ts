// AIR_QUALITY_INDEX_GENERAL declares no typed request parameters (the contract's request block is
// null), so the node sends the question itself: a city question such as "What is the current air
// quality index in Delhi?". This module turns that text into a place name and resolves it to
// coordinates with the same Open-Meteo geocoder the weather handlers use.
//
// Nothing here guesses. Text with no place in it yields null and the caller is told what to send.
// A name the geocoder cannot bind stays a refusal (PLACE_NOT_FOUND) that says no AQI was measured,
// never a coordinate invented from a nearby guess.
import { upstreamUnavailable } from "../core/errors";
import { sha256Hex } from "../core/receipt";
import { readPublicBody } from "../core/publicSource";
import { resolveGeocode } from "./weatherForecast";

const AQI_WORD = /\b(?:air quality(?:\s+index)?|aqi)\b/i;
const COORDS = /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/;
const BARE_PLACE = /^[\p{L}][\p{L}\p{M}.'’\-, ]{1,60}$/u;
const LEADING_QUESTION = /^(?:what(?:'s| is)?|how(?:'s| is| are)|which|where|tell me|show me|give me|check|get|the|current|today'?s?)\b[\s,]*/i;
// "like", "good", "bad" and "poor" are trailing qualifiers a question can put after the place ("in Delhi like?",
// "in Delhi good or bad?"), not question words: they are stripped by TRAILING_QUALIFIER instead of refusing the
// whole answer. A real question word still refuses when it sits inside the candidate.
const QUESTION_WORD = /\b(?:what|which|how|why|when|where|who|whose|is|are|was|were|do|does|did|has|have|had|can|could|should|would|will|there|level|value|reading|index|worst|best|highest|lowest|unhealthy)\b/i;
const TRAILING_TIME = /\s+(?:right now|now|currently|today|tonight|at the moment|this\s+(?:morning|afternoon|evening))\s*$/i;
const TRAILING_QUALIFIER = /\s+(?:like|good or bad|good|bad|poor|these days|so far)\s*$/i;
const TRAILING_PUNCT = /[\s"'?!.,;:]+$/;

/** A cleaned place name, or null when what is left is not a name (a question, a stopword, a fragment). */
function cleanPlace(raw: string): string | null {
  // Punctuation comes off first: a question ends in "?", and a time phrase or qualifier only matches at the end of
  // the string, so "Sao Paulo, Brazil today?" would otherwise keep "today" inside the name.
  let text = raw.replace(TRAILING_PUNCT, "").trim();
  for (let i = 0; i < 3; i++) {
    const before = text;
    text = text.replace(TRAILING_TIME, "").replace(TRAILING_QUALIFIER, "").replace(TRAILING_PUNCT, "").trim();
    if (text === before) break;
  }
  for (let i = 0; i < 4 && LEADING_QUESTION.test(text); i++) text = text.replace(LEADING_QUESTION, "").trim();
  if (text.length < 2 || !/\p{L}/u.test(text)) return null;
  if (QUESTION_WORD.test(text)) return null;
  if (text.split(/\s+/).length > 6) return null;
  return text;
}

/**
 * The place name a caller's text names, or null when the text names none.
 *
 * Two shapes are recognised: a sentence about air quality, where the place follows "in/for/at/of"
 * ("What is the current air quality index in Delhi?" -> "Delhi"), or precedes the words air quality
 * ("Delhi air quality" -> "Delhi"); and a bare place name ("Delhi", "New York City").
 * A question that names no place returns null: the caller is told what to send rather than being
 * given a coordinate derived from unrelated words.
 */
export function derivePlaceFromText(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim().replace(/^["'“”]+|["'“”]+$/g, "").trim();
  if (!text || COORDS.test(text)) return null;

  const aqi = text.match(AQI_WORD);
  if (aqi) {
    const rest = text.slice((aqi.index ?? 0) + aqi[0].length);
    const after = rest.match(/\b(?:in|for|at|of|near)\s+(.+)$/i);
    if (after) return cleanPlace(after[1]);
    return cleanPlace(text.slice(0, aqi.index ?? 0));
  }
  if (!/\?/.test(text) && BARE_PLACE.test(text) && text.split(/\s+/).length <= 5) return cleanPlace(text);
  return null;
}

export interface ResolvedPlace {
  /** The text the place was read from, so the caller can see what was interpreted. */
  queried: string;
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  /** The geocoder's own statement of which row it took, carried into the answer. */
  selection?: string;
  geocoder_url: string;
  geocoder_body_sha256: string;
}

/**
 * Resolve a place name to coordinates with the Open-Meteo geocoder, fail-closed on ambiguity:
 * the provider's rank 1 row is taken and the selection is disclosed, never averaged or guessed.
 */
export async function geocodePlace(
  name: string,
  fetchBody: (url: string) => Promise<{ raw: string }> = url => readPublicBody(url, 64_000, 6000),
): Promise<ResolvedPlace> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`;
  let body: string;
  try {
    body = (await fetchBody(url)).raw;
  } catch {
    throw upstreamUnavailable("GEOCODER_UNREACHABLE", "the geocoder could not be reached, so the place was not resolved and no AQI is claimed");
  }
  const hit = resolveGeocode(body, name);
  return {
    queried: name,
    name: hit.name,
    admin1: hit.admin1,
    country: hit.country,
    latitude: hit.latitude,
    longitude: hit.longitude,
    selection: hit.selection,
    geocoder_url: url,
    geocoder_body_sha256: sha256Hex(Buffer.from(body, "utf8")),
  };
}

/** "Delhi, National Capital Territory of Delhi, India (28.6520, 77.2315)", for the answer text. */
export function placeLabel(place: ResolvedPlace): string {
  const named = [place.name, place.admin1, place.country].filter(Boolean).join(", ");
  return `${named} (${place.latitude.toFixed(4)}, ${place.longitude.toFixed(4)})`;
}
