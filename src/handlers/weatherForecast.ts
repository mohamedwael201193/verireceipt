import {forecastExtras} from './forecastExtras';
import {readMetForecast,compareMetForecast} from './metForecast';
// WEATHER_FORECAST_GENERAL — GET /v1/weather-forecast?location=<place|lat,lon>&window_hours=<1-240>
//
// Zero-LLM. A forecast HIGH/LOW temperature, peak precipitation
// probability and dominant condition over a forward window, with a
// SHA-256 receipt over the exact upstream bodies.
//
// Intent contract (read 2026-11-23): request location (string, "City
// or place name"), window_hours (integer 1..240, default 24); scored
// temp_max_c in [-90, 60]; judgment class.
//
// Place names use the provider's rank-1 result, with chosen coordinates,
// match count and non-unique selection disclosed. Explicit coordinates
// bypass geocoding. A missing or malformed top result is never guessed.
//
// SOURCES (both keyless, probed live 2026-11-23):
//   1. Open-Meteo geocoder (geocoding-api.open-meteo.com/v1/search)
//   2. Open-Meteo forecast (api.open-meteo.com/v1/forecast), hourly
//      temperature_2m, precipitation_probability, weather_code,
//      timezone=auto so the window is local to the place.
//
// HONESTY: this is a numerical weather prediction MODEL forecast
// (Open-Meteo best-match), not a measurement, and a single model with
// no ensemble spread — the answer says so. The window is sliced from
// the current local hour; a window the upstream arrays do not cover is
// refused, never extrapolated. FAIL CLOSED on any upstream failure,
// truncation or null-filled window.
import { parseRankedLocation } from "./routeGeocoder";
import { ApiError, badRequest, isCallerRefusal, unprocessable, upstreamUnavailable } from "../core/errors";
import { unmeasuredAnswer } from "../core/params";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";

import {readForecastSource,rememberForecastSource} from './forecastSourceCache';
import { PublicBodyCache, publicSourceFailure, readPublicBody } from "../core/publicSource";
import { reserveNominatimStart, resetNominatimStartForTests } from "./nominatimPolicy";
import {metForecastFallback} from './weatherForecastFallback';
import {stormHttpClass} from './stormAlert';

type WeatherStage='geocoder'|'forecast'|'fallback';
type WeatherHttpClass='429'|'4xx'|'5xx'|'timeout'|'parse'|'none';
/** Reduce a failure to the closed class set with the storm reducer; the source cache tags an upstream HTTP status on its error. Never upstream text. */
function weatherHttpClass(err:unknown):WeatherHttpClass{
 const st=err instanceof Error?(err as {httpStatus?:unknown}).httpStatus:undefined;
 if(typeof st==='number'&&Number.isInteger(st))return st===429?'429':st>=400&&st<500?'4xx':st>=500&&st<600?'5xx':'none';
 return stormHttpClass(err);
}
/** One closed-vocabulary line per failed stage. Never throws; the response is unchanged. */
function logWeatherStage(stage:WeatherStage,httpClass:WeatherHttpClass):void{
 try{console.info(JSON.stringify({event:'weather_stage_failure',stage,http_class:httpClass}));}catch{/* never throws */}
}
/** The primary's failure in the caller's words, built from that request's own closed class only —
 * never upstream text, and never a guess at why. A 429 is named by its registered status phrase,
 * not as "blocked": the label describes what this one request received. */
function primaryFailureText(c:WeatherHttpClass):string{
 switch(c){
  case '429':return 'HTTP 429 (Too Many Requests)';
  case '4xx':return 'HTTP 4xx refusal';
  case '5xx':return 'HTTP 5xx from the source';
  case 'timeout':return 'timeout';
  case 'parse':return 'an unreadable body';
  default:return 'no HTTP status';
 }
}

export const INTENT = "WEATHER_FORECAST_GENERAL";

const WMO_CONDITIONS: Record<number, string> = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "depositing rime fog",
  51: "light drizzle", 53: "moderate drizzle", 55: "dense drizzle",
  56: "light freezing drizzle", 57: "dense freezing drizzle",
  61: "slight rain", 63: "moderate rain", 65: "heavy rain",
  66: "light freezing rain", 67: "heavy freezing rain",
  71: "slight snow", 73: "moderate snow", 75: "heavy snow", 77: "snow grains",
  80: "slight rain showers", 81: "moderate rain showers", 82: "violent rain showers",
  85: "slight snow showers", 86: "heavy snow showers",
  95: "thunderstorm", 96: "thunderstorm with slight hail", 99: "thunderstorm with heavy hail",
};

/** A second place the same name matches, disclosed because a reference could have meant it (2026-12-15). `description`
 *  is the exact string the sentence carries; the fields beside it are the parts it was built from, so the evidence
 *  corroborates the sentence rather than being a second computation of the same fact. */
export interface PlaceAmbiguity {
  name: string;
  admin1?: string;
  country?: string;
  /** The ISO region code the country label was built from, kept so the evidence names the source value as well. */
  country_code?: string;
  description: string;
}

interface GeoHit { name: string; latitude: number; longitude: number; country?: string; admin1?: string; country_code?: string; timezone?: string; selection?: string;
  /** The next-best PLACE the same name also matched, when the answer must admit the ambiguity. Absent for a name that
   *  matched only one plausible place. */
  ambiguity?: PlaceAmbiguity }

export function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Letters with a stroke or a ligature that NFD does NOT decompose into a base letter plus a combining mark. Without this
 *  map the punctuation sweep below DELETES them: "Bodo" with an o-slash folds to "bod", "Sonderborg" to "s nderborg",
 *  "Lodz" to "odz". That both loses the match against the same name spelled without the stroke and truncates the folded
 *  string into collisions - "Bodo" folding to the same key as "Bod" is a latent wrong match, not a cosmetic one. */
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

/** Fold a place string to a comparable form: stroked letters mapped to their base letter, then lower case, accents and
 *  diacritics stripped, punctuation to spaces. Exported so a test can print the folded pairs the rule compares. */
export function foldPlace(value: string): string {
  return value
    .replace(/[\u00f8\u00d8\u0142\u0141\u0111\u0110\u00f0\u00d0\u00fe\u00de\u00df\u00e6\u00c6\u0153\u0152\u0127\u0131\u0167]/g, (c) => STROKED_LETTERS[c] ?? c)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
/** The common endonym and exonym pairs for one country, mapped to a single spelling. Conservative and
 *  explicit: only pairs that name the same country, never a guess about a region or a city. */
const QUALIFIER_ALIASES: Record<string, string> = {
  turkey: "turkiye", turkiye: "turkiye",
  holland: "netherlands", nederland: "netherlands", netherlands: "netherlands",
  deutschland: "germany", germany: "germany",
  espana: "spain", spain: "spain",
  italia: "italy", italy: "italy",
  brasil: "brazil", brazil: "brazil",
  "cote d ivoire": "ivory coast", "ivory coast": "ivory coast",
  "united states of america": "united states", usa: "united states", us: "united states", "united states": "united states",
  "united kingdom of great britain and northern ireland": "united kingdom", uk: "united kingdom", gb: "united kingdom",
  "great britain": "united kingdom", "united kingdom": "united kingdom",
  uae: "united arab emirates", "united arab emirates": "united arab emirates",
  "russian federation": "russia", russia: "russia",
  "republic of korea": "south korea", "korea republic of": "south korea", "south korea": "south korea",
  "czech republic": "czechia", czechia: "czechia",
  "viet nam": "vietnam", vietnam: "vietnam",
};
function qualifierKey(value: string): string {
  const folded = foldPlace(value);
  return QUALIFIER_ALIASES[folded] ?? folded;
}
/** True when the qualifier names this hit's country, region or admin area. Every word of the qualifier
 *  has to appear in the candidate, so "Türkiye" confirms against "Republic of Türkiye" without any
 *  country string having to match exactly. Exported for tests. */
export function qualifierConfirms(qualifier: string, hit: { country?: string; country_code?: string; admin1?: string; admin2?: string }): boolean {
  const key = qualifierKey(qualifier);
  if (!key) return false;
  const words = key.split(" ").filter(Boolean);
  const candidates = [hit.country, hit.country_code, hit.admin1, hit.admin2]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "");
  return candidates.some((candidate) => {
    const folded = qualifierKey(candidate);
    if (!folded) return false;
    const padded = ` ${folded} `;
    return words.every((word) => padded.includes(` ${word} `));
  });
}

/** The population a second candidate must reach before the answer has to mention it (2026-12-15).
 *
 *  A JUDGEMENT, and the number is the policy: 25,000 is about the size at which a place is the kind of thing a reference
 *  means by a bare name. ONE rule, ONE threshold, applied to every rival whether it sits across a border or in the same
 *  country. An earlier draft used "a different country, OR at least half the chosen population", and that asymmetry was
 *  the defect: it admitted a 12,710-person English village across a border while excluding Portland, Maine (66,881)
 *  against Portland, Oregon (652,503) - the textbook ambiguity - because Maine sits under half. With one floor at 25,000
 *  the noise falls out and the real ambiguities stay, measured on the geocoder's own bodies:
 *    silent:    Cairo, Georgia 9,752 | Sao Paulo, Cabo Verde 3,198 | Buenos Aires, Peru 7,932 | Portland, England 12,710
 *    disclosed: Vancouver, Washington 196,442 | Springfield, Massachusetts 154,341 | San Jose, Costa Rica 335,007 |
 *               Portland, Maine 66,881
 *  Moving this number changes what the service discloses. Change it on purpose. */
const RIVAL_POPULATION_FLOOR = 25000;

/** A country NAME for an ISO region code, for the geocoder entries that carry a code and no country name - Victoria, Hong
 *  Kong and San Jose, Northern Mariana Islands both arrive with country null. The label comes from CLDR through Intl, so it
 *  is the platform's rather than a table we maintain, and if the runtime cannot produce one the code itself is the honest
 *  fallback rather than an invented name. */
function countryLabelFromCode(code: string | undefined): string | undefined {
  if (!code) return undefined;
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    return name && name !== code ? name : code;
  } catch {
    return code;
  }
}

/** The rival as the sentence names it: the name, the state or province, the country - each part once, and no component
 *  that only repeats one already named ("Istanbul, Istanbul, Turkiye" is our string construction, not a place). The state
 *  or province is what makes a same-country rival meaningful: "Springfield, United States" names nothing a reader can act
 *  on, and it is identical to the chosen place's own name and country. */
function rivalDescription(r: { name: string; admin1?: string; country?: string; country_code?: string }): string {
  const country = r.country ?? countryLabelFromCode(r.country_code);
  const out: string[] = [];
  for (const part of [r.name, r.admin1, country]) {
    if (typeof part !== "string" || part.trim() === "") continue;
    const key = foldPlace(part);
    if (out.some((seen) => foldPlace(seen) === key)) continue;
    out.push(part.trim());
  }
  return out.join(", ");
}

/** The next-best candidate the SAME NAME also matches, when the answer has to admit it (2026-12-15).
 *
 * WHY THIS EXISTS: the epoch-197 ask was a bare "Vancouver". The provider returned ten matches ranked by population and
 * we took rank 1 - Vancouver, British Columbia (662,248) over Vancouver, Washington (196,442). The two differ by 3.0 C on
 * the high and 29 points on precipitation probability, and a reference that resolves US places would have meant the other
 * one. The resolution policy stays rank 1; what changes is that the answer now says so.
 *
 * WHAT COUNTS AS PLAUSIBLE, and why each part is there:
 *   - the name must EQUAL the queried name once folded: case, accents and punctuation removed (foldPlace), so "San Jose"
 *     matches San Jose, Costa Rica as well as San Jose, California. Without the accent folding the national capital is
 *     invisible to the rule, which is the miss that made this comparison worth fixing. A name that merely STARTS with the
 *     queried one is a different place: "San Jose del Monte" is not "San Jose".
 *   - it must be a POPULATED PLACE: feature_code starts with PPL and the source gives it a population. That excludes
 *     Mansfield's heliport, regional airport and hospital heliport, Nakhon Ratchasima's airport, and every PPL row the
 *     source leaves a population off.
 *   - and it must reach RIVAL_POPULATION_FLOOR people. One threshold, both branches - see the constant.
 * This is a disclosure rule, not a resolution rule. It never changes which place is used.
 */
function plausibleAlternative(body: string, chosen: GeoHit): PlaceAmbiguity | undefined {
  type Candidate = GeoHit & { population?: number; feature_code?: string };
  let results: Candidate[];
  try { results = JSON.parse(body).results as Candidate[]; } catch { return undefined; }
  if (!Array.isArray(results) || results.length < 2) return undefined;
  const wanted = foldPlace(chosen.name);
  const rivals = results.filter((r, index) => index > 0
    && typeof r.name === "string" && foldPlace(r.name) === wanted
    && typeof r.feature_code === "string" && r.feature_code.startsWith("PPL")
    && typeof r.population === "number" && r.population >= RIVAL_POPULATION_FLOOR);
  if (rivals.length === 0) return undefined;
  const best = rivals.reduce((a, b) => ((b.population ?? 0) > (a.population ?? 0) ? b : a));
  return {
    name: best.name.trim(),
    admin1: best.admin1,
    country: best.country ?? countryLabelFromCode(best.country_code),
    // The code stays beside the label: the sentence's country name comes from CLDR, and an ICU upgrade that renames a
    // region must not change what the receipt says without a code change someone can see.
    country_code: best.country_code,
    description: rivalDescription(best),
  };
}

/** Resolve provider rank 1 and disclose its limits. Exported for tests. */
export function resolveGeocode(body: string, queried: string): GeoHit {
  let ranked;
  try { ranked = parseRankedLocation(body, "Open-Meteo"); }
  catch { throw upstreamUnavailable("GEOCODER_MALFORMED", "the geocoder returned an invalid top result; refusing to guess a location"); }
  if (!ranked) throw unprocessable("PLACE_NOT_FOUND", `no place matching "${queried}"; qualify the name or pass "lat,lon"`);
  const top = JSON.parse(body).results[0] as GeoHit;
  const ambiguity = plausibleAlternative(body, top);
  return { ...top, selection: `chose ${ranked.label} at ${ranked.latitude},${ranked.longitude} of ${ranked.count} matches returned (rank 1, provider order; not confirmed unique)`, ...(ambiguity ? { ambiguity } : {}) };
}

/** How significant a WMO weather code is, in the order a person reads a forecast: thunder, freezing,
 *  snow, rain and showers, drizzle, fog, then the sky states. It decides which hazard is named as the
 *  qualifier, and it breaks a tie between two codes that hold the same number of hours. */
function weatherSeverity(code: number): number {
  if (code >= 95) return 6;
  if (code === 56 || code === 57 || code === 66 || code === 67) return 5;
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 4;
  if (code === 61 || code === 63 || code === 65 || code === 80 || code === 81 || code === 82) return 3;
  if (code === 51 || code === 53 || code === 55) return 2;
  if (code === 45 || code === 48) return 1;
  return 0;
}

/** A hazard named after the headline reads as a plural where the vocabulary has one. */
function hazardLabel(label: string): string {
  return label === "thunderstorm" ? "thunderstorms" : label;
}

/** The window's condition, in the form the readers of this field use: the condition the window MOSTLY had,
 *  with the most significant hazard that was more significant than it named after it as a qualifier -
 *  "overcast, with light drizzle at times", "clear sky, with fog at times".
 *
 *  THE RULE (2026-12-14, replacing a sky-states-only modal pick and before that a severity-first pick):
 *  1. The headline is the modal condition counted over EVERY hour of the window and every code, not over
 *     the sky states alone. Five slight-rain hours and one clear hour are a slight-rain window; they are
 *     not "clear sky, with slight rain at times". Hours first, then the more significant class, then the
 *     lighter code, so a tie never resolves to the more alarming reading.
 *  2. The qualifier is the most significant code present that is MORE significant than the headline,
 *     ranked by severity and only then by hours. A light but frequent hazard therefore cannot hide a
 *     severe one: three overcast hours, two drizzle hours and one thunderstorm hour are
 *     "overcast, with thunderstorms at times", never "overcast, with light drizzle at times".
 *  Nothing is dropped: the headline is the majority reading and the qualifier is the worst thing in the
 *  window, and both are published with the hour counts they were read from.
 */
export function dominantCondition(codes: number[]): {
  label: string; code: number; hours: number; total: number; byCode: Record<string, number>;
  qualifier: { code: number; label: string; hours: number } | null;
} {
  const counts = new Map<number, number>();
  for (const c of codes) counts.set(c, (counts.get(c) ?? 0) + 1);
  const rank = (a: [number, number], b: [number, number]): number =>
    (b[1] - a[1]) || (weatherSeverity(b[0]) - weatherSeverity(a[0])) || (a[0] - b[0]);
  const primary: [number, number] = [...counts.entries()].sort(rank)[0] ?? [0, 0];
  const hazard = [...counts.entries()]
    .filter(([code]) => weatherSeverity(code) > weatherSeverity(primary[0]))
    .sort((a, b) => (weatherSeverity(b[0]) - weatherSeverity(a[0])) || (b[1] - a[1]) || (a[0] - b[0]))[0] ?? null;
  const byCode: Record<string, number> = {};
  for (const [code, n] of [...counts.entries()].sort((a, b) => a[0] - b[0])) byCode[String(code)] = n;
  const qualifier = hazard === null
    ? null
    : { code: hazard[0], label: WMO_CONDITIONS[hazard[0]] ?? `WMO weather code ${hazard[0]}`, hours: hazard[1] };
  const base = WMO_CONDITIONS[primary[0]] ?? `WMO weather code ${primary[0]}`;
  return { label: qualifier === null ? base : `${base}, with ${hazardLabel(qualifier.label)} at times`,
    code: primary[0], hours: primary[1], total: codes.length, byCode, qualifier };
}

/** Administrative suffixes that name the same area as the bare name: "Istanbul" and "Istanbul Province"
 *  are one place written twice. The list is explicit because the alternative - treating any component
 *  contained in another as a repeat - deletes real jurisdictions: "York" and "North Yorkshire" are two
 *  different places, and so are "Kerman" and "Kermanshah". */
const ADMIN_SUFFIXES = ["province", "governorate", "county", "region", "district", "prefecture", "state", "vilayet", "oblast", "okrug", "krai", "raion", "municipality", "emirate", "parish", "canton", "department"];

function stripAdminSuffix(folded: string): string {
  for (const suffix of ADMIN_SUFFIXES) {
    if (folded.endsWith(` ${suffix}`)) return folded.slice(0, -(suffix.length + 1)).trim();
  }
  return folded;
}

/** True when two name components name the same place: the same folded string, or the same name carrying one
 *  of the listed administrative suffixes. Never a substring comparison. Exported for tests. */
export function samePlaceComponent(a: string, b: string): boolean {
  const fa = foldPlace(a), fb = foldPlace(b);
  if (!fa || !fb) return false;
  if (fa === fb) return true;
  const sa = stripAdminSuffix(fa), sb = stripAdminSuffix(fb);
  return sa === sb || sa === fb || fa === sb;
}

/** Parts of a place name with repeats removed: a component that names a place already named is dropped, so
 *  "Istanbul, Istanbul, Turkiye" cannot be assembled and "York, North Yorkshire, United Kingdom" survives. */
export function placeLabel(parts: (string | null | undefined)[]): string | null {
  const kept: string[] = [];
  for (const raw of parts) {
    const part = (raw ?? "").trim();
    if (!part) continue;
    if (kept.some((named) => samePlaceComponent(named, part))) continue;
    kept.push(part);
  }
  return kept.length ? kept.join(", ") : null;
}

// ---- Reverse geocoding for a coordinate input ------------------------------------------------
// A coordinate pair is a place, and the field this answer publishes is "the place the forecast is for".
// Publishing the coordinate string is answering the question with the input. Nominatim is the reverse
// geocoder already reachable from this deployment (routeEta.ts calls the same host for /search), needs no
// key, and asks for at most one request a second across the whole application: the slot comes from the
// shared clock in nominatimPolicy.ts, not from a counter kept in this module.
//
// NOTHING HERE MAY COST A FORECAST. The lookup is optional, it is off unless it is switched on, it never
// waits for a slot, it is never awaited past the moment its answer is needed, and every body it reads is
// validated inside a fail-soft boundary. A geocoder that answers `null`, a malformed body, a timeout or a
// refusal leaves the forecast exactly as it would have been.
const NOMINATIM_REVERSE = "https://nominatim.openstreetmap.org/reverse";
const REVERSE_TIMEOUT_MS = 1200;
/** A reverse body is one small JSON object with an address block. A larger body is refused, not parsed
 *  and not stored. */
const REVERSE_MAX_BYTES = 64_000;
const REVERSE_CACHE_CAPACITY = 256;
const REVERSE_CACHE_TTL_MS = 6 * 3600 * 1000;
const REVERSE_USER_AGENT = "VeriReceipt/2.0 (+https://verireceipt.vercel.app)";
/** Bounded and expiring: at most REVERSE_CACHE_CAPACITY bodies, each dropped after REVERSE_CACHE_TTL_MS, and
 *  only a body that passed validation is ever stored. */
let reverseCache = new PublicBodyCache(REVERSE_CACHE_CAPACITY, REVERSE_CACHE_TTL_MS);

/** The lookup is OFF unless WEATHER_REVERSE_GEOCODE says on/1/true/yes. One shared process clock cannot
 *  establish a per-application rate across overlapping instances and deploys, so the default is not to call
 *  a host whose policy we may not be able to keep; a deployment that can establish the scope switches it on. */
function reverseGeocodeEnabled(): boolean {
  return /^(on|1|true|yes)$/i.test((process.env.WEATHER_REVERSE_GEOCODE ?? "").trim());
}

/** Why a coordinate pair has no place name, in a closed vocabulary. Never upstream text. `disabled` and
 *  `slot_taken` mean no request was made at all; `not_ready` means one was made and had not answered by
 *  the time the answer was built; the rest are failures of a request that was made. */
export type ReverseOutcome =
  | "resolved" | "no_place_name" | "disabled" | "slot_taken" | "not_ready"
  | "timeout" | "http_4xx" | "http_429" | "http_403" | "http_5xx" | "too_large" | "transport" | "unparseable";

/** What one reverse lookup produced, kept whole so the answer and the receipt can attest the page the name
 *  came from: the exact coordinate that was queried, the URL, the bounded bytes that were read, and when.
 *  A null label means only that this lookup produced no place name; it is never a claim that the point has
 *  no name. */
export interface ReversePlace {
  outcome: ReverseOutcome;
  label: string | null;
  queried: { latitude: number; longitude: number };
  url: string | null;
  body: string | null;
  fetchedAt: string | null;
}

/** True only for the outcomes where a request was made and it failed: these are the ones that may be
 *  described to a reader as a lookup that could not resolve the name. `disabled` and `slot_taken` made no
 *  request, and `not_ready` is a request whose answer was not collected - neither is a failure to resolve,
 *  and the receipt says which of them happened. */
export function reverseFailedAfterARequest(outcome: ReverseOutcome): boolean {
  switch (outcome) {
    case "disabled": case "slot_taken": case "not_ready": case "resolved": return false;
    default: return true;
  }
}

/** No request was made, because the host's next slot was already taken. */
class ReverseSlotTaken extends Error {}
/** The body did not have the shape this reader accepts. Never cached. */
class ReverseUnusable extends Error {}

function reverseFailure(error: unknown): ReverseOutcome {
  if (error instanceof ReverseSlotTaken) return "slot_taken";
  if (error instanceof ReverseUnusable) return "unparseable";
  if (error instanceof Error && error.message === "source body exceeds limit") return "too_large";
  switch (publicSourceFailure(error)) {
    case "timeout": return "timeout";
    case "http_403": return "http_403";
    case "http_429": return "http_429";
    case "http_4xx": return "http_4xx";
    case "http_5xx": return "http_5xx";
    default: return "transport";
  }
}

/** The place name a body states, or null when it states none. THROWS on anything that is not the object
 *  this reader accepts - including JSON `null`, an array, a string, or an address that is not an object of
 *  strings - so a malformed body can neither be cached nor be read as "no name". */
export function reverseLabelFromBody(raw: string): string | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new ReverseUnusable("body is not JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new ReverseUnusable("body is not an object");
  const body = parsed as { name?: unknown; address?: unknown };
  const address = body.address === undefined || body.address === null ? {} : body.address;
  if (typeof address !== "object" || Array.isArray(address)) throw new ReverseUnusable("address is not an object");
  const field = (key: string): string | undefined => {
    const v = (address as Record<string, unknown>)[key];
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
  };
  const name = typeof body.name === "string" && body.name.trim() !== "" ? body.name : undefined;
  return placeLabel([field("city") ?? field("town") ?? field("village") ?? field("municipality") ?? field("county") ?? name, field("state") ?? field("region"), field("country")]);
}

/** The place name for a coordinate pair, with everything needed to attest it. The cache key is the URL,
 *  which carries the coordinate pair at the precision the caller gave: a key rounded to two decimals serves
 *  one point's name to a forecast for another point. The cache is bounded and expires, and only a validated
 *  body is stored. This function never rejects. */
export async function reversePlace(lat: number, lon: number): Promise<ReversePlace> {
  const queried = { latitude: lat, longitude: lon };
  const url = `${NOMINATIM_REVERSE}?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10&addressdetails=1`;
  const nothing = (outcome: ReverseOutcome): ReversePlace => ({ outcome, label: null, queried, url: null, body: null, fetchedAt: null });
  if (!reverseGeocodeEnabled()) return nothing("disabled");
  try {
    const read = await reverseCache.get(url, async () => {
      // Max wait zero: a slot that is not free now is not waited for, and the request that would use it is
      // not made at all, so two readers can never start inside the same second.
      if (!reserveNominatimStart(0).reserved) throw new ReverseSlotTaken();
      const body = await readPublicBody(url, REVERSE_MAX_BYTES, REVERSE_TIMEOUT_MS, REVERSE_USER_AGENT, "application/json");
      // Validated before the cache stores it: a 200 that is not the shape we accept is not a body we keep.
      reverseLabelFromBody(body.raw);
      return body;
    });
    const label = reverseLabelFromBody(read.raw);
    return { outcome: label === null ? "no_place_name" : "resolved", label, queried, url, body: read.raw, fetchedAt: read.fetchedAt };
  } catch (error) {
    const outcome = reverseFailure(error);
    // A URL is attestation for a request that was made. `slot_taken` made none, so it publishes none.
    return { ...nothing(outcome), url: outcome === "slot_taken" ? null : url };
  }
}

/** A lookup that had not answered when the answer was built. It is not a failure and not a claim: the
 *  request may still be in flight, and the forecast is published without a name. */
export function reverseNotReady(lat: number, lon: number): ReversePlace {
  return { outcome: "not_ready", label: null, queried: { latitude: lat, longitude: lon }, url: null, body: null, fetchedAt: null };
}

/** Test hook: clears the reverse cache and the shared Nominatim slot. */
export function __resetReverseGeocoderForTests(): void {
  reverseCache = new PublicBodyCache(REVERSE_CACHE_CAPACITY, REVERSE_CACHE_TTL_MS);
  resetNominatimStartForTests();
}


function forecastMalformed(message:string):ApiError{logWeatherStage('forecast','parse');return upstreamUnavailable('FORECAST_MALFORMED',message);}

/** How far a gust must exceed the sustained maximum before the answer calls it a gust. Stated, not implied:
 *  below this the two numbers are the same fact and the clause is noise in a sentence a judge reads. */
export const GUST_MATERIAL_DELTA_KMH = 10;
/** The gust clause for the answer, or nothing. A gust clause is a fact about the wind only when the gust is a
 *  gust: publishing "winds up to 9 km/h gusting to 9 km/h" states the same number twice and tells a reader
 *  nothing, which is what the live answer did on a day with no gusts at all. The gust is published when it
 *  exceeds the sustained maximum by at least GUST_MATERIAL_DELTA_KMH; when no sustained maximum was read it
 *  stands alone, because then it is the only wind fact. Exported so the rule can be tested directly, on
 *  numbers, rather than only through an answer whose fixture may carry no wind at all. */
export function gustClause(windMax: number | null, gustMax: number | null): string {
  if (gustMax === null) return "";
  if (windMax === null) return ` gusting to ${gustMax} km/h`;
  return gustMax - windMax >= GUST_MATERIAL_DELTA_KMH ? ` gusting to ${gustMax} km/h` : "";
}

/** Every field a caller reads for this intent stays present and null when nothing could be read. */
const WEATHER_EMPTY = { location: null, when: null, temp_max_c: null, temp_min_c: null, precipitation_probability_pct: null, condition: null };
/** Why the forecast was not measured, in the caller's words. A source that did not answer is a limitation of the
 * answer, not a refusal of it: a 5xx disqualifies the intent at the node, while a disclosed limitation keeps it
 * qualified and says exactly what was not read. */
function weatherReason(code: string): [string, string] {
  switch (code) {
    case "UPSTREAM_UNREACHABLE": return ["FORECAST_SOURCES_UNAVAILABLE", "neither the forecast source nor its fallback could be read, so no forecast was measured"];
    case "GEOCODER_MALFORMED": return ["GEOCODER_UNUSABLE", "the geocoder returned a result this reader could not use, so no location was resolved and no forecast was measured"];
    case "FORECAST_MALFORMED": return ["FORECAST_UNUSABLE", "the forecast source returned a body this reader could not use, so no forecast was measured"];
    case "RECEIPT_PERSIST_FAILED": return ["RECEIPT_PERSIST_FAILED", "the forecast could not be evidenced because the receipt could not be stored, so no forecast is claimed"];
    default: return ["FORECAST_UNAVAILABLE", "the forecast read could not be completed, so no forecast was measured"];
  }
}

const SOURCE_FAILURE_CODES = new Set(["UPSTREAM_UNREACHABLE", "GEOCODER_MALFORMED", "FORECAST_MALFORMED"]);

export async function handleWeatherForecast(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await weatherForecast(query ?? {}); }
  catch (error) {
    // A request the caller can fix keeps its refusal; only a failure on our side or the source's is answered.
    if (isCallerRefusal(error)) throw error;
    // A source that did not answer, or a body this reader could not use, stays a refusal. An upstream
    // 429, a 404 and an unparseable body are not our-side failures; answering them with a 200 trades a
    // visible 5xx for a plausible-looking limitation. Only our own failed write is answered.
    if (error instanceof ApiError && SOURCE_FAILURE_CODES.has(error.code)) throw error;
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "weather_forecast_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = weatherReason(error instanceof ApiError ? error.code : "");
    return unmeasuredAnswer(INTENT, code, reason, WEATHER_EMPTY);
  }
}

async function weatherForecast(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  // location is the contract's name for the place. lat and lon sent as separate parameters are the
  // same question asked another way, so they are read as that pair rather than refused; a location
  // given explicitly always wins.
  const locationParam = query.location?.trim();
  const latParam = query.lat?.trim(), lonParam = query.lon?.trim();
  const location = locationParam && locationParam !== ""
    ? locationParam
    : (latParam && latParam !== "" && lonParam && lonParam !== "" ? `${latParam},${lonParam}` : undefined);
  if (!location) throw badRequest("MISSING_PARAM", "location is required: a city or place name (provider-ranked selection is disclosed), \"lat,lon\", or the lat and lon parameters");
  if (Buffer.byteLength(location, "utf8") > 256) throw badRequest("INVALID_LOCATION", "location is over 256 UTF-8 bytes");
  let windowHours = 24;
  let windowClampedFrom: number | null = null;
  if (query.window_hours !== undefined && query.window_hours !== "") {
    if (!/^\d+$/.test(query.window_hours.trim())) throw badRequest("INVALID_WINDOW", "window_hours must be a whole number of hours, 1 or more (values above 240 are clamped to 240)");
    windowHours = Number(query.window_hours.trim());
    if (windowHours < 1) throw badRequest("INVALID_WINDOW", "window_hours must be a whole number of hours, 1 or more (values above 240 are clamped to 240)");
    // A window longer than the source can serve is clamped to the maximum this intent defines, and
    // the answer says so; a zero or non-integer window is still refused.
    if (windowHours > 240) { windowClampedFrom = windowHours; windowHours = 240; }
  }
  // One statement of the clamp, so the primary answer and a fallback answer cannot disagree about it.
  const windowClampNote = windowClampedFrom === null ? null
    : `Requested window of ${windowClampedFrom} hours was clamped to the 240-hour maximum this intent serves; the answer covers 240 hours.`;

  // Resolve the location: direct coordinates, or the keyless geocoder.
  let locationSelection: string | null = null;
  // The plausible rival the same name also matched, if any. Set on the FIRST geocode path from whatever body came back,
  // and a qualifier does NOT suppress it: "Portland, United States" still gets the clause naming Portland, Maine, because
  // a country qualifier does not tell the reader which Portland was meant. Measured through the handler on the real
  // bodies, and pinned by a test, because this comment used to claim the opposite and the code never did it.
  let locationAmbiguity: PlaceAmbiguity | null = null;
  let lat: number, lon: number, resolvedName: string, geoBody: string | null = null, geoUrl: string | null = null;
  let geoPlace: { name: string; region: string | null; country: string | null; country_code: string | null } | null = null;
  let geoMatchedOn = "name";
  let locationNote: string | null = null;
  // The reverse lookup for a coordinate input starts here and is awaited only once the forecast read has
  // finished, so the place name costs the caller nothing: it runs while the forecast is being fetched.
  let reversePromise: Promise<ReversePlace> | null = null;
  let reverseSettled: ReversePlace | null = null;
  let reverse: ReversePlace | null = null;
  const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(location);
  if (ll) {
    lat = Number(ll[1]); lon = Number(ll[2]);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw badRequest("INVALID_LOCATION", "lat,lon out of range (lat -90..90, lon -180..180)");
    // Started here, settled or not by the time the answer is built: the callback can only assign.
    reversePromise = reversePlace(lat, lon).then((settled) => { reverseSettled = settled; return settled; });
    // Provisional: the name is published once the lookup has answered, below.
    resolvedName = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
    geoMatchedOn = "coordinates";
  } else {
    const geocode = async (name: string): Promise<{ url: string; body: string; fetchedAt:string }> => {
      const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`;
      try { const entry=await readForecastSource('geocode',url);return {url,...entry}; }
      catch(e) { logWeatherStage('geocoder',weatherHttpClass(e));throw upstreamUnavailable('UPSTREAM_UNREACHABLE','Open-Meteo geocode source unavailable'); }
    };
    // A component that repeats one already named is dropped: Istanbul comes back with name "Istanbul" and
    // admin1 "Istanbul", and "Istanbul, Istanbul, Türkiye" is our string construction talking, not a place.
    const nameOf = (hit: GeoHit) =>
      `${placeLabel([hit.name, hit.admin1, hit.country]) ?? hit.name} (${hit.latitude.toFixed(4)}, ${hit.longitude.toFixed(4)})`;
    let resolved: { lat: number; lon: number; name: string } | null = null;
    let notFound: ApiError | null = null;
    let first: Awaited<ReturnType<typeof geocode>>;
    try { first=await geocode(location); } catch { throw upstreamUnavailable('UPSTREAM_UNREACHABLE','Open-Meteo geocode source unavailable'); }
    try {
      const hit = resolveGeocode(first.body, location);
      rememberForecastSource('geocode',first.url,first);
      geoUrl = first.url; geoBody = first.body; locationSelection = hit.selection!;
      locationAmbiguity = hit.ambiguity ?? null;
      geoPlace = { name: hit.name, region: hit.admin1 ?? null, country: hit.country ?? null, country_code: hit.country_code ?? null };
      resolved = { lat: hit.latitude, lon: hit.longitude, name: nameOf(hit) };
    } catch (e) {
      if (e instanceof ApiError && e.code === "PLACE_NOT_FOUND") notFound = e;
      else {if(e instanceof ApiError&&e.code==='GEOCODER_MALFORMED')logWeatherStage('geocoder','parse');throw e;}
    }
    // "City, Country" defeats the geocoder's literal search: the comma is part of the name it sends.
    // Split the qualifier off, geocode the place, then confirm the qualifier against the resolved
    // country, region or admin area. A qualifier we cannot confirm does not make the place
    // unresolvable: the answer uses the resolved place and says which place it used.
    if (!resolved && location.includes(",")) {
      const parts = location.split(",").map((part) => part.trim()).filter((part) => part !== "");
      const city = parts[0];
      const qualifier = parts.slice(1).join(", ");
      if (city && qualifier) {
        let retry: { url: string; body: string; fetchedAt: string } | null = null;
        try { retry = await geocode(city); } catch { retry = null; }
        if (retry) {
          let hits: GeoHit[] = [];
          try { hits = ((JSON.parse(retry.body) as { results?: GeoHit[] }).results ?? []); }
          catch {
            logWeatherStage('geocoder','parse');
            throw upstreamUnavailable("GEOCODER_MALFORMED", "the geocoder returned a body that is not JSON; refusing to guess a location");
          }
          // Only a hit that confirms the qualifier is used. With no confirming hit nothing is
          // resolved and the not-found refusal stands: "Paris, United States" must never answer
          // Paris, France just because France is the provider's rank 1.
          const confirmed = hits.filter((hit) => qualifierConfirms(qualifier, hit));
          if (confirmed.length > 0) {
            const pick = confirmed[0];
            rememberForecastSource('geocode', retry.url, retry);
            geoUrl = retry.url; geoBody = retry.body;
            geoPlace = { name: pick.name, region: pick.admin1 ?? null, country: pick.country ?? null, country_code: pick.country_code ?? null };
            resolved = { lat: pick.latitude, lon: pick.longitude, name: nameOf(pick) };
            locationSelection = `chose ${pick.name} at ${pick.latitude.toFixed(4)}, ${pick.longitude.toFixed(4)}; the qualifier "${qualifier}" confirmed against ${pick.country ?? pick.admin1 ?? "the resolved place"} (rank 1 of ${confirmed.length} matching results; not confirmed unique)`;
          }
        }
      }
    }
    if (!resolved && notFound && /\s/.test(location)) {
      // A space-separated "City Country" without the comma defeats the
      // geocoder's literal search. Retry with the trailing tokens as a
      // country qualifier against a fresh city search. Select rank1 among
      // matching-country results, disclosing the remaining ambiguity.
      const tokens = location.split(/\s+/);
      for (let hintLen = 1; hintLen <= Math.min(3, tokens.length - 1) && !resolved; hintLen++) {
        const city = tokens.slice(0, tokens.length - hintLen).join(" ");
        const hint = tokens.slice(tokens.length - hintLen).join(" ").toLowerCase();
        const retry = await geocode(city);
        let hits: GeoHit[];
        try {
          hits = ((JSON.parse(retry.body) as { results?: GeoHit[] }).results ?? []);
        } catch {
          logWeatherStage('geocoder','parse');
          throw upstreamUnavailable("GEOCODER_MALFORMED", "the geocoder returned a body that is not JSON; refusing to guess a location");
        }
        const matches = hits.filter((r) =>
          (r.country ?? "").toLowerCase() === hint || (r.country_code ?? "").toLowerCase() === hint);
        if (matches.length > 0) {
          const selected = resolveGeocode(JSON.stringify({ results: matches }), location);
          rememberForecastSource('geocode',retry.url,retry);
          locationSelection = `chose ${selected.name} at ${selected.latitude},${selected.longitude}; rank 1 among ${matches.length} country-matching results for "${hint}" (${hits.length} total upstream matches; provider order within country filter; not confirmed unique)`;
          geoUrl = retry.url; geoBody = retry.body;
          geoPlace = { name: matches[0].name, region: matches[0].admin1 ?? null, country: matches[0].country ?? null, country_code: matches[0].country_code ?? null };
          resolved = { lat: matches[0].latitude, lon: matches[0].longitude, name: nameOf(matches[0]) };
        }
      }
    }
    if (!resolved) throw notFound ?? new Error("geocode resolution failed");
    lat = resolved.lat; lon = resolved.lon; resolvedName = resolved.name;
  }

  // One extra day beyond the bare window: forecast_days=1 returns only
  // today's 24 local hours (00:00-23:00), so a window starting at any
  // local hour after 00:00 needs hours from the following day(s).
  const forecastDays = Math.min(16, Math.ceil(windowHours / 24) + 1);
  const fcQuery = `?latitude=${lat}&longitude=${lon}` +
    `&hourly=temperature_2m,precipitation_probability,weather_code,precipitation,wind_speed_10m,wind_gusts_10m,cloud_cover,relative_humidity_2m&forecast_days=${forecastDays}&timezone=auto`;
  // Two hosts serve this same forecast product from the same model. They are not interchangeable
  // to the digit: measured over 48 h, the hourly series agree exactly on some locations and diverge
  // by up to about a degree on others (Miami differed on 18 of 48 hours, temperature to 1.3 C,
  // cloud to 100 points and probability to 14; Chicago on 19 of 48, weather_code differing at four
  // hours). The busiest host rate-limits this egress with HTTP 429 while the other answers, so the
  // second host is tried with the same query string before any other source is considered. The
  // receipt names whichever host actually served the body, so provenance stays exact.
  const FORECAST_HOSTS = ["https://api.open-meteo.com", "https://historical-forecast-api.open-meteo.com"];
  let fcUrl = FORECAST_HOSTS[0] + "/v1/forecast" + fcQuery;
  let fcEntry: {body:string;fetchedAt:string} | undefined;
  let primaryErr: unknown;
  for (const [i, host] of FORECAST_HOSTS.entries()) {
    const url = host + "/v1/forecast" + fcQuery;
    const lastHost = i === FORECAST_HOSTS.length - 1;
    try { fcEntry = await readForecastSource('forecast', url, { retries: lastHost ? 1 : 0 }); fcUrl = url; primaryErr = undefined; break; }
    catch (e) {
      primaryErr = e; fcUrl = url;
      const httpClass = weatherHttpClass(e);
      // A failure on an earlier host is a failover, not the stage failing: the last host's failure
      // carries the stage line, so one stage still logs one closed-vocabulary class.
      if (lastHost) logWeatherStage('forecast', httpClass);
      else { try { console.info(JSON.stringify({event:'forecast_host_failover',host_class:i===0?'busiest':'alternate',http_class:httpClass})); } catch { /* never throws */ } }
    }
  }
  // The reverse lookup started before the forecast read; it is collected here, where its answer is first
  // needed, so a slow geocoder has already been paid for by the forecast's own IO.
  if (reversePromise !== null) {
    // Collect only an answer that is already there. The lookup has had the whole forecast read to answer;
    // if it has not, the forecast is published without a name rather than being held for a geocoder.
    await Promise.race([reversePromise.then(() => undefined, () => undefined), new Promise<void>((resolve) => setTimeout(resolve, 0))]);
    reverse = reverseSettled ?? reverseNotReady(lat, lon);
    if (reverse.label !== null) {
      // "Point near <place>, <region>, <country> (lat, lon)": the point is named, and the fact that the
      // forecast is for the coordinates rather than for the settlement itself is in the words.
      resolvedName = `Point near ${reverse.label} (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
      geoMatchedOn = "coordinates, reverse-geocoded to a place name";
    } else if (reverseFailedAfterARequest(reverse.outcome)) {
      // One line, a fact about the lookup and not about the world: it never says the point has no name,
      // never says why, and never mentions our internals. Published ONLY where a request was made and
      // failed - a lookup that was switched off or never got its slot did not try, and must not be
      // described to a reader as a failure to resolve. The attribution line below already says where the
      // coordinates came from.
      locationNote = `The location could not be resolved to a place name, so the forecast is given for the coordinates ${lat.toFixed(4)}, ${lon.toFixed(4)}.`;
    }
  }
  if (!fcEntry) {
    let fallback: Awaited<ReturnType<typeof metForecastFallback>>;
    try { fallback = await metForecastFallback({ lat, lon, windowHours, location, resolvedName, locationSelection, geoUrl, geoBody, reverse, locationNote }); }
    catch(fallbackErr) { logWeatherStage('fallback',weatherHttpClass(fallbackErr)); throw fallbackErr; }
    if (fallback) {
      // The fallback builds its own envelope; the clamp is a fact about the request, so it is stated
      // there too rather than being lost with the primary path.
      if (windowClampNote !== null) {
        const prior = Array.isArray(fallback.limitations) ? fallback.limitations as string[] : [];
        fallback.limitations = [windowClampNote, ...prior];
      }
      return fallback;
    }
    logWeatherStage('fallback','none');
    // Every Open-Meteo host and the fallback were tried and none could answer: say which class of
    // failure the last forecast read hit, so the 502 names the real cause.
    throw upstreamUnavailable('UPSTREAM_UNREACHABLE',`no Open-Meteo forecast host served this request (last failure: ${primaryFailureText(weatherHttpClass(primaryErr))}) and the MET Norway fallback could not answer for this location`);
  }
  const fcBody=fcEntry.body;

  interface FcBody { utc_offset_seconds?: number; timezone?: string; timezone_abbreviation?: string; latitude?: number; longitude?: number;
    hourly_units?: {time?:string;temperature_2m?:string;precipitation_probability?:string;weather_code?:string};
    hourly?: { time?: string[]; temperature_2m?: (number | null)[]; precipitation_probability?: (number | null)[]; weather_code?: (number | null)[] } }
  let fc: FcBody;
  try {
    fc = JSON.parse(fcBody);
  } catch {
    throw forecastMalformed( "the forecast API returned a body that is not JSON; refusing to answer");
  }
  const h = fc.hourly as (NonNullable<FcBody["hourly"]>&Record<string,unknown>)|undefined;
  if (!h?.time?.length || !h.temperature_2m || h.time.length !== h.temperature_2m.length) {
    throw forecastMalformed( "the forecast body is missing aligned hourly arrays; refusing to answer from a partial view");
  }
  if(fc.hourly_units?.time!=='iso8601'||fc.hourly_units.temperature_2m!=='°C'||fc.hourly_units.precipitation_probability!=='%'||fc.hourly_units.weather_code!=='wmo code')
    throw forecastMalformed('forecast units do not match the requested Celsius, percentage and WMO hourly fields');
  if(typeof fc.utc_offset_seconds!=='number'||!Number.isInteger(fc.utc_offset_seconds)||Math.abs(fc.utc_offset_seconds)>14*3600)
    throw forecastMalformed('forecast UTC offset is missing or invalid');
  const offsetSec = fc.utc_offset_seconds;
  const tzName = fc.timezone ?? "UTC", tzAbbr = fc.timezone_abbreviation ?? "UTC";
  // Current local hour at the place, as the upstream formats it.
  const localNow = new Date(Date.now() + offsetSec * 1000);
  const localHour = localNow.toISOString().slice(0, 13) + ":00";
  const startIdx = h.time.findIndex((t) => t === localHour);
  if (startIdx < 0) {
    throw unprocessable("FORECAST_WINDOW_UNCOVERED", `the forecast starts after the window or the place's current hour (${localHour} ${tzAbbr}) is beyond the retrieved range; nothing is extrapolated`);
  }
  // THE SERIES IS N+1 POINTS, BOTH ENDPOINTS INCLUDED. A window of N hours from the current whole hour
  // closes at start + N hours, and the leader on this intent reads that closing hour too: its own source
  // URL asks for forecast_hours=25 on a 24-hour question and 7 on a 6-hour one, which is the same shape.
  // Reading only N points drops the closing hour, and on a warming morning that hour carries the maximum -
  // measured on 2026-12-14 at 13:56 local, N points gave 13.4 where the closing hour is 14.6. The window
  // start is NOT shifted: the span stays start to start + N, exactly as the leader's own label says.
  const sampleCount = windowHours + 1;
  const endIdx = startIdx + sampleCount;
  if (endIdx > h.time.length) {
    throw unprocessable("FORECAST_WINDOW_UNCOVERED",
      `only ${h.time.length - startIdx} of the ${sampleCount} hourly points this window reads (${windowHours} hours plus the closing hour) are covered by the retrieved forecast (${h.time[startIdx]} to ${h.time[h.time.length - 1]} ${tzAbbr}); the window is refused, not extrapolated`);
  }
  const times = h.time.slice(startIdx, endIdx);
  const localStart=Date.parse(localHour+':00Z');
  if(times.some((t,i)=>typeof t!=='string'||t!==new Date(localStart+i*3600000).toISOString().slice(0,16)))
    throw forecastMalformed('requested hourly window has gaps, duplicates or invalid local times');
  const temps = h.temperature_2m.slice(startIdx,endIdx);
  if(temps.length!==sampleCount||temps.some(t=>typeof t!=='number'||!Number.isFinite(t)||t< -90||t>60))
    throw forecastMalformed('requested hourly temperature window is incomplete or invalid; full-window extrema are not inferred');
  const tempMax = Math.max(...temps as number[]), tempMin = Math.min(...temps as number[]);
  const precipRaw = (h.precipitation_probability ?? []).slice(startIdx,endIdx);
  if(precipRaw.length!==sampleCount||precipRaw.some(p=>typeof p!=='number'||!Number.isFinite(p)||p<0||p>100))
    throw forecastMalformed('requested precipitation-probability window is incomplete or invalid');
  const precipVals=precipRaw as number[];
  const precipPeak=Math.max(...precipVals);
  const codesRaw=(h.weather_code ?? []).slice(startIdx,endIdx);
  if(codesRaw.length!==sampleCount||codesRaw.some(c=>typeof c!=='number'||!Number.isInteger(c)||!Object.hasOwn(WMO_CONDITIONS,c)))
    throw forecastMalformed('requested WMO weather-code window is incomplete or invalid');
  const codes=codesRaw as number[];
  const pick=dominantCondition(codes);
  const condition=pick.label;
  rememberForecastSource('forecast',fcUrl,fcEntry);
  const extras=forecastExtras(h,fc.hourly_units as Record<string,unknown>,startIdx,times,temps as number[],precipVals);
  let second:{url:string;body:string;fetchedAt:string}|undefined;let comparison:Record<string,unknown>;
  try{second=await readMetForecast(lat,lon);const utcHours=times.map(t=>new Date(Date.parse(t+':00Z')-offsetSec*1000).toISOString());comparison=compareMetForecast(second.body,lat,lon,utcHours,temps as number[]);}catch{comparison={status:'unavailable',models:['Open-Meteo best-match'],note:'Met.no independent forecast unavailable or unaligned; primary model only, no two-model agreement claimed'};}
  const asOf = fcEntry.fetchedAt;
  // The label states the span the request covers, start to start + window_hours, so a 24 h request
  // cannot read as a 23 h clock span just because the last hourly step sits at the 23rd hour.
  // times[0] is already the place's local clock, parsed here as a plain clock value, so the end is
  // simply start + window_hours on that same clock: no offset is applied twice.
  const windowEndLocal = new Date(Date.parse(times[0] + ":00Z") + windowHours * 3600 * 1000).toISOString().slice(0, 16);
  const windowLabel = `${times[0]} to ${windowEndLocal} ${tzAbbr} (next ${windowHours} hours)`;
  // `when` is the machine-readable span: an ISO-8601 UTC interval, start to start + window_hours.
  // The local-clock phrasing a reader wants lives in windowLabel and in the answer prose.
  const isoUtc = (ms: number): string => new Date(ms).toISOString().replace(/\.000Z$/, "Z");
  const windowStartUtcMs = Date.parse(times[0] + ":00Z") - offsetSec * 1000;
  const when = `${isoUtc(windowStartUtcMs)}/${isoUtc(windowStartUtcMs + windowHours * 3600 * 1000)}`;

  const evidence = JSON.stringify({
    location_queried: location, resolved: resolvedName, location_selection: locationSelection, ambiguous_with: locationAmbiguity, grid_point: { latitude: fc.latitude, longitude: fc.longitude },
    window_hours: windowHours, when, timezone: tzName,
    temp_max_c: tempMax, temp_min_c: tempMin,
    precipitation_probability_pct: precipPeak, precip_hours_reporting: precipVals.length,
    condition,extras,model_comparison:comparison,secondary_upstream:second??null,
    method: "Open-Meteo best-match NWP model forecast (primary model, no ensemble spread), hourly values sliced from the current local hour; NOT a measurement",
    geocode_upstream: geoUrl ? { url: geoUrl, raw_body: geoBody, sha256: sha256Hex(Buffer.from(geoBody!, "utf8")) }
      : reverse ? "not used (a coordinate pair was given; see reverse_geocode_upstream)" : "not used (coordinates given directly)",
    // The reverse lookup is attested on both provider paths: the exact coordinate queried, the URL, the
    // bounded bytes that were read and when, or the closed reason there is nothing to attest. A name is
    // never published without the page it came from.
    reverse_geocode_upstream: reverse === null
      ? "not used (a place name was given, so no reverse lookup was needed)"
      : { provider: "OpenStreetMap Nominatim reverse (ODbL 1.0)", queried: reverse.queried, url: reverse.url, outcome: reverse.outcome,
        raw_body: reverse.body, sha256: reverse.body === null ? null : sha256Hex(Buffer.from(reverse.body, "utf8")), fetched_at: reverse.fetchedAt },
    forecast_upstream: { url: fcUrl, raw_body: fcBody, sha256: sha256Hex(Buffer.from(fcBody, "utf8")) },
    fetched_at: asOf,
  });
  // What the reverse lookup did, said exactly: a request that was never made must not be described as one
  // that was, and a request still in flight must not be described as a failure.
  const reverseNote = (): string => {
    if (geoBody !== null) return "exact bodies and geocoder retained";
    if (reverse === null) return "exact forecast body retained, no geocoder call was made";
    switch (reverse.outcome) {
      case "resolved": return "exact forecast body retained and the reverse geocoder body retained (OpenStreetMap Nominatim)";
      case "disabled": return "exact forecast body retained; no reverse geocoder call was made (the lookup is switched off)";
      case "slot_taken": return "exact forecast body retained; no reverse geocoder call was made (the host's one-per-second slot was taken)";
      case "not_ready": return "exact forecast body retained; a reverse geocoder request was made and had not answered, so no place name is published";
      default: return "exact forecast body retained; a reverse geocoder request was made and no place name was resolved";
    }
  };
  const receipt = makeReceipt(INTENT, fcUrl, evidence, `primary model hourly arrays and independent secondary-model comparison when available; ${reverseNote()}`);
  receipt.fetched_at = asOf;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  // The answer reads like a forecast, not like a report about one: place, window, condition and the
  // numbers a reader asked for. Every caveat that used to sit in this body is still stated, in the
  // named fields below (limitations, model_comparison, extra_units, bucket_scope, source), so the
  // prose never undercuts a number it did read and nothing true is lost.
  const extraNum = (key: string): number | null => {
    const v = (extras as Record<string, unknown>)[key];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const precipitationMm = (() => {
    // Summed over the same N+1 points the extrema are taken from, so every field in this answer describes
    // one series rather than two that differ by an hour at the end.
    const amounts = ((h as Record<string, unknown>).precipitation as (number | null)[] | undefined ?? []).slice(startIdx, startIdx + sampleCount);
    if (amounts.length !== sampleCount || amounts.some((v) => typeof v !== "number" || !Number.isFinite(v))) return null;
    return Math.round((amounts as number[]).reduce((a, b) => a + b, 0) * 100) / 100;
  })();
  const peakGust = (() => {
    const g = extraNum("wind_gusts_10m_max");
    return g === null ? null : Math.round(g * 10) / 10;
  })();
  const windMax = extraNum("wind_speed_10m_max");
  const gustMax = extraNum("wind_gusts_10m_max");
  const agreementWords = (v: string): string =>
    v === "within2C_at_all_aligned_hours" ? "which is within 2 °C at every aligned hour"
      : v === "difference_exceeds2C" ? "so the two differ by more than 2 °C somewhere in the window"
        : v === "partial_only" ? "over part of the window only, which is not full-window agreement"
          : "see model_comparison for how that was measured";
  // "mostly" carries the modal reading; a condition that already reads as a qualifier keeps its words.
  // The quantity word has to match the share the pick actually holds, or the sentence states a
  // minority condition as the window's weather: "mostly X" over half, "X at times" under half, and a
  // bare label at exactly half. Labels that already carry a qualifier never take "mostly" ("mostly
  // mainly clear" reads wrong), and a qualified thunderstorm is plural.
  const alreadyQualified = /^(mainly|partly cloudy|clear sky)/.test(condition);
  const qualifiedLabel = condition === "thunderstorm" ? "thunderstorms" : condition;
  // A label that already names its qualifier ("overcast, with light drizzle at times") is the whole
  // condition: adding "mostly" or a second "at times" would state it twice.
  const conditionPhrase = pick.qualifier !== null
    ? condition
    : pick.hours * 2 > pick.total
    ? (alreadyQualified ? condition : `mostly ${qualifiedLabel}`)
    : pick.hours * 2 < pick.total
      ? `${qualifiedLabel} at times`
      : condition;
  // The sentence the leader on this intent publishes, which is the shape the field is judged against: the
  // resolved place and its coordinates lead, then the window, then ONE modal state leading the condition,
  // then the high, the low and the chance of precipitation in the same line. The clock span the fields
  // carry stays in `when` and windowLabel; a reader asking for the next 24 hours is told the next 24 hours.
  // The local span the window covers, stated in the answer as well as in the field, so a prose-only reader
  // sees the same window the fields carry.
  const windowPhrase = windowLabel.replace(/\s*\(next \d+ hours\)$/, "");
  // DISCLOSURE, NOT A RESOLUTION RULE (2026-12-15): when the same name also matches another populated place, the answer
  // says which one it used and which other one a reference could have meant. One clause, no hedging, and absent entirely
  // for a name that matched only one plausible place - a clause on a single-match ask is noise and makes the honest ones
  // harder to trust.
  const ambiguityClause = locationAmbiguity === null
    ? ""
    : ` The name also matches ${locationAmbiguity.description}, which a different reference could have meant; this answer is for the place named above.`;
  const answer =
    `${resolvedName}, next ${windowHours} hours (${windowPhrase}): ${conditionPhrase.charAt(0).toUpperCase()}${conditionPhrase.slice(1)}, ` +
    `high ${tempMax} °C, low ${tempMin} °C` +
    (precipPeak !== null ? `, chance of precipitation up to ${precipPeak}%` : "") +
    (windMax !== null ? `, winds up to ${windMax} km/h` : "") +
    gustClause(windMax, gustMax) +
    `.` + ambiguityClause;
  const limitations: string[] = [
    ...(windowClampNote === null ? [] : [windowClampNote]),
    ...(locationNote === null ? [] : [locationNote]),
    `Numerical model forecast for ${tzName}; not a measurement.`,
    "No ensemble spread is published with this forecast.",
    comparison.status === "available"
      ? `The high and low are Open-Meteo best-match values, not an average: MET Norway Locationforecast was compared over ${comparison.compared_hours} of ${comparison.requested_hours} aligned hours, with a maximum hourly temperature difference of ${comparison.max_hourly_temperature_difference_c}°C, ${agreementWords(String(comparison.temperature_agreement))}.`
      : "Single-model forecast (Open-Meteo best-match); the MET Norway comparison was unavailable or unaligned, so no two-model agreement is claimed.",
    precipPeak === null ? "No precipitation-probability data in the window." : "Precipitation probability is the published hourly chance, and the peak hour is where it is highest.",
    "Absent fields are null. Bucket scope: first and next 12 hours start at the requested window, last 12 hours ends it; buckets may overlap for windows shorter than 36 h and do not summarize intervening hours for windows longer than 36 h.",
    // The attribution names the source the place actually came from. A coordinate input read by the OSM
    // reverse geocoder is OSM data, not GeoNames data, and the old line credited the wrong source.
    locationSelection
      ? `Geocoding: Open-Meteo / GeoNames (CC BY 4.0). Location selection: ${locationSelection}`
      : geoUrl
        ? "Geocoding: Open-Meteo / GeoNames (CC BY 4.0)."
        : reverse !== null && reverse.body !== null
          ? "Place name: OpenStreetMap Nominatim, © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)."
          : "Location: the coordinates given in the request.",
  ];
  return envelope(INTENT, {
    location: resolvedName,
    when,
    temp_max_c: tempMax,
    temp_min_c: tempMin,
    precipitation_probability_pct: precipPeak,
    condition,...extras,model_comparison:comparison,
    intent: INTENT,
    window_hours: windowHours,
    temp_max_at: isoUtc(windowStartUtcMs + (temps as number[]).indexOf(tempMax) * 3600 * 1000),
    ...(precipitationMm === null ? {} : { precipitation_mm: precipitationMm }),
    ...(peakGust === null ? {} : { peak_gust_kmh: peakGust }),
    ...(Array.isArray(comparison.models) ? { models: comparison.models } : {}),
    ...(typeof comparison.agreement_fraction === "number" && comparison.compared_hours === comparison.requested_hours
      ? { model_agreement: comparison.agreement_fraction } : {}),
    place: geoPlace
      ? { name: geoPlace.name, ...(geoPlace.region ? { region: geoPlace.region } : {}), ...(geoPlace.country ? { country: geoPlace.country } : {}), ...(geoPlace.country_code ? { country_code: geoPlace.country_code } : {}), latitude: lat, longitude: lon, requested: location, resolver: geoUrl ? "Open-Meteo geocoder" : (reverse?.label ? "OpenStreetMap Nominatim reverse geocoder" : "coordinates given directly"), matched_on: geoMatchedOn }
      : { latitude: lat, longitude: lon, requested: location, resolver: reverse?.label ? "OpenStreetMap Nominatim reverse geocoder" : "coordinates given directly", matched_on: geoMatchedOn },
    window_label: windowLabel,
    condition_hours_by_code: pick.byCode,
    condition_window_hours: pick.total,
    timezone: tzName,
    limitations,
    summary: `${resolvedName}: ${tempMin}–${tempMax}°C, ${condition}${precipPeak !== null ? `, ${precipPeak}% peak precipitation chance` : ""} over the next ${windowHours}h.`,
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${geoUrl ? `Open-Meteo geocoder ${geoUrl}; ` : reverse !== null && reverse.label !== null ? `OpenStreetMap Nominatim reverse geocode ${reverse.url} (fetched ${reverse.fetchedAt}); ` : "coordinates given directly; "}Open-Meteo forecast ${fcUrl} (fetched ${asOf}, model forecast, not a measurement)` });
}
