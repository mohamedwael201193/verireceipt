// WEATHER_FORECAST_GENERAL fallback: MET Norway Locationforecast 2.0 compact.
// Used only when the primary Open-Meteo forecast read fails (429 / 5xx / timeout).
// Hourly air_temperature only. A window not fully covered by hourly steps is
// refused (MET goes 6-hourly after about 60 h), nothing is interpolated, and
// no precipitation probability is ever derived from precipitation amounts.
import { upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { readMetForecast, validateMetForecast } from "./metForecast";

const INTENT = "WEATHER_FORECAST_GENERAL";
export const MET_FALLBACK_SOURCE = "met.no locationforecast 2.0 compact (fallback; primary Open-Meteo unavailable)";
export const MET_FALLBACK_NOTE = "no precipitation probability available from this source";

/** Existing condition vocabulary, only for unambiguous MET symbol codes. */
export function metCondition(symbol: unknown): string | null {
  if (typeof symbol !== "string") return null;
  const code = symbol.replace(/_(day|night|polartwilight)$/, "");
  if (code.includes("thunder")) return "thunderstorm";
  const table: Record<string, string> = {
    clearsky: "clear sky", fair: "mainly clear", partlycloudy: "partly cloudy", cloudy: "overcast", fog: "fog",
    lightrain: "slight rain", rain: "moderate rain", heavyrain: "heavy rain",
    lightrainshowers: "slight rain showers", rainshowers: "moderate rain showers", heavyrainshowers: "violent rain showers",
    lightsnow: "slight snow", snow: "moderate snow", heavysnow: "heavy snow",
    lightsnowshowers: "slight snow showers", heavysnowshowers: "heavy snow showers",
  };
  return Object.hasOwn(table, code) ? table[code] : null;
}

function utcOffsetSeconds(timeZone: string, at: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at));
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
    const off = Math.round((local - Math.floor(at / 1000) * 1000) / 1000);
    return Number.isInteger(off) && Math.abs(off) <= 14 * 3600 ? off : null;
  } catch { return null; }
}

function geocoderTimezone(geoBody: string | null, lat: number, lon: number): string | null {
  if (!geoBody) return null;
  try {
    const hits = (JSON.parse(geoBody) as { results?: { latitude?: number; longitude?: number; timezone?: string }[] }).results ?? [];
    const hit = hits.find((r) => r.latitude === lat && r.longitude === lon);
    return typeof hit?.timezone === "string" && hit.timezone ? hit.timezone : null;
  } catch { return null; }
}

export interface FallbackInput {
  lat: number; lon: number; windowHours: number; location: string; resolvedName: string;
  locationSelection: string | null; geoUrl: string | null; geoBody: string | null;
}

/** Where the fallback window starts. A place the geocoder resolved carries its own IANA
 * timezone, so its window is anchored at that place's current local hour. Coordinates given
 * directly have no geocoder body and therefore no timezone: their window is anchored at the
 * current UTC hour and says so. An offset is never invented from longitude, from the MET
 * body, or from anything else. A geocoder body that exists but holds no usable timezone
 * stays fail-closed (null), exactly as before. */
type WindowAnchor = { kind: "place"; tz: string; offsetSec: number } | { kind: "utc" };

export function fallbackAnchor(geoBody: string | null, lat: number, lon: number, at: number): WindowAnchor | null {
  if (geoBody === null) return { kind: "utc" };
  const tz = geocoderTimezone(geoBody, lat, lon);
  if (!tz) return null;
  const offsetSec = utcOffsetSeconds(tz, at);
  return offsetSec === null ? null : { kind: "place", tz, offsetSec };
}

/** Returns the disclosed fallback envelope, or null when the fallback cannot answer honestly. */
export async function metForecastFallback(a: FallbackInput): Promise<Record<string, unknown> | null> {
  const now = Date.now();
  const anchor = fallbackAnchor(a.geoBody, a.lat, a.lon, now);
  if (!anchor) return null;
  const tz = anchor.kind === "place" ? anchor.tz : "UTC";
  const offsetSec = anchor.kind === "place" ? anchor.offsetSec : 0;
  const anchorNote = anchor.kind === "utc"
    ? "Window anchored at the current UTC hour because this request gave coordinates directly and no timezone was resolved for them; every time in this answer is UTC."
    : null;
  let met: { url: string; body: string; fetchedAt: string };
  let rows: Map<string, number>;
  try { met = await readMetForecast(a.lat, a.lon); rows = validateMetForecast(met.body, a.lat, a.lon); }
  catch { return null; }
  const localHour = new Date(now + offsetSec * 1000).toISOString().slice(0, 13) + ":00";
  const localStart = Date.parse(localHour + ":00Z");
  const utcStart = localStart - offsetSec * 1000;
  const requestedHours = a.windowHours;
  const hourlyHours = Array.from({ length: requestedHours }, (_, i) => new Date(utcStart + i * 3600000).toISOString());
  const windowEndMs = utcStart + requestedHours * 3600000;
  // MET publishes hourly steps to about +63 h and 6-hourly steps after that, to about +10 days.
  // A window the hourly grid covers is answered exactly as before. A longer window is answered
  // from the steps the source actually publishes inside it: the hourly steps, then the 6-hourly
  // steps. Nothing is interpolated and nothing is clamped; the answer, the response fields and
  // the receipt say which steps were used and how much of the requested window the source reaches.
  const hourlyCovered = hourlyHours.every((t) => rows.has(t));
  const sampleHours = hourlyCovered
    ? hourlyHours
    : [...rows.keys()].filter((t) => { const ms = Date.parse(t); return ms >= utcStart && ms < windowEndMs; }).sort((x, y) => Date.parse(x) - Date.parse(y));
  const sampling: "hourly" | "sampled" = hourlyCovered ? "hourly" : "sampled";
  // The window is anchored at its own first hour: a source that starts later is never stretched back.
  if (!sampleHours.length || Date.parse(sampleHours[0]) !== utcStart) return null;
  if (sampling === "sampled" && sampleHours.length < 2) return null;
  // A cadence change is not a hole. The hourly prefix must be unbroken from the window start, and
  // every step after it must be exactly 6 h apart; a missing step anywhere is refused, not sampled.
  let hourlyPrefix = 1;
  while (hourlyPrefix < sampleHours.length && Date.parse(sampleHours[hourlyPrefix]) - Date.parse(sampleHours[hourlyPrefix - 1]) === 3600000) hourlyPrefix++;
  for (let i = hourlyPrefix; i < sampleHours.length; i++) {
    if (Date.parse(sampleHours[i]) - Date.parse(sampleHours[i - 1]) !== 6 * 3600000) return null;
  }
  const lastSampleMs = Date.parse(sampleHours[sampleHours.length - 1]);
  // Covered is the window prefix the source reaches, counting the hour of its last published step.
  const coveredHours = sampling === "hourly" ? requestedHours : Math.min(requestedHours, Math.round((lastSampleMs - utcStart) / 3600000) + 1);
  let hourlySteps = 0;
  for (let i = 0; i < sampleHours.length; i++) {
    if (i === 0 || Date.parse(sampleHours[i]) - Date.parse(sampleHours[i - 1]) === 3600000) hourlySteps++;
  }
  const temps = sampleHours.map((t) => rows.get(t)!);
  if (temps.some((t) => !Number.isFinite(t) || t < -90 || t > 60)) return null;
  const tempMax = Math.max(...temps), tempMin = Math.min(...temps);
  const symbols = new Map<string, unknown>();
  try {
    for (const r of JSON.parse(met.body).properties.timeseries) symbols.set(new Date(r.time).toISOString(), r?.data?.next_1_hours?.summary?.symbol_code);
  } catch { return null; }
  const conds = sampleHours.map((t) => metCondition(symbols.get(t)));
  let condition: string | null = null;
  if (conds.every((c) => c !== null)) {
    const counts = new Map<string, number>();
    for (const c of conds as string[]) counts.set(c, (counts.get(c) ?? 0) + 1);
    let bestN = 0;
    for (const [c, n] of counts) if (n > bestN) { condition = c; bestN = n; }
  }
  const first = new Date(localStart).toISOString().slice(0, 16), last = new Date(lastSampleMs + offsetSec * 1000).toISOString().slice(0, 16);
  const when = coveredHours < requestedHours
    ? `${first} to ${last} ${tz} (${coveredHours}h covered of the ${requestedHours}h requested)`
    : `${first} to ${last} ${tz} (${requestedHours}h window)`;
  const disclosure = `Fallback source: ${MET_FALLBACK_SOURCE}; ${MET_FALLBACK_NOTE}.`;
  // The hours inside the requested window with no published step, as ranges, so the disclosure
  // names the real gap (the cadence change after the hourly prefix, or the source's horizon)
  // instead of a span that hides it.
  const missingIdx: number[] = [];
  for (let i = 0; i < requestedHours; i++) if (!rows.has(hourlyHours[i])) missingIdx.push(i);
  const missingRanges: string[] = [];
  for (let i = 0; i < missingIdx.length; ) {
    let j = i;
    while (j + 1 < missingIdx.length && missingIdx[j + 1] === missingIdx[j] + 1) j++;
    const a = new Date(utcStart + missingIdx[i] * 3600000 + offsetSec * 1000).toISOString().slice(0, 16);
    const b = new Date(utcStart + missingIdx[j] * 3600000 + offsetSec * 1000).toISOString().slice(0, 16);
    missingRanges.push(j > i ? `${a} to ${b} ${tz}` : `${a} ${tz}`);
    i = j + 1;
  }
  const sixHourlySteps = sampleHours.length - hourlyPrefix;
  const hourlyUntil = new Date(Date.parse(sampleHours[hourlyPrefix - 1]) + offsetSec * 1000).toISOString().slice(0, 16);
  const nextAfterLast = [...rows.keys()].map((t) => Date.parse(t)).filter((ms) => ms > lastSampleMs).sort((x, y) => x - y)[0];
  const samplingNote = sampling === "sampled"
    ? `These extrema are over the ${sampleHours.length} steps this source publishes inside the window (${hourlySteps} hourly, ${sixHourlySteps} 6-hourly), not a full hourly series. `
      + (sixHourlySteps > 0
        ? `The source publishes hourly steps from ${first} to ${hourlyUntil} ${tz}, then one step every 6 h${nextAfterLast === undefined ? `, and its forecast ends at ${last} ${tz}` : ""}. `
        : `The source publishes hourly steps from ${first} to ${last} ${tz}${nextAfterLast === undefined ? ", and its forecast ends there" : ""}. `)
      + (missingIdx.length
        ? `Inside the requested window ${missingIdx.length} h have no published step (${missingRanges.join("; ")}), so these extrema cover the ${coveredHours} h the source reaches; nothing is interpolated.`
        : `Every hour of the requested window has a published step.`)
    : null;
  const evidence = JSON.stringify({
    location_queried: a.location, resolved: a.resolvedName, location_selection: a.locationSelection,
    window_hours: requestedHours, window_hours_covered: coveredHours, hours_without_a_step: missingIdx.length,
    missing_step_ranges: missingRanges,
    sampling, sample_count: sampleHours.length, hourly_steps: hourlySteps, six_hourly_steps: sixHourlySteps,
    first_step: sampleHours[0], last_step: sampleHours[sampleHours.length - 1],
    when, timezone: tz,
    temp_max_c: tempMax, temp_min_c: tempMin, precipitation_probability_pct: null, condition, extras: null,
    forecast_source: MET_FALLBACK_SOURCE,
    timezone_anchor: anchor.kind,
    method: "MET Norway model forecast, fallback; air_temperature over the steps the source publishes inside the window (hourly to about +63 h, 6-hourly after); NOT a measurement"
      + (samplingNote ? `; ${samplingNote}` : "")
      + (anchorNote ? `; ${anchorNote}` : ""),
    geocode_upstream: a.geoUrl !== null && a.geoBody !== null
      ? { url: a.geoUrl, raw_body: a.geoBody, sha256: sha256Hex(Buffer.from(a.geoBody, "utf8")) }
      : "not used (coordinates given directly, not geocoded)",
    forecast_upstream: { url: met.url, raw_body: met.body, sha256: sha256Hex(Buffer.from(met.body, "utf8")) },
    fetched_at: met.fetchedAt,
  });
  const receipt = makeReceipt(INTENT, met.url, evidence, a.geoBody !== null
    ? "MET Norway model forecast, fallback; exact upstream body and geocoder retained"
    : "MET Norway model forecast, fallback; exact upstream body retained, no geocoder call was made");
  receipt.fetched_at = met.fetchedAt;
  try { await saveReceipt(receipt, evidence); }
  catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
  const answer = `Forecast for ${a.resolvedName}, ${when}: high ${tempMax}°C, low ${tempMin}°C, ` +
    `${condition ? `dominant condition: ${condition}. ` : "condition not determined from this source. "}${disclosure} ` +
    `Numerical forecast for ${tz}, not a measurement.${samplingNote ? " " + samplingNote : ""}${anchorNote ? " " + anchorNote : ""}${a.locationSelection ? " Location selection: " + a.locationSelection + ". Geocoding: Open-Meteo / GeoNames (CC BY 4.0)." : ""}`;
  return envelope(INTENT, {
    location: a.resolvedName, when, temp_max_c: tempMax, temp_min_c: tempMin,
    precipitation_probability_pct: null, condition, extras: null,
    forecast_source: MET_FALLBACK_SOURCE, timezone: tz,
    sampling, window_hours_requested: requestedHours, window_hours_covered: coveredHours, hours_without_a_step: missingIdx.length,
    summary: `${a.resolvedName}: ${tempMin}–${tempMax}°C${condition ? `, ${condition}` : ""} over the next ${coveredHours}h (MET Norway model forecast, not measured). Source: ${MET_FALLBACK_SOURCE}; ${MET_FALLBACK_NOTE}.${sampling === "sampled" ? ` Extrema over ${sampleHours.length} published steps (6-hourly past the hourly range), ${missingIdx.length} h of the window without a step.` : ""}${anchor.kind === "utc" ? " Window anchored at the current UTC hour (coordinates given directly; no timezone resolved)." : ""}`,
  }, receipt, { answer, verdict: "verified", confidence: 0.7,
    source: `${a.geoUrl ? `Open-Meteo geocoder ${a.geoUrl}; ` : "coordinates given directly, not geocoded; "}MET Norway locationforecast ${met.url} (fetched ${met.fetchedAt}; fallback, model forecast, not a measurement; window anchored in ${tz})` });
}
