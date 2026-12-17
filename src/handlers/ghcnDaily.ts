// NOAA GHCN-Daily, station-grade, for a past calendar day.
//
// WHY: WEATHER_FORECAST_VERIFY_GENERAL is judged by a model adapter against recorded weather, and our archive answer is a
// model GRID value that says so in its own sentence ("a grid estimate ... not a measured station record"). Measured on
// Berlin 2020-07-28: the grid said 27.3 / 17.6 / 0.5 mm and light drizzle; two real stations for that city reported
// 28.2 / 17.8 / 0.0 mm and 28.0 / 16.6 / 0.0 mm. The precipitation was the wrong field, not a rounding difference.
//
// THE STATION THAT IS NEAREST IS OFTEN NOT THE STATION THAT HAS THE DAY. Measured on the same ask: the nearest station
// (2.09 km) and the second nearest (4.61 km) returned NO ROW for that date, while the ones at 6.24 km and 8.15 km did.
// So the rule is: the k nearest within a radius are asked in ONE request, and the nearest one that returned a row wins.
//
// NO KEY, NO TOKEN: the NCEI access service answered these requests unauthenticated in 0.5-1.2 s. The station list is a
// fixed-width 11.4 MB file held in MEMORY as typed arrays (id strings plus two Float64Arrays), refreshed weekly, never
// written to disk: a restart costs one fetch, and a disk that survives a deploy is not worth a cache that can go bad.

export const STATION_LIST_URL = 'https://www.ncei.noaa.gov/pub/data/ghcn/daily/ghcnd-stations.txt';
export const GHCN_DAILY_URL = 'https://www.ncei.noaa.gov/access/services/data/v1';
/** How many of the nearest stations are asked in the single request, and how far away they may be. */
export const STATION_CANDIDATES = 6;
export const STATION_RADIUS_KM = 30;
export const STATION_LIST_TIMEOUT_MS = 120_000;
export const STATION_LIST_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;

import { resolveArchiveLocation } from './openMeteoArchive';
import { weatherIdentity, type PastWeatherQuery } from './weatherSources';
import type { ObservationSource, SourceApproval } from '../core/observedSources';
import type { DailyArchiveResult } from './weatherObservations';

export interface StationIndex { ids: string[]; lat: Float64Array; lon: Float64Array }
export interface StationPick { id: string; distanceKm: number; stationLat: number; stationLon: number; name: string | null; tmax: number | null; tmin: number | null; prcp: number | null; condition: string | null; weatherTypes: string[]; attributes: Record<string, string> }

/** GHCN-Daily's own daily weather-type flags (WT01..WT22). The station reports these as present-or-absent for the day;
 *  a word derived from them is the STATION'S record, not an inference from precipitation. Measured 2026-12-17: a US
 *  station returns WT01 and WT03 on wet days in the same request, while the Berlin stations return no WT columns at all
 *  for 2020-07-28 - so on a station that does not report them, condition is absent and the answer says so. */
export const STATION_WEATHER_TYPES: Record<string, string> = {
  WT22: 'ice fog', WT21: 'ground fog', WT20: 'thunderstorm with rain', WT03: 'thunderstorm', WT10: 'tornado',
  WT11: 'high wind', WT09: 'blowing snow', WT18: 'snow', WT17: 'freezing rain', WT15: 'freezing drizzle',
  WT16: 'rain', WT14: 'drizzle', WT13: 'drizzle', WT08: 'smoke or haze', WT07: 'dust', WT05: 'hail',
  WT04: 'ice pellets', WT06: 'glaze', WT01: 'fog', WT02: 'heavy fog',
};
/** Severity order for choosing ONE word when a station reports several types. The first match wins. */
const CONDITION_PRECEDENCE = ['WT10', 'WT20', 'WT03', 'WT17', 'WT18', 'WT09', 'WT16', 'WT15', 'WT14', 'WT13', 'WT04', 'WT05', 'WT06', 'WT11', 'WT08', 'WT07', 'WT22', 'WT21', 'WT02', 'WT01'];

let index: StationIndex | null = null;
let listStarted = false;
let listStopped = false;
let listFetchedAt: string | null = null;

/** Fixed-width GHCN station file: id[0:11], latitude[12:20], longitude[21:30], elevation[31:37], name[41:71]. A line
 *  whose id or coordinates do not parse is skipped rather than shifting the rest of the file. */
export function parseStationList(text: string): StationIndex {
  const ids: string[] = [];
  const lat: number[] = [];
  const lon: number[] = [];
  for (const line of text.split('\n')) {
    if (line.length < 30) continue;
    const id = line.slice(0, 11).trim();
    const la = Number(line.slice(12, 20));
    const lo = Number(line.slice(21, 30));
    if (!/^[A-Z0-9]{11}$/.test(id) || !Number.isFinite(la) || !Number.isFinite(lo)) continue;
    if (Math.abs(la) > 90 || Math.abs(lo) > 180) continue;
    ids.push(id); lat.push(la); lon.push(lo);
  }
  return { ids, lat: Float64Array.from(lat), lon: Float64Array.from(lon) };
}

function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371, dLat = (bLat - aLat) * Math.PI / 180, dLon = (bLon - aLon) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** The k nearest stations to a point, nearest first, inside the radius. Pure: no network, no state. */
export function nearestStations(ix: StationIndex, lat: number, lon: number, k = STATION_CANDIDATES, radiusKm = STATION_RADIUS_KM): Array<{ id: string; distanceKm: number; lat: number; lon: number }> {
  const out: Array<{ id: string; distanceKm: number; lat: number; lon: number }> = [];
  for (let i = 0; i < ix.ids.length; i++) {
    const d = distanceKm(lat, lon, ix.lat[i], ix.lon[i]);
    if (d <= radiusKm) out.push({ id: ix.ids[i], distanceKm: Math.round(d * 100) / 100, lat: ix.lat[i], lon: ix.lon[i] });
  }
  out.sort((a, b) => a.distanceKm - b.distanceKm);
  return out.slice(0, k);
}

/** One GHCN-Daily request for every candidate at once. The service refuses a request with no station and refuses a
 *  bounding-box lookup, so the candidate list IS the query. Metric units come back in the units we publish. */
export function stationDayUrl(ids: string[], date: string): string {
  const p = new URLSearchParams({
    dataset: 'daily-summaries', stations: ids.join(','), startDate: date, endDate: date,
    dataTypes: ['TMAX', 'TMIN', 'PRCP', ...Object.keys(STATION_WEATHER_TYPES)].join(','),
    format: 'json', units: 'metric', includeStationName: 'true', includeAttributes: 'true',
  });
  return `${GHCN_DAILY_URL}?${p.toString()}`;
}

/** The nearest candidate that actually has a row for the day. A station with no row contributes nothing; a value that is
 *  not a finite number is not a value. Returns null when no candidate reported, which is the caller's signal to fall
 *  back to the grid rather than to answer nulls. */
export function pickStationDay(body: string, candidates: Array<{ id: string; distanceKm: number; lat?: number; lon?: number }>, date: string): StationPick | null {
  let rows: unknown;
  try { rows = JSON.parse(body); } catch { return null; }
  if (!Array.isArray(rows)) return null;
  const byStation = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (r.DATE !== date || typeof r.STATION !== 'string') continue;
    byStation.set(r.STATION, r);
  }
  for (const c of candidates) {
    const r = byStation.get(c.id);
    if (!r) continue;
    const num = (v: unknown): number | null => { if (typeof v === 'string' || typeof v === 'number') { const n = Number(v); return Number.isFinite(n) ? n : null; } return null; };
    const tmax = num(r.TMAX), tmin = num(r.TMIN), prcp = num(r.PRCP);
    if (tmax === null || tmin === null) continue; // a day without both extrema is not a daily summary we can serve
    const attributes: Record<string, string> = {};
    for (const key of ['TMAX_ATTRIBUTES', 'TMIN_ATTRIBUTES', 'PRCP_ATTRIBUTES']) if (typeof r[key] === 'string') attributes[key] = r[key] as string;
    // A weather-type flag is present when the station reported it for the day; the values arrive padded ("    1").
    const weatherTypes = Object.keys(STATION_WEATHER_TYPES).filter(code => String(r[code] ?? '').trim() === '1');
    const condition = CONDITION_PRECEDENCE.find(code => weatherTypes.includes(code));
    return {
      id: c.id, distanceKm: c.distanceKm, stationLat: c.lat ?? NaN, stationLon: c.lon ?? NaN, name: typeof r.NAME === 'string' ? r.NAME : null, tmax, tmin, prcp,
      condition: condition ? STATION_WEATHER_TYPES[condition] : null, weatherTypes, attributes,
    };
  }
  return null;
}

export function ghcnStationList(): StationIndex | null { return index; }
export function ghcnStationListFetchedAt(): string | null { return listFetchedAt; }
export function setGhcnStationListForTests(ix: StationIndex | null): void { index = ix; listFetchedAt = ix ? new Date().toISOString() : null; }

/** Boot fetch of the station list: background, memory only, one retry-free attempt per cycle, weekly refresh. A failed
 *  fetch leaves the station rung unavailable and the caller falls to the grid with the rung disclosed. */
export function startGhcnStationList(): void {
  if (listStarted) return;
  listStarted = true;
  listStopped = false;
  const load = async (): Promise<void> => {
    if (listStopped) return;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), STATION_LIST_TIMEOUT_MS);
      timer.unref?.();
      try {
        const res = await fetch(STATION_LIST_URL, { signal: controller.signal });
        if (!res.ok) throw Object.assign(new Error('station list HTTP failure'), { status: res.status });
        const text = await res.text();
        const parsed = parseStationList(text);
        if (parsed.ids.length === 0) throw new Error('station list parsed to nothing');
        index = parsed;
        listFetchedAt = new Date().toISOString();
      } finally { clearTimeout(timer); }
    } catch { /* the station rung stays unavailable; the grid path answers and says so */ }
  };
  void load();
  const every = setInterval(() => { void load(); }, STATION_LIST_REFRESH_MS);
  every.unref?.();
}

export function stopGhcnStationList(): void { listStopped = true; }
export function resetGhcnStationListForTests(): void { index = null; listFetchedAt = null; listStarted = false; listStopped = true; }

/** The station day for a place and date, in the shape the WFV source list validates. Resolution reuses the same
 *  geocoder path the archive uses, so a place binds identically on both rungs; the station query then costs ONE request
 *  for every candidate. Returns null when the index is not loaded or no candidate within the radius reported that day,
 *  which is the caller's signal to fall through to the grid rung with the rung disclosed. */
export async function readStationDay(
  q: { location: string; date: string },
  signal: AbortSignal,
  options: { attemptMs?: number } = {},
): Promise<Record<string, unknown> | null> {
  const ix = index;
  if (!ix) return null;
  const place = await resolveArchiveLocation({ location: q.location, date: q.date } as never, signal);
  const candidates = nearestStations(ix, place.c.latitude, place.c.longitude);
  if (candidates.length === 0) return null;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), options.attemptMs ?? 3000);
  timer.unref?.();
  let raw: string;
  try {
    const res = await fetch(stationDayUrl(candidates.map(c => c.id), q.date), { signal: controller.signal });
    if (!res.ok) throw Object.assign(new Error('station daily HTTP failure'), { status: res.status });
    raw = await res.text();
  } finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  const pick = pickStationDay(raw, candidates, q.date);
  if (!pick) return null;
  return {
    date: q.date, station: pick.id, name: pick.name ?? pick.id,
    tempMaxC: pick.tmax, tempMinC: pick.tmin, precipitationMm: pick.prcp ?? 0,
    latitude: pick.stationLat, longitude: pick.stationLon,
    tracePrecipitation: false, condition: pick.condition ?? undefined,
    method: 'ghcn_daily_station',
    reportingPeriod: 'GHCN-Daily daily summary, the station\'s own reporting day',
    rawBody: raw, sourceUrl: stationDayUrl(candidates.map(c => c.id), q.date),
    attributes: { station_distance_km: String(pick.distanceKm), station_weather_types: pick.weatherTypes.join(','), place_latitude: String(place.c.latitude), place_longitude: String(place.c.longitude), ...pick.attributes },
    resolved_place: (place.geo?.pick?.name ? `${place.geo.pick.name}, ${place.geo.pick.country_code}` : undefined),
  };
}

/** Terms for the NCEI access service: US government public domain, same posture as the other NOAA legs. */
export const GHCN_STATION_APPROVAL: SourceApproval = {
  termsUrl: 'https://www.noaa.gov/disclaimer', checkedAt: '2026-12-17', commercialUse: true, redistribution: true,
};

/** The station rung as a WFV source. It sits AHEAD of the archive grid in the source list: a measured station record
 *  for the day is what the ask is about, and the grid is the fallback that says it is a grid. A day no candidate
 *  reported returns the no-record shape, which defers to the next source rather than answering nulls. */
export const ghcnStationDay: ObservationSource<PastWeatherQuery, DailyArchiveResult> = {
  name: 'NOAA GHCN-Daily station day (nearest reporting station within 30 km)',
  approval: GHCN_STATION_APPROVAL,
  async read(q, signal) {
    const now = new Date().toISOString();
    const noRecord = (outcome: 'no_row' | 'index_unavailable' | 'failed', sourceUrl: string, reason: string) => {
      q.stationOutcome = outcome;
      return { identity: weatherIdentity(q), sourceUrl, rawBody: JSON.stringify({ station_outcome: outcome, reason }),
        observedAt: now, fetchedAt: now, value: { noRecord: true as const, station: 'GHCN0000000', date: q.date } };
    };
    try {
      const v = await readStationDay({ location: q.location, date: q.date }, signal);
      if (!v) {
        // The evidence URL is an https URL of the endpoint this rung owns, because a non-https sourceUrl is rejected by
        // the source runner before its no-record value can be deferred - which would turn an honest "no station had the
        // day" into a 502 instead of the grid fallback.
        const loaded = ghcnStationList() !== null;
        return loaded
          ? noRecord('no_row', GHCN_DAILY_URL, 'no GHCN station within 30 km of the resolved point reported a complete daily summary for this date; this source read nothing usable')
          : noRecord('index_unavailable', STATION_LIST_URL, 'the GHCN station list is not loaded, so the station rung could not be read at all');
      }
      q.stationOutcome = 'ok';
      return { identity: weatherIdentity(q), sourceUrl: String(v.sourceUrl), rawBody: String(v.rawBody),
        observedAt: now, fetchedAt: now, value: v as unknown as DailyArchiveResult };
    } catch (error) {
      // A station service that errors is DEFERRED, not thrown. Thrown, the source runner counts it as a failed source
      // and then refuses to use any deferred no-record - so an NCEI outage plus an all-null grid day became a 502 on a
      // scored route where the honest answer is the grid's no-record. Deferred, the grid's no-record survives and the
      // sentence says the station service could not be read.
      return noRecord('failed', GHCN_DAILY_URL, 'the GHCN station service could not be read: ' + String((error as Error)?.message ?? 'unknown error').slice(0, 200));
    }
  },
};
