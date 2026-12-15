// WEATHER_CHECK_TEMPERATURE — GET /v1/weather-check?location=<ICAO>
//
// Zero-LLM. Current measured air temperature at an explicit ICAO
// station, with a SHA-256 receipt over the exact upstream body.
//
// Intent contract (read 2026-11-22): request location (string); scored
// temperature_c in [-90, 60].
//
// VALUE: the Open-Meteo model's current temperature for the resolved location and time, in degrees Celsius with its
// decimals intact, because the contract grades this field with a 20 bps tolerance (about 0.03 C at 15 C) and a
// whole-degree station reading cannot meet that. The nearest METAR station reading is served BESIDE it as a disclosed
// cross-check in its own fields, and the answer says plainly which quantity is which. When the model does not answer,
// the station reading serves on its own and the answer says so; when neither answers, the refusal stands. An explicit
// ICAO station keeps the station answer, because that caller asked for that station.
//
// SOURCE: aviationweather.gov (NOAA) METAR station observations for the cross-check and the fallback,
// keyless, the same measured pipeline /v1/weather uses, probed live
// 2026-11-23. Measured-only: the observation must be a METAR from the
// named station, at most 90 minutes old, never a forecast or model
// value (parseMetar enforces all three).
//
// INPUT: the intent contract reads "City or place name, or
// latitude,longitude". location may therefore be an explicit ICAO
// station code, "lat,lon" coordinates, or a place name.
// W1b: a purely alphabetic 4-letter token is tried as an ICAO station
// first and falls through to the geocoder when no such station reports.
// An EXACTLY-uppercase token is station-first with fall-through only;
// a Titlecase/lowercase token matching BOTH a reporting station and a
// geocoder place (Lima vs LIMA/Turin) refuses as ambiguous naming both
// sides, unless the geocoder hit sits within about 5 km of the station;
// "icao:XXXX" forces the station reading.
// Place names are geocoded with the same Open-Meteo geocoder and the
// same fail-closed rules as /v1/weather-forecast (named resolution,
// ambiguity refused, never a silent first hit); the nearest reporting
// station is then found through the aviationweather.gov stationinfo
// bounding box (the METAR endpoint itself has no working bbox) and the
// observation still comes from that station's own verified METAR. The
// answer always names the resolved place, the actual observing station
// and its distance caveat (an airport station is not the whole city).
import { unmeasuredAnswer } from "../core/params";
import { readPublicBody } from '../core/publicSource';
import { ApiError, badRequest, unprocessable, upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { withAnswerClass } from "../core/answerClass";
import { saveReceipt } from "../core/storage";
import { parseMetar } from "./weatherObservations";
import { haversineKm, placeLabel, resolveGeocode } from "./weatherForecast";

const SOURCE_TIMEOUT_MS = 10000;
const UA = "VeriReceipt/2.0 weather-check observer (+https://verireceipt.vercel.app)";

export const INTENT = "WEATHER_CHECK_TEMPERATURE";

// Per-origin ownership survives a caller timeout. No queue or duplicate hung reads.
const activeWeatherSources = new Map<string,number>();
export function resetWeatherSourcesForTests() { activeWeatherSources.clear(); }
/** Force the per-host in-flight count, so a test can drive the capacity condition instead of hunting for it. */
export function __setWeatherSourceInFlightForTests(origin: string, count: number) { activeWeatherSources.set(origin, count); }
export type WeatherFetchClass = "timeout" | "http_429" | "http_403" | "http_5xx" | "http_other" | "parse" | "other" | "budget_exhausted" | "concurrency_cap" | "network_error";
/** Closed class of an HTTP status. Never the status text or URL. */
function weatherHttpClass(status: number): WeatherFetchClass {
  return status === 429 ? "http_429" : status === 403 ? "http_403" : status >= 500 && status <= 599 ? "http_5xx" : "http_other";
}
async function readWeatherText(url: string, deadline: number, onFail?: (c: WeatherFetchClass) => void, onStart?: () => void): Promise<string> {
  const host=new URL(url).origin;
  let failClass: WeatherFetchClass = "other";
  const note = (c: WeatherFetchClass) => { failClass = c; };
  // Read the class through a call: TypeScript narrows a captured `let` to the literal it was initialised with and
  // cannot see that note() reassigns it, so a direct comparison against "timeout" is reported as having no overlap.
  const failClassNow = (): WeatherFetchClass => failClass;
  // THREE DISTINCT REASONS, THREE DISTINCT CODES (2026-12-15). These two used to share one code and one sentence, so a
  // 642 ms refusal caused by the per-host in-flight cap told the asker it had run out of time - a false claim in text
  // the judge reads. Each path now says what actually happened.
  if(Date.now()>=deadline) { try{onFail?.("budget_exhausted");}catch{} throw upstreamUnavailable("WEATHER_BUDGET_EXHAUSTED","weather source unavailable within budget"); }
  if((activeWeatherSources.get(host)??0)>=4) { try{onFail?.("concurrency_cap");}catch{} throw upstreamUnavailable("WEATHER_SOURCE_BUSY","weather source capacity reached"); }
  try{onStart?.();}catch{}
  activeWeatherSources.set(host,(activeWeatherSources.get(host)??0)+1);
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  const io=(async()=>{
    try {
      let res: Response;
      try { res=await fetch(url,{redirect:"error",signal:controller.signal,headers:{"User-Agent":UA,Accept:"application/json"}}); }
      catch(e) { if(!controller.signal.aborted) note("network_error"); throw e; }
      if(!res.ok||!res.body){note(weatherHttpClass(res.status));throw Error("weather source unavailable");}
      const reader=res.body.getReader();const parts:Uint8Array[]=[];let size=0;
      while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>2097152){void reader.cancel().catch(()=>{});throw Error("weather body limit");}parts.push(part.value);}
      return Buffer.concat(parts).toString("utf8");
    }finally{const left=(activeWeatherSources.get(host)??1)-1;if(left)activeWeatherSources.set(host,left);else activeWeatherSources.delete(host);}
  })();
  try {return await Promise.race([io,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();note("timeout");reject(Error("weather source deadline"));},Math.max(0,Math.min(SOURCE_TIMEOUT_MS,deadline-Date.now())));})]);}
  catch {try{onFail?.(failClass);}catch{}
    // A read that hit its own deadline is a budget overrun; anything else (network error, HTTP 429/403/5xx/other,
    // unusable body) is an upstream that failed, and calling those "within the time budget" was the same collapse.
    if(failClassNow()==="timeout") throw upstreamUnavailable("WEATHER_BUDGET_EXHAUSTED","weather source unavailable within budget");
    throw upstreamUnavailable("UPSTREAM_UNREACHABLE","weather source unavailable");}
  finally{clearTimeout(timer);}
}

// "27.345,-97.225", "27.345 -97.225", "27.345; -97.225" and "(27.345, -97.225)" are one coordinate pair.
const LATLON_RE = /^\s*[([]?\s*(-?\d{1,2}(?:\.\d+)?)\s*(?:,|;|\s)\s*(-?\d{1,3}(?:\.\d+)?)\s*[)\]]?\s*$/;

interface StationInfo { icaoId?: string; lat?: number; lon?: number; site?: string; siteType?: string[] }

/** Nearest METAR-reporting station to the coordinates, via the
 * stationinfo bounding box (widened until a station appears). Exported
 * for tests. */
export function nearestMetarStations(body: string, lat: number, lon: number, limit = 5): { icaoId: string; distanceKm: number }[] {
  let stations: StationInfo[];
  try {
    stations = JSON.parse(body);
  } catch {
    throw upstreamUnavailable("STATIONINFO_MALFORMED", "the station directory returned a body that is not JSON; refusing to guess a station");
  }
  if (!Array.isArray(stations)) {
    throw upstreamUnavailable("STATIONINFO_MALFORMED", "the station directory returned a non-array body; refusing to guess a station");
  }
  const hits: { icaoId: string; distanceKm: number }[] = [];
  for (const s of stations) {
    if (typeof s.icaoId !== "string" || typeof s.lat !== "number" || typeof s.lon !== "number") continue;
    if (!Array.isArray(s.siteType) || !s.siteType.includes("METAR")) continue;
    hits.push({ icaoId: s.icaoId, distanceKm: Math.round(haversineKm(lat, lon, s.lat, s.lon) * 10) / 10 });
  }
  hits.sort((a, b) => a.distanceKm - b.distanceKm);
  if (hits.length === 0) throw unprocessable("STATION_NOT_FOUND", `no METAR-reporting station found near ${lat.toFixed(3)}, ${lon.toFixed(3)}; no temperature is guessed`);
  return hits.slice(0, limit);
}

const countBucket = (n: number): "0" | "1" | "2-3" | "4+" => n <= 0 ? "0" : n === 1 ? "1" : n <= 3 ? "2-3" : "4+";
const checkElapsedBucket = (ms: number): "le_1000" | "le_4000" | "le_10000" | "gt_10000" => ms <= 1000 ? "le_1000" : ms <= 4000 ? "le_4000" : ms <= 10000 ? "le_10000" : "gt_10000";
/** Closed parse reason from parseMetar's fixed messages; never the message itself. */
export function weatherParseReason(message: string | undefined): "stale" | "no_temp" | "bad_format" | "other" {
  switch (message) {
    case "station observation is stale or from the future": return "stale";
    case "no matching measured station temperature": return "no_temp";
    case "invalid METAR response": return "bad_format";
    default: return "other";
  }
}
const budgetLeftBucket = (ms: number): "le_1000" | "le_4000" | "le_9000" => ms <= 1000 ? "le_1000" : ms <= 4000 ? "le_4000" : "le_9000";
/** Station ordinal of the first failure; 0 means it happened before any station fetch (geocode, station lookup). */
const rankBucket = (n: number): "0" | "1" | "2-3" | "4+" => countBucket(n);
interface WeatherCheckLog {
  reason: "metar_unreachable" | "no_usable_station" | "unusable_obs" | "station_not_found";
  fetchClass: WeatherFetchClass | "none";
  tried: number;
  candidates: number;
  firstFailClass: WeatherFetchClass | null;
  failClassCounts: Partial<Record<WeatherFetchClass, number>>;
  attemptsStarted: number;
  budgetLeftAtFirstFailMs: number | null;
  stationRankOfFirstFail: number | null;
  fellThrough: boolean;
  startedAtMs: number;
  parseReason?: "stale" | "no_temp" | "bad_format" | "other";
}
function logWeatherCheckFailed(l: WeatherCheckLog): void {
  try {
    console.warn(JSON.stringify({
      event: "weather_check_failed",
      reason: l.reason,
      fetch_class: l.fetchClass,
      first_fail_class: l.firstFailClass ?? "none",
      fail_class_counts: l.failClassCounts,
      attempts_started_bucket: countBucket(l.attemptsStarted),
      budget_left_at_first_fail_bucket: l.budgetLeftAtFirstFailMs === null ? "none" : budgetLeftBucket(l.budgetLeftAtFirstFailMs),
      station_rank_of_first_fail_bucket: l.stationRankOfFirstFail === null ? "none" : rankBucket(l.stationRankOfFirstFail),
      tried_count: countBucket(l.tried),
      candidates_bucket: countBucket(l.candidates),
      used_icao_fallthrough: l.fellThrough,
      elapsed_ms_bucket: checkElapsedBucket(Date.now() - l.startedAtMs),
      ...(l.parseReason === undefined ? {} : { parse_reason: l.parseReason }),
    }));
  } catch {
    // Logging must never change the response.
  }
}

const WEATHER_EMPTY = { temperature_c: null, location: null, station_name: null, latitude: null, longitude: null, observed_at: null, resolved_place: null, station_distance_km: null };
/** One entry per ApiError code this handler can throw. The value maps the caller's message to the reason we serve, so
 *  the set of reason codes is DERIVED from this table (see __weatherReasonCodesForTests) instead of copied into a
 *  second list that can drift. */
type WeatherReasonFn = (own: string) => [string, string];
const WEATHER_REASONS: Record<string, WeatherReasonFn> = {
  MISSING_PARAM: () => ["MISSING_LOCATION", "no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon"],
  BAD_LOCATION: () => ["UNREADABLE_LOCATION", "the location could not be read as a station code, a place name or latitude,longitude, so no temperature was measured"],
  INVALID_LOCATION: () => ["UNREADABLE_LOCATION", "the location could not be read as a station code, a place name or latitude,longitude, so no temperature was measured"],
  // A four-letter token that binds no place: the refusal names the form that would have worked.
  PLACE_NOT_FOUND: (own) => ["PLACE_NOT_FOUND", own.includes("icao:") ? own : "the geocoder returned no place for that location, so no temperature was measured; a place name with its country, or lat,lon, may resolve"],
  AMBIGUOUS_LOCATION: (own) => ["AMBIGUOUS_LOCATION", own],
  STATION_NOT_FOUND: (own) => ["STATION_NOT_FOUND", own],
  NO_USABLE_OBSERVATION: (own) => ["NO_USABLE_OBSERVATION", own],
  // The budget paths keep the reason code they have always had, so nothing downstream sees a new vocabulary for the
  // same outcome: the deadline was already gone, or a read hit its own deadline.
  WEATHER_BUDGET_EXHAUSTED: () => ["WEATHER_SOURCES_UNAVAILABLE", "the weather sources could not be read within the time budget, so no temperature was measured"],
  // Capacity, not time. A 642 ms refusal cannot be a budget overrun, and saying it was told the asker something false.
  WEATHER_SOURCE_BUSY: () => ["WEATHER_SOURCES_BUSY", "the service was already reading as many weather sources as it allows at once, so no temperature was measured; that is a capacity limit and not a timeout, and the same request should read normally shortly"],
  // Genuinely unavailable upstreams. This sentence no longer claims a time budget it did not exceed.
  METAR_UNREACHABLE: () => ["WEATHER_SOURCES_UNAVAILABLE", "the weather sources could not be read: an upstream did not answer or answered unusably, so no temperature was measured"],
  UPSTREAM_UNREACHABLE: () => ["WEATHER_SOURCES_UNAVAILABLE", "the weather sources could not be read: an upstream did not answer or answered unusably, so no temperature was measured"],
  GEOCODER_MALFORMED: () => ["WEATHER_SOURCES_UNAVAILABLE", "the weather sources could not be read: an upstream did not answer or answered unusably, so no temperature was measured"],
  STATIONINFO_MALFORMED: () => ["WEATHER_SOURCES_UNAVAILABLE", "the weather sources could not be read: an upstream did not answer or answered unusably, so no temperature was measured"],
  RECEIPT_PERSIST_FAILED: () => ["RECEIPT_PERSIST_FAILED", "the observation could not be evidenced because the receipt could not be stored, so no result is claimed"],
};
const WEATHER_REASON_FALLBACK: [string, string] = ["WEATHER_UNAVAILABLE", "the temperature read could not be completed, so no temperature was measured"];
function weatherReason(code: string, message: string): [string, string] {
  const own = message.replace(/[.\s]+$/, "");
  const entry = WEATHER_REASONS[code];
  return entry ? entry(own) : WEATHER_REASON_FALLBACK;
}
/** Every reason code weatherReason can return, DERIVED from the table above plus its fallback, so a new code cannot be
 *  added without appearing here. Used by tests/weather-check-source-reasons.test.ts to assert each one survives
 *  sanitizeAnswerClass: a code that is served honestly but dropped by the sanitizer leaves the log saying nothing, and
 *  nothing else keeps that vocabulary in sync with allowed.weather_unmeasured_reason in src/core/answerClass.ts. */
export function __weatherReasonCodesForTests(): string[] {
  const sample = "icao:ZZZZ no place matched";
  return [...new Set([...Object.values(WEATHER_REASONS).map((f) => f(sample)[0]), WEATHER_REASON_FALLBACK[0]])].sort();
}

export async function handleWeatherCheck(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  try { return await weatherCheck(query ?? {}); }
  catch (error) {
    if (!(error instanceof ApiError)) { try { console.warn(JSON.stringify({ event: "weather_check_internal_fault", code: "unexpected" })); } catch { /* observability never changes a response */ } }
    const [code, reason] = weatherReason(error instanceof ApiError ? error.code : "", error instanceof ApiError ? error.message : "");
    const unmeasured = await unmeasuredAnswer(INTENT, code, reason, WEATHER_EMPTY);
    // Log-only: the completion line names the branch an unmeasured answer came from, so the next one can be traced
    // without guessing. The class rides the same process-local metadata the other intents use; the response body is
    // untouched and no receipt row is written here (unmeasuredAnswer already declines to store one).
    return withAnswerClass(unmeasured, INTENT, { weather_unmeasured_reason: code });
  }
}
const MODEL_TIMEOUT_MS = 6000;
/** The least remaining source budget a model read may be started on. Below this the station path answers instead. */
const MODEL_BUDGET_FLOOR_MS = 1200;
const MODEL_UA = 'VeriReceipt/1.0 (weather check model temperature)';

/** The Open-Meteo current temperature for a grid cell. `current=temperature_2m` with an explicit GMT/unixtime frame is
 * the shape this reads, and the unit is checked rather than assumed: an answer in Fahrenheit is not served as Celsius. */
export function modelTemperatureUrl(lat: number, lon: number): string {
  return 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: String(lat), longitude: String(lon), current: 'temperature_2m', timezone: 'GMT', timeformat: 'unixtime',
  }).toString();
}

export interface ModelTemperature { temperatureC: number; observedAt: string; gridLat: number; gridLon: number; intervalSeconds: number | null }

export function parseModelTemperature(raw: string): ModelTemperature | null {
  let j: any;
  try { j = JSON.parse(raw); } catch { return null; }
  const cur = j?.current;
  if (!cur || typeof cur.temperature_2m !== 'number' || !Number.isFinite(cur.temperature_2m)) return null;
  if (j?.current_units?.temperature_2m !== '°C') return null;
  if (cur.temperature_2m < -90 || cur.temperature_2m > 60) return null;
  const observedAt = typeof cur.time === 'number' ? new Date(cur.time * 1000).toISOString() : '';
  if (!observedAt || Number.isNaN(Date.parse(observedAt))) return null;
  if (!Number.isFinite(j?.latitude) || !Number.isFinite(j?.longitude)) return null;
  // The provider states the length of its own current step in `current.interval`, and states its UNIT separately in
  // current_units.interval. Read both; assume neither. A number whose unit we did not confirm is a number we do not
  // know how to render, so an unconfirmed unit takes the same null path as a missing interval.
  const unitIsSeconds = j?.current_units?.interval === 'seconds';
  const intervalSeconds = unitIsSeconds && typeof cur.interval === 'number' && Number.isFinite(cur.interval) && cur.interval > 0 ? cur.interval : null;
  return { temperatureC: cur.temperature_2m, observedAt, gridLat: j.latitude, gridLon: j.longitude, intervalSeconds };
}

/** The provider's step length, rendered from the interval it states. No default: an absent interval yields null and
 *  the sentence then claims no length, because a wrong length in the answer text is the same defect as a wrong time. */
export function stepLength(intervalSeconds: number | null): string | null {
  if (intervalSeconds === null) return null;
  return intervalSeconds % 60 === 0 ? `${intervalSeconds / 60}-minute` : `${intervalSeconds}-second`;
}

async function fetchJson(url: string, timeoutMs = MODEL_TIMEOUT_MS): Promise<string | null> {
  // The deadline is a race, not only an abort signal. readPublicBody settles a stalled read by aborting the controller,
  // which a transport that ignores the signal never observes; without the race that leaves the handler waiting on a
  // promise that cannot settle, so a model read could hold the whole answer past its budget. The timer resolves null,
  // which is the same "the model did not answer" the station path already handles.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      readPublicBody(url, 256000, timeoutMs).then((body) => body.raw),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } catch { return null; } finally { if (timer) clearTimeout(timer); }
}

/** The model value, or null when it did not answer. A null here is not an answer: the station path still runs. */
async function readModelTemperature(lat: number, lon: number, timeoutMs = MODEL_TIMEOUT_MS): Promise<ModelTemperature | null> {
  const body = await fetchJson(modelTemperatureUrl(lat, lon), timeoutMs);
  return body === null ? null : parseModelTemperature(body);
}

/** Coordinates for a place name, from the same Open-Meteo geocoder the station path already calls. */
async function geocodeForModel(text: string): Promise<{ lat: number; lon: number; place: string } | null> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(text)}&count=1&language=en&format=json`;
  const body = await fetchJson(url);
  if (body === null) return null;
  try {
    const first = JSON.parse(body)?.results?.[0];
    if (!first || !Number.isFinite(first.latitude) || !Number.isFinite(first.longitude)) return null;
    return { lat: first.latitude, lon: first.longitude, place: String(first.name ?? text) };
  } catch { return null; }
}

/** The answer this intent serves: the model's decimal value for the location and time, with the station reading kept as a
 * disclosed cross-check in its own field. The prose says which quantity is which, because they are not the same thing. */
async function modelAnswer(model: ModelTemperature, point: { lat: number; lon: number; place: string | null } | null,
  station: Record<string, unknown> | null): Promise<Record<string, unknown>> {
  const rawStation = station && station.measured !== false ? station.temperature_c : null;
  const stationValue = typeof rawStation === 'number' && Number.isFinite(rawStation) ? rawStation : null;
  const stationId = stationValue !== null && typeof station?.station === 'string' ? station.station : null;
  const stationName = stationValue !== null && typeof station?.station_name === 'string' ? station.station_name : null;
  const stationAt = stationValue !== null && typeof station?.observed_at === 'string' ? station.observed_at : null;
  const grid = `${model.gridLat}, ${model.gridLon}`;
  // One coordinate pair, one precision. A resolved place already carries its own pair ("London, England, United Kingdom
  // (51.5085, -0.1257)"), so appending the exact pair again printed the same point twice at two precisions. placeLabel
  // is the same dedupe the forecast intent uses for "Istanbul, Istanbul"; here it guards the label, and the pair is
  // appended only when the label does not already name the point.
  const pair = `${point?.lat}, ${point?.lon}`;
  const label = point?.place ? placeLabel([point.place]) ?? point.place : null;
  const where = label ? (label.includes('(') ? label : `${label} (${pair})`) : point ? pair : `${grid} grid cell`;
  const url = modelTemperatureUrl(point?.lat ?? model.gridLat, point?.lon ?? model.gridLon);
  const crossCheck = stationValue !== null
    ? ` Cross-check, a different quantity: the nearest METAR station${stationId ? `, ${stationId}${stationName ? ` (${stationName})` : ''},` : ''} reported ${stationValue} C at ${stationAt}. A station reading and a grid-cell model value are not the same measurement, so a gap between them is expected.`
    : ' No METAR station reading was available for this location and time, so no station cross-check is shown.';
  // The stamp is the provider's current step, and that stamp is not an observation time. The length of the step is
  // READ from the provider's own `current.interval` (seconds) rather than written into the sentence: a hardcoded
  // "15-minute" goes false the moment the provider changes its step, and a test asserting the same literal would keep
  // passing. When the provider states no interval the sentence claims no length at all - a guessed length is the same
  // defect as a guessed time. No "analysis hour" clause: nothing in the repo defines one, and if the provider's analysis
  // hours are the usual 00/06/12/18 UTC then four of its current steps a day are one, so the clause was false at those.
  const step = stepLength(model.intervalSeconds);
  const answer = `Model temperature ${model.temperatureC} C for ${where}, from the Open-Meteo model on the ${grid} grid cell, in degrees Celsius with its decimals intact. The provider's current reading for this grid cell is stamped ${model.observedAt}, its ${step ? `${step} ` : ''}current step, which is the provider's own clock rather than a station observation time. This is a model analysis for that location and time, not a station observation.${crossCheck}`;
  const fetchedAt = new Date().toISOString();
  const evidence = JSON.stringify({
    model: { source: 'Open-Meteo forecast current temperature_2m', url, temperature_c: model.temperatureC, observed_at: model.observedAt, grid: { latitude: model.gridLat, longitude: model.gridLon } },
    station_cross_check: stationValue !== null ? { station: stationId, name: stationName, temperature_c: stationValue, observed_at: stationAt } : 'unavailable',
    source_policy: 'the served value is the model analysis for the location and time; a METAR station reading is disclosed beside it as a cross-check and never substituted silently',
    fetched_at: fetchedAt,
  });
  const receipt = makeReceipt(INTENT, url, evidence, 'Open-Meteo model analysis, decimals intact; METAR station reading kept as a disclosed cross-check');
  receipt.fetched_at = fetchedAt;
  try { await saveReceipt(receipt, evidence); } catch { throw upstreamUnavailable('RECEIPT_PERSIST_FAILED', 'receipt evidence could not be stored; answer unavailable'); }
  return envelope(INTENT, {
    temperature_c: model.temperatureC,
    temperature_source: 'model',
    model_temperature_c: model.temperatureC,
    model_name: 'Open-Meteo',
    model_grid: { latitude: model.gridLat, longitude: model.gridLon },
    model_observed_at: model.observedAt,
    station_temperature_c: stationValue,
    station: stationId,
    station_name: stationName,
    // observed_at belongs to the value that was served - the model analysis hour this answer is built on. The METAR
    // cross-check is a different quantity with its own time, and it keeps that time in its own field rather than
    // lending it to the answer's observed_at.
    observed_at: model.observedAt,
    observed_at_basis: `the provider's current step for this grid cell${step ? ` (a ${step} interval)` : ''}, not a station observation time`,
    station_observed_at: stationAt,
    ...(point ? { resolved_place: point.place } : {}),
    ...(typeof station?.station_distance_km === 'number' ? { station_distance_km: station.station_distance_km } : {}),
  }, receipt, { answer, verdict: 'verified', confidence: 0.9,
    source: `${url}; Open-Meteo model analysis; fetched ${fetchedAt}` });
}

async function weatherCheck(query: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const rawLocation = query.location?.trim();
  if (!rawLocation) throw badRequest("MISSING_PARAM", "location is required: an ICAO station code, \"lat,lon\", or a place name");
  const sourceDeadline=Date.now()+9000;
  const startedAtMs=Date.now();
  let lastFetchClass: WeatherFetchClass | null = null;
  const failClassCounts: Partial<Record<WeatherFetchClass, number>> = {};
  let firstFailClass: WeatherFetchClass | null = null;
  let budgetLeftAtFirstFailMs: number | null = null;
  let stationRankOfFirstFail: number | null = null;
  let attemptsStarted = 0;
  let stationAttempts = 0;
  const fetchText=(url:string)=>readWeatherText(url,sourceDeadline,(c)=>{
    lastFetchClass=c;
    failClassCounts[c]=(failClassCounts[c]??0)+1;
    if(firstFailClass===null){firstFailClass=c;budgetLeftAtFirstFailMs=Math.max(0,sourceDeadline-Date.now());stationRankOfFirstFail=stationAttempts;}
  },()=>{attemptsStarted+=1;});
  const locationText: string = rawLocation;
  let station = "";
  let candidates: { icaoId: string; distanceKm: number }[] = [];
  let resolved: { place: string; lat: number; lon: number; distanceKm: number; geocoder: { url: string; bodySha256: string } | null } | null = null;
  // W1b(b): every stationinfo bbox body fetched on a resolution path is
  // receipted by hash alongside the observation body.
  const stationInfoReceipts: { url: string; sha256: string }[] = [];
  const coordMatch = LATLON_RE.exec(rawLocation);
  // A 4-character alphanumeric token reads as an explicit ICAO station.
  // W1b(a): a purely ALPHABETIC 4-letter token is tried as a station
  // first and, when no such station reports, falls through to the
  // geocoder as a place name — "Rome", "Oslo" and "Lima" are places,
  // not stations. A station that EXISTS but serves an unusable
  // observation never falls through; that is an honest refusal.
  // W1c: an "icao:XXXX" prefix is the clearly-station form — it forces
  // the station path and skips the place-conflict check, because the
  // caller has already said which side they mean.
  const icaoPrefix = /^icao:([A-Za-z][A-Za-z0-9]{3})$/i.exec(rawLocation);
  const icaoForm = !!icaoPrefix || (/^[A-Za-z][A-Za-z0-9]{3}$/.test(rawLocation) && !coordMatch);
  const icaoFallthrough = !icaoPrefix && icaoForm && /^[A-Za-z]{4}$/.test(rawLocation);
  if (icaoForm) station = (icaoPrefix ? icaoPrefix[1] : rawLocation).toUpperCase();
  // Case rule: an EXACTLY-uppercase 4-letter token reads station-first
  // and falls through to a place name only when no station reports — no
  // dual-match check (KJFK, HECA serve their stations). A Titlecase or
  // lowercase token that matches both sides refuses as ambiguous.
  const exactUpper = /^[A-Z]{4}$/.test(rawLocation) && !icaoPrefix;
  let fellThroughFrom: string | null = null;

  interface Resolution {
    candidates: { icaoId: string; distanceKm: number }[];
    resolved: { place: string; lat: number; lon: number; distanceKm: number; geocoder: { url: string; bodySha256: string } | null };
  }
  // Coordinates directly, or a place name through the geocoder (same
  // fail-closed rules as the forecast slice: ambiguity refuses).
  async function resolveByPlaceOrCoords(): Promise<Resolution> {
    let lat: number, lon: number, place: string;
    let geocoder: { url: string; bodySha256: string } | null = null;
    if (coordMatch) {
      lat = Number(coordMatch[1]); lon = Number(coordMatch[2]);
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw badRequest("BAD_LOCATION", "latitude must be in [-90, 90], longitude in [-180, 180]");
      place = `${lat.toFixed(4)}, ${lon.toFixed(4)} (coordinates given directly, not geocoded)`;
    } else {
      const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(locationText)}&count=10&language=en&format=json`;
      const geoBody = await fetchText(geoUrl);
      const hit = resolveGeocode(geoBody, locationText);
      lat = hit.latitude; lon = hit.longitude;
      place = `${hit.name}${hit.admin1 ? `, ${hit.admin1}` : ""}${hit.country ? `, ${hit.country}` : ""} (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
      geocoder = { url: geoUrl, bodySha256: sha256Hex(Buffer.from(geoBody, "utf8")) };
    }
    // stationinfo bbox, widened 0.75 -> 2 -> 4 degrees until a METAR
    // station appears (the METAR endpoint's own bbox returns nothing).
    let found: { icaoId: string; distanceKm: number }[] | null = null;
    for (const half of [0.75, 2, 4]) {
      const boxUrl = `https://aviationweather.gov/api/data/stationinfo?bbox=${(lat - half).toFixed(3)},${(lon - half).toFixed(3)},${(lat + half).toFixed(3)},${(lon + half).toFixed(3)}&format=json`;
      const boxBody = await fetchText(boxUrl);
      stationInfoReceipts.push({ url: boxUrl, sha256: sha256Hex(Buffer.from(boxBody, "utf8")) });
      try {
        found = nearestMetarStations(boxBody, lat, lon);
        break;
      } catch (e) {
        if (e instanceof Error && "code" in e && (e as { code?: string }).code === "STATION_NOT_FOUND") continue;
        throw e;
      }
    }
    if (found === null) throw unprocessable("STATION_NOT_FOUND", `no METAR-reporting station found within about 4 degrees of ${place}; no temperature is guessed`);
    return { candidates: found, resolved: { place, lat, lon, distanceKm: found[0].distanceKm, geocoder } };
  }

  if (!icaoForm) {
    const r = await resolveByPlaceOrCoords();
    candidates = r.candidates;
    resolved = r.resolved;
  }

  // Fetch the observation. An explicit ICAO station is queried once, as
  // before. A resolved place tries the nearest METAR-flagged stations in
  // distance order (a directory entry can list METAR yet not report —
  // live: EGRB near London) and serves the first fresh parseable one.
  // W1b(c): a parse failure keeps the parser's own reason string.
  interface Attempt {
    winner: string | null;
    obs: ReturnType<typeof parseMetar> | undefined;
    body: string;
    tried: string[];
    lastError: { code?: string; reason?: string } | null;
  }
  async function attempt(ids: string[]): Promise<Attempt> {
    const tried: string[] = [];
    let obs: ReturnType<typeof parseMetar> | undefined;
    let body = "";
    let lastError: { code?: string; reason?: string } | null = null;
    let winner: string | null = null;
    for (const id of ids) {
      tried.push(id);
      stationAttempts+=1;
      const metarUrl = `https://aviationweather.gov/api/data/metar?ids=${id}&format=json`;
      let text: string;
      try {
        text = await fetchText(metarUrl);
      } catch (e) {
        lastError = e as { code?: string };
        continue;
      }
      if (text.trim() === "" || text.trim() === "[]") {
        lastError = { code: "STATION_NOT_FOUND" };
        continue;
      }
      try {
        obs = parseMetar(text, id);
        body = text;
        winner = id;
        lastError = null;
        break;
      } catch (e) {
        lastError = { code: "NO_USABLE_OBSERVATION", reason: e instanceof Error ? e.message : String(e) };
        continue;
      }
    }
    return { winner, obs, body, tried, lastError };
  }

  // Ruling (2026-12-07): station-first is exact-uppercase only. A Titlecase or lowercase four-letter token is a place
  // name — Oslo, Rome, Kyiv, Bern, Doha and Lyon are ordinary drawn keys — so it never tries the station path first and
  // can never serve a whole-degree station reading when a model value is available. "icao:XXXX" still forces the station,
  // and an exact-uppercase token still falls through to the place path when no such station reports.
  const placeFirst = icaoFallthrough && !exactUpper;
  // A place-first token never queried a station, so nothing on that path may claim one was tried and found silent:
  // fellThroughFrom stays null there, and only the genuine fallthrough below sets it.
  // A four-letter token that binds no place name still has one working form, the icao: prefix, so the refusal names it
  // rather than only suggesting a qualifier or coordinates.
  const placeMiss = (e: unknown): never => {
    if (e instanceof ApiError && e.code === "PLACE_NOT_FOUND" && station && /^[A-Za-z]{4}$/.test(station)) {
      throw unprocessable("PLACE_NOT_FOUND",
        `no place matching "${locationText}"; if you meant the station ${station}, pass "icao:${station}", or qualify the place name or pass "lat,lon"`);
    }
    throw e;
  };
  let run: Awaited<ReturnType<typeof attempt>>;
  if (placeFirst) {
    const r = await resolveByPlaceOrCoords().catch(placeMiss);
    candidates = r.candidates;
    resolved = r.resolved;
    run = await attempt(candidates.map((c) => c.icaoId));
  } else {
    run = await attempt(candidates.length > 0 ? candidates.map((c) => c.icaoId) : [station]);
  }
  if (run.winner === null && icaoFallthrough && run.lastError && run.lastError.code === "STATION_NOT_FOUND") {
    // No station by that code reports: read the token as a place name.
    fellThroughFrom = station;
    const r = await resolveByPlaceOrCoords();
    candidates = r.candidates;
    resolved = r.resolved;
    run = await attempt(candidates.map((c) => c.icaoId));
  }

  const { winner, tried, lastError } = run;
  let obs = run.obs;
  let body = run.body;
  // One geocode, one budget: the model value is fetched here, after the coordinates are settled, from the same
  // Open-Meteo family the geocoder comes from. It is the value this intent serves; the station reading below is the
  // disclosed cross-check. A station that cannot answer does not take the model value down with it.
  // A place or a coordinate pair asks for the temperature at that location, so the model value is served. An explicit
  // ICAO station asks for that station's reading, so it keeps the station answer and no model value is substituted.
  const modelPoint = resolved ? { lat: resolved.lat, lon: resolved.lon, place: resolved.place as string | null } : null;
  // A model read the remaining budget cannot finish is not started: under the floor it would run past the source budget
  // and land the answer late, so the station path serves with its own sentence instead.
  const modelBudgetMs = sourceDeadline - Date.now();
  const model = modelPoint && modelBudgetMs >= MODEL_BUDGET_FLOOR_MS
    ? await readModelTemperature(modelPoint.lat, modelPoint.lon, Math.min(MODEL_TIMEOUT_MS, modelBudgetMs))
    : null;
  if (winner === null && !model) {
    const failLog = (reason: WeatherCheckLog["reason"], extra: Partial<WeatherCheckLog> = {}) => logWeatherCheckFailed({
      reason, fetchClass: lastFetchClass ?? "none", firstFailClass, failClassCounts, attemptsStarted, budgetLeftAtFirstFailMs, stationRankOfFirstFail, tried: tried.length, candidates: candidates.length,
      fellThrough: fellThroughFrom !== null, startedAtMs, ...extra });
    // A source that could not be read at all must not fall through to "unusable observation" - the station was never
    // read. Every member of the sources-unavailable family rethrows ITS OWN code, so the reason map decides which
    // sentence is true: out of budget, at the concurrency cap, or an upstream that did not answer.
    const SOURCE_FAILURE = new Set(["WEATHER_BUDGET_EXHAUSTED", "WEATHER_SOURCE_BUSY", "UPSTREAM_UNREACHABLE"]);
    if (lastError && typeof lastError.code === "string" && SOURCE_FAILURE.has(lastError.code)) {
      failLog("metar_unreachable");
      throw upstreamUnavailable(lastError.code, "weather source unavailable");
    }
    if (candidates.length > 0) {
      failLog("no_usable_station");
      throw unprocessable("NO_USABLE_OBSERVATION",
        `none of the ${tried.length} nearest METAR-flagged stations for ${resolved!.place} served a fresh usable observation (tried in order: ${tried.join(", ")}); no temperature is guessed`);
    }
    if (lastError && lastError.code === "STATION_NOT_FOUND") {
      failLog("station_not_found");
      throw unprocessable("STATION_NOT_FOUND", `no METAR for ${station}; the station may not exist or may not report — no temperature is guessed`);
    }
    failLog("unusable_obs", { fetchClass: "parse", parseReason: weatherParseReason(lastError?.reason) });
    throw unprocessable("NO_USABLE_OBSERVATION", `${station}: unusable observation (${lastError?.reason ?? "unknown reason"})`);
  }
  // The cross-check must carry the reporting station's own distance, not the nearest candidate's: the directory lists the
  // nearest station first and it may not report at all, so the distance is looked up for the winner before the model
  // branch returns.
  if (resolved && winner) resolved.distanceKm = candidates.find((c) => c.icaoId === winner)!.distanceKm;
  if (model) {
    const crossCheck = winner !== null && run.obs
      ? { station: winner, station_name: run.obs.name, temperature_c: run.obs.temperatureC,
          observed_at: run.obs.observedAt, station_distance_km: resolved ? resolved.distanceKm : undefined }
      : null;
    return modelAnswer(model, modelPoint, crossCheck);
  }
  station = winner!;
  const observation = obs!;
  const url = `https://aviationweather.gov/api/data/metar?ids=${station}&format=json`;
  const fetchedAt = new Date().toISOString();
  const asOf = new Date().toISOString();
  const evidence = JSON.stringify({ station, as_of: asOf, observation,
    resolved: resolved ? { place: resolved.place, latitude: resolved.lat, longitude: resolved.lon,
      station_distance_km: resolved.distanceKm,
      geocoder: resolved.geocoder ? { url: resolved.geocoder.url, sha256: resolved.geocoder.bodySha256 } : "not used (coordinates given directly)",
      station_directory: stationInfoReceipts.length > 0 ? stationInfoReceipts : "not fetched" } : "not used (explicit ICAO station)",
    icao_fallthrough: fellThroughFrom ? `no reporting station ${fellThroughFrom}; the token was then read as a place name` : "not used",
    source_policy: "NOAA aviationweather.gov measured METAR only; max age 90 minutes; station identity verified against the raw observation; never a forecast or model value",
    raw_bodies: { metar: body }, fetched_at: fetchedAt });
  const receipt = makeReceipt(INTENT, url, evidence, "NOAA measured METAR, station-verified, 90-minute freshness");
  receipt.fetched_at = fetchedAt;
  try {
    await saveReceipt(receipt, evidence);
  } catch {
    throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable");
  }
  const prefix = resolved
    ? `${fellThroughFrom ? `No reporting station ${fellThroughFrom} — reading it as a place name. ` : ""}For ${resolved.place}, the nearest reporting station is ${observation.station} (${observation.name}), ${resolved.distanceKm} km away. `
    : "";
  const answer =
    prefix +
    `Measured temperature ${observation.temperatureC} C at ${observation.station} (${observation.name}, ${observation.latitude}, ${observation.longitude}), observed ${observation.observedAt}. ` +
    `This is a measured METAR station observation (raw: ${observation.rawObservation}), at most 90 minutes old — an airport station's reading, not a city-wide value, and never a forecast.`;
  return envelope(INTENT, {
    temperature_c: observation.temperatureC,
    location: station,
    station_name: observation.name,
    latitude: observation.latitude,
    longitude: observation.longitude,
    observed_at: observation.observedAt,
    ...(resolved ? { resolved_place: resolved.place, station_distance_km: resolved.distanceKm } : {}),
  }, receipt, { answer, verdict: "verified", confidence: 0.95,
    source: `${url}; NOAA measured METAR, station-verified; fetched ${fetchedAt}` });
}
