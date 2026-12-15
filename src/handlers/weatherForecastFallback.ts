// WEATHER_FORECAST_GENERAL fallback: MET Norway Locationforecast 2.0 complete.
// Used only when the primary Open-Meteo forecast read fails (429 / 5xx / timeout).
// Hourly air_temperature only. A window not fully covered by hourly steps is
// refused (MET goes 6-hourly after about 60 h), nothing is interpolated, and
// no precipitation probability is ever derived from precipitation amounts.
import { upstreamUnavailable } from "../core/errors";
import { envelope, makeReceipt, sha256Hex } from "../core/receipt";
import { saveReceipt } from "../core/storage";
import { readMetForecast, validateMetForecast } from "./metForecast";

const INTENT = "WEATHER_FORECAST_GENERAL";
export const MET_FALLBACK_SOURCE = "met.no locationforecast 2.0 complete (fallback; primary Open-Meteo unavailable)";
export const MET_FALLBACK_NOTE = "no precipitation probability available from this source";

/** Existing condition vocabulary, only for unambiguous MET symbol codes. */
export function metCondition(symbol: unknown): string | null {
  if (typeof symbol !== "string") return null;
  const code = symbol.replace(/_(day|night|polartwilight)$/, "");
  if (code.includes("thunder")) return "thunderstorm";
  // Every base symbol the source publishes is named here; the thunder family is caught above.
  // Vocabulary follows the published legend (metno/weathericons legend.csv) and the wording the
  // primary source uses for its own graded intensities, so the two paths read the same way.
  const table: Record<string, string> = {
    clearsky: "clear sky", fair: "mainly clear", partlycloudy: "partly cloudy", cloudy: "overcast", fog: "fog",
    lightrain: "slight rain", rain: "moderate rain", heavyrain: "heavy rain",
    lightrainshowers: "slight rain showers", rainshowers: "moderate rain showers", heavyrainshowers: "violent rain showers",
    lightsleet: "slight sleet", sleet: "moderate sleet", heavysleet: "heavy sleet",
    lightsleetshowers: "slight sleet showers", sleetshowers: "moderate sleet showers", heavysleetshowers: "heavy sleet showers",
    lightsnow: "slight snowfall", snow: "moderate snowfall", heavysnow: "heavy snowfall",
    lightsnowshowers: "slight snow showers", snowshowers: "moderate snow showers", heavysnowshowers: "heavy snow showers",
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

/** What the caller's reverse lookup produced for a coordinate input, in the shape this path needs to
 *  attest it. Structural on purpose: the reverse geocoder lives in the primary handler and this path
 *  must not depend on it at runtime. */
export interface ReverseAttestation {
  outcome: string; label: string | null;
  queried: { latitude: number; longitude: number };
  url: string | null; body: string | null; fetchedAt: string | null;
}

export interface FallbackInput {
  lat: number; lon: number; windowHours: number; location: string; resolvedName: string;
  locationSelection: string | null; geoUrl: string | null; geoBody: string | null;
  /** The reverse lookup the primary path made for a coordinate input, or null when a place name was given. */
  reverse: ReverseAttestation | null;
  /** The one-line note the primary path composed when the coordinate pair has no place name. */
  locationNote: string | null;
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
  // One short clause, attached to the window: the times are UTC. Why they are UTC is about our input, not
  // about the weather, so it does not belong in the answer.
  const anchorNote = anchor.kind === "utc" ? "All times are UTC." : null;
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
  // Everything the answer carries is read from the source's own published values: the instant
  // details (temperature, wind speed, cloud cover, humidity), the next_1_hours / next_6_hours
  // summaries (symbol code, precipitation amount). A field this source does not publish is reported
  // as unavailable rather than as a zero.
  interface MetStep { symbol: unknown; precip: number | null; wind: number | null; cloud: number | null; humidity: number | null }
  const steps = new Map<string, MetStep>();
  try {
    for (const r of JSON.parse(met.body).properties.timeseries as { time: string; data: { instant?: { details?: Record<string, unknown> }; next_1_hours?: { summary?: { symbol_code?: unknown }; details?: Record<string, unknown> }; next_6_hours?: { summary?: { symbol_code?: unknown }; details?: Record<string, unknown> } } }[]) {
      const d = r.data?.instant?.details ?? {};
      const n1 = r.data?.next_1_hours, n6 = r.data?.next_6_hours;
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
      steps.set(new Date(r.time).toISOString(), {
        symbol: n1?.summary?.symbol_code ?? n6?.summary?.symbol_code ?? null,
        precip: num(n1?.details?.precipitation_amount) ?? num(n6?.details?.precipitation_amount),
        wind: num(d.wind_speed), cloud: num(d.cloud_area_fraction), humidity: num(d.relative_humidity),
      });
    }
  } catch { return null; }
  const conds = sampleHours.map((t) => metCondition(steps.get(t)?.symbol));
  let condition: string | null = null;
  if (conds.every((c) => c !== null)) {
    const counts = new Map<string, number>();
    for (const c of conds as string[]) counts.set(c, (counts.get(c) ?? 0) + 1);
    let bestN = 0;
    for (const [c, n] of counts) if (n > bestN) { condition = c; bestN = n; }
  }
  const col = (pick: (s: MetStep) => number | null): number[] =>
    sampleHours.map((t) => { const s = steps.get(t); const v = s ? pick(s) : null; return v === null ? NaN : v; });
  const precipCol = col((s) => s.precip), windCol = col((s) => s.wind), cloudCol = col((s) => s.cloud), humidityCol = col((s) => s.humidity);
  const stat = (xs: number[]): { max: number | null; min: number | null; sum: number | null } => {
    const ok = xs.filter((x) => Number.isFinite(x));
    return ok.length ? { max: Math.max(...ok), min: Math.min(...ok), sum: ok.reduce((a, b) => a + b, 0) } : { max: null, min: null, sum: null };
  };
  const precip = stat(precipCol), wind = stat(windCol), cloud = stat(cloudCol), humidity = stat(humidityCol);
  const round2 = (v: number | null): number | null => (v === null ? null : Math.round(v * 100) / 100);
  const extras = {
    temp_max_c: tempMax, temp_min_c: tempMin,
    precipitation_probability_max_pct: null, precipitation_probability_min_pct: null, precipitation_probability_peak_hour: null,
    precipitation_max: round2(precip.max), precipitation_min: round2(precip.min), precipitation_sum_mm: round2(precip.sum),
    wind_speed_10m_max: wind.max === null ? null : round2(wind.max * 3.6), wind_speed_10m_min: wind.min === null ? null : round2(wind.min * 3.6),
    wind_gusts_10m_max: null, wind_gusts_10m_min: null,
    cloud_cover_max: round2(cloud.max), cloud_cover_min: round2(cloud.min),
    relative_humidity_2m_max: round2(humidity.max), relative_humidity_2m_min: round2(humidity.min),
    extra_fields_unavailable: ["precipitation_probability_pct", "wind_gusts_10m"],
    extra_units: { precipitation: "mm per published interval (next_1_hours hourly, next_6_hours 6-hourly)", wind_speed_10m: "km/h (converted from the source's m/s)", cloud_cover: "%", relative_humidity_2m: "%" },
    step_source: "MET Norway locationforecast 2.0 complete: instant details, next_1_hours and next_6_hours summaries",
    steps_without_a_precipitation_amount: precipCol.filter((x) => !Number.isFinite(x)).length,
  };
  const fieldSourceNote = `Field sources: MET Norway locationforecast 2.0 complete. Temperature, wind speed, cloud cover and humidity come from its own instant details; condition and precipitation amount from its published next_1_hours and next_6_hours summaries. This source publishes no precipitation probability and no wind gusts, so precipitation_probability_pct and wind_gusts_10m are null here, not zero.`;
  const first = new Date(localStart).toISOString().slice(0, 16), last = new Date(lastSampleMs + offsetSec * 1000).toISOString().slice(0, 16);
  // Same field, same meaning as the primary path: an end-exclusive ISO-8601 UTC interval from the
  // anchor to anchor + covered hours. It does not depend on step cadence, and the coverage facts
  // stay in words in the answer, the fields and the receipt.
  const isoUtc = (ms: number): string => new Date(ms).toISOString().replace(/\.000Z$/, "Z");
  const when = `${isoUtc(utcStart)}/${isoUtc(utcStart + coveredHours * 3600000)}`;
  // The prose span ends where the interval does: first step start + the hours actually covered, so
  // the label and `when` cannot disagree by the last step's hour.
  const coveredEndLocal = new Date(localStart + coveredHours * 3600000).toISOString().slice(0, 16);
  const windowLabel = coveredHours < requestedHours
    ? `${first} to ${coveredEndLocal} ${tz} (${coveredHours}h covered of the ${requestedHours}h requested)`
    : `${first} to ${coveredEndLocal} ${tz} (${requestedHours}h window)`;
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
    temp_max_c: tempMax, temp_min_c: tempMin, precipitation_probability_pct: null, condition, extras,
    field_sources: { temperature: "instant.air_temperature", condition: "next_1_hours/next_6_hours symbol_code", precipitation_amount: "next_1_hours/next_6_hours precipitation_amount", wind_speed_10m: "instant.wind_speed (m/s, converted to km/h)", cloud_cover: "instant.cloud_area_fraction", relative_humidity_2m: "instant.relative_humidity", precipitation_probability_pct: "not published by this source", wind_gusts_10m: "not published by this source" },
    forecast_source: MET_FALLBACK_SOURCE,
    timezone_anchor: anchor.kind,
    method: "MET Norway model forecast, fallback; air_temperature over the steps the source publishes inside the window (hourly to about +63 h, 6-hourly after); NOT a measurement"
      + (samplingNote ? `; ${samplingNote}` : "")
      + (anchorNote ? `; ${anchorNote}` : ""),
    geocode_upstream: a.geoUrl !== null && a.geoBody !== null
      ? { url: a.geoUrl, raw_body: a.geoBody, sha256: sha256Hex(Buffer.from(a.geoBody, "utf8")) }
      : a.reverse !== null ? "not used (a coordinate pair was given; see reverse_geocode_upstream)"
        : "not used (coordinates given directly, not geocoded)",
    // The same attestation the primary path carries: this path publishes the same place name, so it owes
    // the same page behind it.
    reverse_geocode_upstream: a.reverse === null
      ? "not used (a place name was given, so no reverse lookup was needed)"
      : { provider: "OpenStreetMap Nominatim reverse (ODbL 1.0)", queried: a.reverse.queried, url: a.reverse.url, outcome: a.reverse.outcome,
        raw_body: a.reverse.body, sha256: a.reverse.body === null ? null : sha256Hex(Buffer.from(a.reverse.body, "utf8")), fetched_at: a.reverse.fetchedAt },
    forecast_upstream: { url: met.url, raw_body: met.body, sha256: sha256Hex(Buffer.from(met.body, "utf8")) },
    fetched_at: met.fetchedAt,
  });
  // Same distinction as the primary path: a request never made is not described as one that was, and a
  // request still in flight is not described as a failure.
  const reverseNote = (): string => {
    if (a.geoBody !== null) return "exact upstream body and geocoder retained";
    if (a.reverse === null) return "exact upstream body retained, no geocoder call was made";
    switch (a.reverse.outcome) {
      case "resolved": return "exact upstream body retained and the reverse geocoder body retained (OpenStreetMap Nominatim)";
      case "disabled": return "exact upstream body retained; no reverse geocoder call was made (the lookup is switched off)";
      case "slot_taken": return "exact upstream body retained; no reverse geocoder call was made (the host's one-per-second slot was taken)";
      case "not_ready": return "exact upstream body retained; a reverse geocoder request was made and had not answered, so no place name is published";
      default: return "exact upstream body retained; a reverse geocoder request was made and no place name was resolved";
    }
  };
  const receipt = makeReceipt(INTENT, met.url, evidence, `MET Norway model forecast, fallback; ${reverseNote()}`);
  receipt.fetched_at = met.fetchedAt;
  try { await saveReceipt(receipt, evidence); }
  catch { throw upstreamUnavailable("RECEIPT_PERSIST_FAILED", "receipt evidence could not be stored; answer unavailable"); }
  // Same shape as the primary answer: the forecast first, in a sentence a reader can use, and the
  // caveats in a named field. The coverage and anchoring disclosures stay in the body because they
  // qualify the numbers themselves; the provenance and source-gap notes move to limitations.
  const limitations: string[] = [
    `Numerical forecast for ${tz}, not a measurement.`,
    disclosure,
    fieldSourceNote,
    ...(a.locationNote === null ? [] : [a.locationNote]),
    // The attribution names the source the place came from, on this path as on the primary one.
    a.locationSelection
      ? `Geocoding: Open-Meteo / GeoNames (CC BY 4.0). Location selection: ${a.locationSelection}`
      : a.geoUrl !== null
        ? "Geocoding: Open-Meteo / GeoNames (CC BY 4.0)."
        : a.reverse !== null && a.reverse.body !== null
          ? "Place name: OpenStreetMap Nominatim, © OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)."
          : "Location: the coordinates given in the request.",
    ...(sampling === "sampled" ? [`Extrema come from the ${sampleHours.length} steps this source publishes inside the window, with ${missingIdx.length} h of the window having no published step.`] : []),
  ];
  // Same register as the primary path: the place and its coordinates lead, then the window. The coverage
  // and anchoring notes stay in the sentence because they qualify the numbers themselves.
  const answer = `${a.resolvedName}, ${windowLabel}: ` +
    `${condition ? (/^(slight|moderate|heavy|violent)/.test(condition) ? `mostly ${condition}` : condition) : "condition not determined from this source"}, ` +
    `high ${tempMax}°C, low ${tempMin}°C.${samplingNote ? " " + samplingNote : ""}${anchorNote ? " " + anchorNote : ""}`;
  return envelope(INTENT, {
    location: a.resolvedName, when, temp_max_c: tempMax, temp_min_c: tempMin,
    precipitation_probability_pct: null, condition, extras,
    limitations,
    window_label: windowLabel,
    forecast_source: MET_FALLBACK_SOURCE, timezone: tz,
    sampling, window_hours_requested: requestedHours, window_hours_covered: coveredHours, hours_without_a_step: missingIdx.length,
    summary: `${a.resolvedName}: ${tempMin}–${tempMax}°C${condition ? `, ${condition}` : ""} over the next ${coveredHours}h (MET Norway model forecast, not measured). Source: ${MET_FALLBACK_SOURCE}; ${MET_FALLBACK_NOTE}.${sampling === "sampled" ? ` Extrema over ${sampleHours.length} published steps (6-hourly past the hourly range), ${missingIdx.length} h of the window without a step.` : ""}${anchor.kind === "utc" ? " All times are UTC." : ""}`,
  }, receipt, { answer, verdict: "verified", confidence: 0.7,
    source: `${a.geoUrl ? `Open-Meteo geocoder ${a.geoUrl}; ` : a.reverse !== null && a.reverse.label !== null ? `OpenStreetMap Nominatim reverse geocode ${a.reverse.url} (fetched ${a.reverse.fetchedAt}); ` : "coordinates given directly, not geocoded; "}MET Norway locationforecast ${met.url} (fetched ${met.fetchedAt}; fallback, model forecast, not a measurement; window anchored in ${tz})` });
}
