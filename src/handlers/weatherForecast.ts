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

interface GeoHit { name: string; latitude: number; longitude: number; country?: string; admin1?: string; country_code?: string; timezone?: string; selection?: string }

export function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLon = (bLon - aLon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Fold a place string to a comparable form: lower case, accents and diacritics stripped, punctuation
 *  to spaces. */
function foldPlace(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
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

/** Resolve provider rank 1 and disclose its limits. Exported for tests. */
export function resolveGeocode(body: string, queried: string): GeoHit {
  let ranked;
  try { ranked = parseRankedLocation(body, "Open-Meteo"); }
  catch { throw upstreamUnavailable("GEOCODER_MALFORMED", "the geocoder returned an invalid top result; refusing to guess a location"); }
  if (!ranked) throw unprocessable("PLACE_NOT_FOUND", `no place matching "${queried}"; qualify the name or pass "lat,lon"`);
  const top = JSON.parse(body).results[0] as GeoHit;
  return { ...top, selection: `chose ${ranked.label} at ${ranked.latitude},${ranked.longitude} of ${ranked.count} matches returned (rank 1, provider order; not confirmed unique)` };
}

/** How significant a WMO weather code is, in the order a person reads a forecast: thunder, freezing,
 *  snow, rain and showers, drizzle, fog, then the sky states. This mirrors how the source summarises a
 *  day in its own daily weather_code, which is the most significant condition of that day. */
function weatherSeverity(code: number): number {
  if (code >= 95) return 6;
  if (code === 56 || code === 57 || code === 66 || code === 67) return 5;
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 4;
  if (code === 61 || code === 63 || code === 65 || code === 80 || code === 81 || code === 82) return 3;
  if (code === 51 || code === 53 || code === 55) return 2;
  if (code === 45 || code === 48) return 1;
  return 0;
}

/** Sky-only codes: what the sky was doing, with no precipitation in it. */
const SKY_CODES = new Set([0, 1, 2, 3, 45, 48]);

/** The window's condition, stated as a sky word and, when it rained or snowed at all, a precipitation
 *  qualifier.
 *
 *  The rule this replaces ranked every code by severity first, so one hour of snow outvoted twenty hours
 *  of overcast and the answer told a reader "slight snow" about a day that was overcast from end to end.
 *  That is false about the day, whatever any reader does with it. The dominant sky code now sets the
 *  condition, because it is the thing that was true for most of the window, and precipitation is stated as
 *  what happened at times inside it: "overcast, with slight snow at times". Hours decide inside each
 *  group; severity only breaks a tie, so the answer never depends on the order the codes arrived in.
 *
 *  A window with no sky code at all (every hour raining) is answered by its precipitation alone, exactly
 *  as before. Returns the counts it decided from so the answer publishes the same hours it used. */
function dominantCondition(codes: number[]): { label: string; code: number; hours: number; total: number; byCode: Record<string, number> } {
  const counts = new Map<number, number>();
  for (const c of codes) counts.set(c, (counts.get(c) ?? 0) + 1);
  const byCode: Record<string, number> = {};
  for (const [code, n] of [...counts.entries()].sort((a, b) => a[0] - b[0])) byCode[String(code)] = n;
  const mostFrequent = (inGroup: (code: number) => boolean): number | null => {
    let best: number | null = null, bestN = -1;
    for (const [code, n] of counts) {
      if (!inGroup(code)) continue;
      const better = n > bestN
        || (n === bestN && best !== null && (weatherSeverity(code) > weatherSeverity(best)
          || (weatherSeverity(code) === weatherSeverity(best) && code > best)));
      if (best === null || better) { best = code; bestN = n; }
    }
    return best;
  };
  const sky = mostFrequent((c) => SKY_CODES.has(c));
  const precip = mostFrequent((c) => !SKY_CODES.has(c));
  const label = (code: number) => WMO_CONDITIONS[code] ?? `WMO weather code ${code}`;
  // A sky word plus the precipitation that happened inside it, or the precipitation alone when the window
  // had no sky code at all.
  const base = sky ?? precip ?? codes[0];
  const text = sky !== null && precip !== null
    ? `${label(sky)}, with ${label(precip)} at times`
    : label(base);
  return { label: text, code: base, hours: counts.get(base) ?? 0, total: codes.length, byCode };
}

function forecastMalformed(message:string):ApiError{logWeatherStage('forecast','parse');return upstreamUnavailable('FORECAST_MALFORMED',message);}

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
  let lat: number, lon: number, resolvedName: string, geoBody: string | null = null, geoUrl: string | null = null;
  let geoPlace: { name: string; region: string | null; country: string | null; country_code: string | null } | null = null;
  let geoMatchedOn = "name";
  const ll = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(location);
  if (ll) {
    lat = Number(ll[1]); lon = Number(ll[2]);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw badRequest("INVALID_LOCATION", "lat,lon out of range (lat -90..90, lon -180..180)");
    resolvedName = `${lat.toFixed(4)}, ${lon.toFixed(4)} (coordinates given directly, not geocoded)`;
    geoMatchedOn = "coordinates";
  } else {
    const geocode = async (name: string): Promise<{ url: string; body: string; fetchedAt:string }> => {
      const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en&format=json`;
      try { const entry=await readForecastSource('geocode',url);return {url,...entry}; }
      catch(e) { logWeatherStage('geocoder',weatherHttpClass(e));throw upstreamUnavailable('UPSTREAM_UNREACHABLE','Open-Meteo geocode source unavailable'); }
    };
    const nameOf = (hit: GeoHit) =>
      `${hit.name}${hit.admin1 ? `, ${hit.admin1}` : ""}${hit.country ? `, ${hit.country}` : ""} (${hit.latitude.toFixed(4)}, ${hit.longitude.toFixed(4)})`;
    let resolved: { lat: number; lon: number; name: string } | null = null;
    let notFound: ApiError | null = null;
    let first: Awaited<ReturnType<typeof geocode>>;
    try { first=await geocode(location); } catch { throw upstreamUnavailable('UPSTREAM_UNREACHABLE','Open-Meteo geocode source unavailable'); }
    try {
      const hit = resolveGeocode(first.body, location);
      rememberForecastSource('geocode',first.url,first);
      geoUrl = first.url; geoBody = first.body; locationSelection = hit.selection!;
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
  if (!fcEntry) {
    let fallback: Awaited<ReturnType<typeof metForecastFallback>>;
    try { fallback = await metForecastFallback({ lat, lon, windowHours, location, resolvedName, locationSelection, geoUrl, geoBody }); }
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
  const endIdx = startIdx + windowHours;
  if (endIdx > h.time.length) {
    throw unprocessable("FORECAST_WINDOW_UNCOVERED",
      `only ${h.time.length - startIdx} of the requested ${windowHours} hours are covered by the retrieved forecast (${h.time[startIdx]} to ${h.time[h.time.length - 1]} ${tzAbbr}); the window is refused, not extrapolated`);
  }
  const times = h.time.slice(startIdx, endIdx);
  const localStart=Date.parse(localHour+':00Z');
  if(times.some((t,i)=>typeof t!=='string'||t!==new Date(localStart+i*3600000).toISOString().slice(0,16)))
    throw forecastMalformed('requested hourly window has gaps, duplicates or invalid local times');
  const temps = h.temperature_2m.slice(startIdx,endIdx);
  if(temps.length!==windowHours||temps.some(t=>typeof t!=='number'||!Number.isFinite(t)||t< -90||t>60))
    throw forecastMalformed('requested hourly temperature window is incomplete or invalid; full-window extrema are not inferred');
  const tempMax = Math.max(...temps as number[]), tempMin = Math.min(...temps as number[]);
  const precipRaw = (h.precipitation_probability ?? []).slice(startIdx,endIdx);
  if(precipRaw.length!==windowHours||precipRaw.some(p=>typeof p!=='number'||!Number.isFinite(p)||p<0||p>100))
    throw forecastMalformed('requested precipitation-probability window is incomplete or invalid');
  const precipVals=precipRaw as number[];
  const precipPeak=Math.max(...precipVals);
  const codesRaw=(h.weather_code ?? []).slice(startIdx,endIdx);
  if(codesRaw.length!==windowHours||codesRaw.some(c=>typeof c!=='number'||!Number.isInteger(c)||!Object.hasOwn(WMO_CONDITIONS,c)))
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
    location_queried: location, resolved: resolvedName, location_selection: locationSelection, grid_point: { latitude: fc.latitude, longitude: fc.longitude },
    window_hours: windowHours, when, timezone: tzName,
    temp_max_c: tempMax, temp_min_c: tempMin,
    precipitation_probability_pct: precipPeak, precip_hours_reporting: precipVals.length,
    condition,extras,model_comparison:comparison,secondary_upstream:second??null,
    method: "Open-Meteo best-match NWP model forecast (primary model, no ensemble spread), hourly values sliced from the current local hour; NOT a measurement",
    geocode_upstream: geoUrl ? { url: geoUrl, raw_body: geoBody, sha256: sha256Hex(Buffer.from(geoBody!, "utf8")) } : "not used (coordinates given directly)",
    forecast_upstream: { url: fcUrl, raw_body: fcBody, sha256: sha256Hex(Buffer.from(fcBody, "utf8")) },
    fetched_at: asOf,
  });
  const receipt = makeReceipt(INTENT, fcUrl, evidence, geoBody !== null
    ? "primary model hourly arrays and independent secondary-model comparison when available; exact bodies and geocoder retained"
    : "primary model hourly arrays and independent secondary-model comparison when available; exact forecast body retained, no geocoder call was made");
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
    const amounts = ((h as Record<string, unknown>).precipitation as (number | null)[] | undefined ?? []).slice(startIdx, startIdx + windowHours);
    if (amounts.length !== windowHours || amounts.some((v) => typeof v !== "number" || !Number.isFinite(v))) return null;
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
  const windowPhrase = windowLabel.replace(/\s*\(next \d+ hours\)$/, "");
  // "mostly" carries the modal reading; a condition that already reads as a qualifier keeps its words.
  // The quantity word has to match the share the pick actually holds, or the sentence states a
  // minority condition as the window's weather: "mostly X" over half, "X at times" under half, and a
  // bare label at exactly half. Labels that already carry a qualifier never take "mostly" ("mostly
  // mainly clear" reads wrong), and a qualified thunderstorm is plural.
  const alreadyQualified = /^(mainly|partly cloudy|clear sky)/.test(condition);
  const qualifiedLabel = condition === "thunderstorm" ? "thunderstorms" : condition;
  const conditionPhrase = pick.hours * 2 > pick.total
    ? (alreadyQualified ? condition : `mostly ${qualifiedLabel}`)
    : pick.hours * 2 < pick.total
      ? `${qualifiedLabel} at times`
      : condition;
  const answer =
    `Forecast for ${resolvedName} from ${windowPhrase} (next ${windowHours} hours): ${conditionPhrase}, ` +
    `high ${tempMax}°C, low ${tempMin}°C` +
    (precipPeak !== null ? `, a peak ${precipPeak}% chance of precipitation` : "") +
    (windMax !== null ? `, winds up to ${windMax} km/h` : "") +
    (gustMax !== null ? ` gusting to ${gustMax} km/h` : "") +
    `.` +
    "";
  const limitations: string[] = [
    ...(windowClampNote === null ? [] : [windowClampNote]),
    `Numerical model forecast for ${tzName}; not a measurement.`,
    "No ensemble spread is published with this forecast.",
    comparison.status === "available"
      ? `The high and low are Open-Meteo best-match values, not an average: MET Norway Locationforecast was compared over ${comparison.compared_hours} of ${comparison.requested_hours} aligned hours, with a maximum hourly temperature difference of ${comparison.max_hourly_temperature_difference_c}°C, ${agreementWords(String(comparison.temperature_agreement))}.`
      : "Single-model forecast (Open-Meteo best-match); the MET Norway comparison was unavailable or unaligned, so no two-model agreement is claimed.",
    precipPeak === null ? "No precipitation-probability data in the window." : "Precipitation probability is the published hourly chance, and the peak hour is where it is highest.",
    "Absent fields are null. Bucket scope: first and next 12 hours start at the requested window, last 12 hours ends it; buckets may overlap for windows shorter than 36 h and do not summarize intervening hours for windows longer than 36 h.",
    locationSelection
      ? `Geocoding: Open-Meteo / GeoNames (CC BY 4.0). Location selection: ${locationSelection}`
      : "Geocoding: Open-Meteo / GeoNames (CC BY 4.0).",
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
      ? { name: geoPlace.name, ...(geoPlace.region ? { region: geoPlace.region } : {}), ...(geoPlace.country ? { country: geoPlace.country } : {}), ...(geoPlace.country_code ? { country_code: geoPlace.country_code } : {}), latitude: lat, longitude: lon, requested: location, resolver: geoUrl ? "Open-Meteo geocoder" : "coordinates given directly", matched_on: geoMatchedOn }
      : { latitude: lat, longitude: lon, requested: location, resolver: "coordinates given directly", matched_on: geoMatchedOn },
    condition_hours_by_code: pick.byCode,
    condition_window_hours: pick.total,
    timezone: tzName,
    limitations,
    summary: `${resolvedName}: ${tempMin}–${tempMax}°C, ${condition}${precipPeak !== null ? `, ${precipPeak}% peak precipitation chance` : ""} over the next ${windowHours}h.`,
  }, receipt, { answer, verdict: "verified", confidence: 0.85,
    source: `${geoUrl ? `Open-Meteo geocoder ${geoUrl}; ` : "coordinates given directly; "}Open-Meteo forecast ${fcUrl} (fetched ${asOf}, model forecast, not a measurement)` });
}
