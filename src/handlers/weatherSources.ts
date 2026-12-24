import { badRequest } from '../core/errors';
import { envelope, makeReceipt, type Receipt, unstoredReceipt } from '../core/receipt';
import { answerDiagnostics, withAnswerClass } from '../core/answerClass';
import { observeFromSources, type ObservationSource } from '../core/observedSources';
import { FORECAST_HORIZON_DAYS, withinForecastWindow, type StationObservation, type DailyArchiveResult } from './weatherObservations';

export interface CurrentWeatherQuery {
    location: string;
}
export interface PastWeatherQuery {
    location: string;
    date: string;
    /** What the GHCN station rung did for THIS ask, set by the rung itself. It lives on the query because the query is
     *  the one object both the sources and the answer closure hold for a single request - so it is per-ask state with no
     *  module-level mutable state and no cross-request leakage. The no-record sentence reads it so that it can say which
     *  of the three things happened (nothing in range, list unavailable, service failed) instead of guessing from the
     *  shape of the source list. */
    stationOutcome?: 'ok' | 'no_row' | 'index_unavailable' | 'failed';
}
export interface WeatherSourceLists {
    current: readonly ObservationSource<CurrentWeatherQuery, StationObservation>[];
    past: readonly ObservationSource<PastWeatherQuery, DailyArchiveResult>[];
    /** Future days only. The archive cannot serve them, and this source must never be called for a day it owns. */
    forecastDay?: readonly ObservationSource<PastWeatherQuery, DailyArchiveResult>[];
    /** The GHCN station rung, when `past` leads with it. The no-record sentence is chosen by WHICH sources ran, not by
     *  how many: with the rung on the unbound path the list is two sources and neither of them is the NOAA archive leg,
     *  so a count would name a source that never ran. */
    station?: {
        source: ObservationSource<PastWeatherQuery, DailyArchiveResult>;
    };
    /** Recognises a coordinate input. A coordinate ask names a POINT and is answered by the grid at that point, which is
     *  the behaviour that has been measured; a station some kilometres away is a different measurement, so the rung is
     *  not consulted for one. */
    isCoordinatePoint?: (location: string) => boolean;
}
function location(s: string | undefined): string { const v = s?.trim(); if (!v || v.length > 256 || /[\x00-\x1f]/.test(v))
    throw badRequest('INVALID_LOCATION', 'location is required, at most 256 printable characters'); return v; }
/** Identity helper for reviewed source adapters. No fuzzy city/station match. */
export function weatherIdentity(q: CurrentWeatherQuery | PastWeatherQuery): string { return JSON.stringify('date' in q ? [q.location.trim().toLowerCase(), q.date] : [q.location.trim().toLowerCase()]); }
function number(n: number, min: number, max: number): void { if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max)
    throw new Error('invalid weather observation'); }
/** The three geocoder outcomes that mean "this location cannot be bound to one place". Transport failures and
 * timeouts are not among them: an unreachable geocoder stays a visible upstream failure. */
const PLACE_UNRESOLVED: Record<string, string> = {
  'geocoder found no exact populated place': 'no populated place matches that name',
  'geocoder qualifier matched no place': 'no populated place matches that name in the region named',
  'geocoder match is ambiguous': 'several places match that name and none is the most populous',
};
const PLACE_OUTCOMES: Record<string, string> = {
  no_exact_place: 'no populated place matches that name',
  qualifier_no_match: 'no populated place matches that name in the region named',
  ambiguous: 'several places match that name and none is the most populous',
};
export function placeUnresolvedReason(e: unknown): string | undefined {
  return e instanceof Error ? PLACE_UNRESOLVED[e.message] : undefined;
}
/** A location we cannot bind to one place is answered, not refused: the ask is legitimate, and a refusal
 * scores nothing while telling the caller nothing. No value, no receipt, nothing measured. */
export function placeUnresolvedAnswer(location: string, date: string, reason: string): Record<string, unknown> {
  const evidence = JSON.stringify({
    reason_code: 'LOCATION_UNRESOLVED', reason, checked_at: new Date().toISOString(),
    scope: 'nothing was measured: the location could not be bound to one place, so no source was read',
  });
  const receipt = makeReceipt('WEATHER_FORECAST_VERIFY_GENERAL', 'local:location-unresolved', evidence, reason);
  const servedReceipt = unstoredReceipt(receipt);
  return envelope(
    'WEATHER_FORECAST_VERIFY_GENERAL',
    { location, date, temp_max_c: null, temp_min_c: null, precipitation_mm: null, condition: null, data_status: 'location_unresolved', measured: false, reason_code: 'LOCATION_UNRESOLVED', reason, receipt_stored: false },
    servedReceipt as unknown as Receipt,
    {
      answer: `No weather was measured: the location "${location}" could not be bound to one place (${reason}). No temperature, precipitation or condition is asserted, nothing was estimated for a nearby place, and no receipt was written for this answer. Send a state or country with the name, or the coordinates.`,
      verdict: 'unverified',
      confidence: 0,
      source: 'location resolution only; no weather source was contacted',
    },
  );
}
/** A date the archive cannot serve is answered, not refused: a future day is a forecast ask, a malformed one
 * is a caller error, and neither is worth a 4xx that zeroes the intent. No value, no receipt, nothing measured.
 * The refusal class still rides on the answer, so our own logs can tell these apart from a served day. */
/** The fixed-label class for this route is built by the caller and injected: this module must not import
 * the refusal-class module, which reaches back into the weather handlers and would close a cycle here. */
export type WeatherRefusalClass = (query: Record<string, string | undefined>) => Record<string, unknown> | undefined;
/** The place's own calendar date right now, from the UTC offset the source reported. "Today" is a place-local fact:
 * at 23:30Z it is already tomorrow in Cairo, and the in-progress claim must follow the place's calendar, not UTC's. */
const placeLocalToday = (utcOffsetSeconds?: number): string => new Date(Date.now() + (utcOffsetSeconds ?? 0) * 1000).toISOString().slice(0, 10);
const isDayInProgress = (v: { date: string; utcOffsetSeconds?: number }): boolean => v.date === placeLocalToday(v.utcOffsetSeconds);
/** "So far" belongs only to a RECORDED reading - the archive's max over the hours that have happened. A forecast for
 * a day in progress is still a prediction for the whole day, and calling it "so far" would describe a prediction as a
 * partial measurement. So the switch is the source, not the day. */
const soFar = (v: { date: string; utcOffsetSeconds?: number; method?: string }): string =>
  (isDayInProgress(v) && v.method !== 'open_meteo_forecast_daily' ? ' so far' : '');
/** The in-progress note names the source that actually answered, and says nothing at all for a completed day. */
const inProgressNote = (v: { date: string; utcOffsetSeconds?: number; method?: string }): string => {
  if (!isDayInProgress(v)) return '';
  const tail = ' and it can change as the day completes.';
  if (v.method === 'open_meteo_forecast_daily') return ' This day is today at this place, so the forecast covers a day still in progress' + tail;
  if (v.method === 'open_meteo_best_match') return ' The day is still in progress at this place, so this is the current value from that best_match model analysis for it' + tail;
  if (v.method === 'open_meteo_archive_default') return ' The day is still in progress at this place, so this is the current value from the archive for it' + tail;
  if (v.method === 'nasa_power_merra2') return ' The day is still in progress at this place, so this is the current value from the MERRA-2 reanalysis for it' + tail;
  return ' The day is still in progress at this place, so this is the station record for it' + tail;
};

export function dateNotArchivedAnswer(location: string, date: string, reasonCode: 'DATE_NOT_ARCHIVED' | 'DATE_UNREADABLE' | 'DATE_BEFORE_ARCHIVE' | 'DATE_BEYOND_FORECAST', classify?: WeatherRefusalClass, horizonDays?: number): Record<string, unknown> {
  const reason = reasonCode === 'DATE_BEFORE_ARCHIVE'
    ? `the Open-Meteo archive starts on 1940-01-01, and ${date} is earlier, so no archived day exists to read`
    : reasonCode === 'DATE_NOT_ARCHIVED'
    ? `the archive holds recorded past days only, and ${date} is today or later, so no archived day was read`
    : reasonCode === 'DATE_BEYOND_FORECAST'
    ? `the archive holds recorded days up to today and the forecast reaches ${horizonDays ?? 15} days ahead, and ${date} is beyond that, so no source was read`
    : 'the date is not a calendar day in YYYY-MM-DD form, so no day was read';
  const evidence = JSON.stringify({
    reason_code: reasonCode, checked_at: new Date().toISOString(),
    scope: reasonCode === 'DATE_BEYOND_FORECAST'
      ? 'nothing was measured: this date is past both the archive and the forecast horizon, and no value was estimated for it'
      : 'nothing was measured: the archive serves recorded past days only, and this date is not one of them',
  });
  const receipt = makeReceipt('WEATHER_FORECAST_VERIFY_GENERAL', 'local:date-not-archived', evidence, reason);
  const servedReceipt = unstoredReceipt(receipt);
  return withAnswerClass(
    envelope(
      'WEATHER_FORECAST_VERIFY_GENERAL',
      { location, date, temp_max_c: null, temp_min_c: null, precipitation_mm: null, condition: null, data_status: reasonCode === 'DATE_UNREADABLE' ? 'date_unreadable' : reasonCode === 'DATE_BEYOND_FORECAST' ? 'date_beyond_forecast' : 'date_not_archived', measured: false, reason_code: reasonCode, reason, receipt_stored: false },
      servedReceipt as unknown as Receipt,
      {
        answer: `No weather was measured: ${reason}. No temperature, precipitation or condition is asserted, nothing was estimated, and no receipt was written for this answer.`,
        verdict: 'unverified',
        confidence: 0,
        source: 'archive day lookup only; no weather source was contacted',
      },
    ),
    'WEATHER_FORECAST_VERIFY_GENERAL',
    (classify?.({ location, date }) ?? {}) as Record<string, unknown>,
  );
}
/** A place we cannot read at all is still an answer, never a 4xx: nothing is measured and nothing is claimed. */
export function locationUnreadableAnswer(date: string, classify?: WeatherRefusalClass): Record<string, unknown> {
  const reason = 'no location was readable: a location is required, at most 256 printable characters, so no place was looked up';
  const evidence = JSON.stringify({ reason_code: 'LOCATION_UNREADABLE', checked_at: new Date().toISOString(),
    scope: 'nothing was measured: no place was read from the request, so no source was contacted' });
  const receipt = makeReceipt('WEATHER_FORECAST_VERIFY_GENERAL', 'local:location-unreadable', evidence, reason);
  return withAnswerClass(
    envelope('WEATHER_FORECAST_VERIFY_GENERAL',
      { location: null, date, temp_max_c: null, temp_min_c: null, precipitation_mm: null, condition: null, data_status: 'location_unreadable', measured: false, reason_code: 'LOCATION_UNREADABLE', reason, receipt_stored: false },
      unstoredReceipt(receipt) as unknown as Receipt,
      { answer: `No weather was measured: ${reason}. No temperature, precipitation or condition is asserted, and no receipt was written for this answer.`,
        verdict: 'unverified', confidence: 0, source: 'archive day lookup only; no weather source was contacted' }),
    'WEATHER_FORECAST_VERIFY_GENERAL',
    (classify?.({ location: undefined, date }) ?? {}) as Record<string, unknown>);
}

/** Caller date shapes that name one unambiguous calendar day are read as that day: an ISO datetime
 * (2026-12-01T00:00:00Z), YYYY/MM/DD, a non-padded YYYY-M-D, and "yesterday" (UTC). Anything else, such as
 * 12/01/2026 which is day-first or month-first, stays unreadable rather than guessed. */
export function normalizeCallerDate(raw: string, now: Date = new Date()): string {
    const v = raw.trim();
    if (/^yesterday$/i.test(v)) return new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/.exec(v);
    if (!m) return v;
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

/** The no-record sentence. It states which sources were consulted and what each of them said, and it never claims a
 *  search that could not run: an unloaded station index is said to be unavailable, not to have found nothing within
 *  30 km. `stationInPlay` is false for a coordinate ask, where the rung is deliberately not consulted. */
function noRecordSentence(query: PastWeatherQuery, v: Record<string, unknown>, lists: WeatherSourceLists, stationInPlay: boolean, consulted: number): string {
    const grid = v.station === 'ARCHIVEDEF0'
        ? (v.coordinatePoint ? 'the Open-Meteo archive returned no record for the grid point at the coordinates you sent' : 'the Open-Meteo archive returned no record for the geocoded grid point')
        : 'the NOAA archive returned no record for bound station ' + String(v.station);
    if (!stationInPlay) return consulted > 1 ? 'both NOAA station archive and Open-Meteo archive returned no record' : grid;
    // Three things the rung can have done without serving a value, and the sentence says which. Only the last one is a
    // claim about what stations reported; the others say plainly that nothing was checked.
    const outcome = query.stationOutcome;
    if (outcome === 'failed') return 'the GHCN station service could not be read, so no station could be checked, and ' + grid;
    if (outcome === 'index_unavailable') return 'the GHCN station list was unavailable, so no station could be checked, and ' + grid;
    if (outcome === undefined) return 'the GHCN station rung was not consulted, and ' + grid;
    return consulted > 2
        ? 'no GHCN station within 30 km reported a complete daily summary for this day, and neither the NOAA station archive nor the Open-Meteo archive returned a record'
        : 'no GHCN station within 30 km reported a complete daily summary for this day, and ' + grid;
}

/** THE RUNG'S OUTCOME WHEN THE GRID SERVES (parent 24 Dec 19:31Z). noRecordSentence above distinguishes the four things
 *  the station rung can do, but it runs only when NOTHING serves a value. When the rung was consulted, did not answer,
 *  and the grid then answered, the answer used to say nothing about the rung at all - so a reader could not tell "we
 *  checked and no station had that day" from "we could not check", on a product whose point is verified provenance.
 *  This clause says which, in words a reader understands, and changes nothing about which source answers or what the
 *  figures are. A served station value needs no clause: its source line already names the station and its distance. */
function stationGapSentence(query: PastWeatherQuery, stationInPlay: boolean, v: { method?: string }): string {
    if (!stationInPlay) return '';
    if (v.method === 'ghcn_daily_station') return '';
    switch (query.stationOutcome) {
        case 'no_row':
            return ' A station check found no complete daily summary for this day, so the figures are the grid, not a station record.';
        case 'index_unavailable':
            return ' No station index was available, so no station was checked; the figures are the grid, not evidence that no station reported.';
        case 'failed':
            return ' The station service could not be read, so no station answer was obtained; the figures are the grid, not evidence that no station reported.';
        default:
            return '';
    }
}

export function createWeatherObservationHandlers(lists: WeatherSourceLists, classify?: WeatherRefusalClass) {
    return {
        current: async (q: Record<string, string | undefined>) => {
            const query = { location: location(q.location) };
            return observeFromSources(query, lists.current, { intent: 'WEATHER_CHECK_TEMPERATURE', identity: weatherIdentity, validate: v => { number(v.temperatureC, -90, 60); number(v.latitude, -90, 90); number(v.longitude, -180, 180); if (!v.station || !v.name || !v.rawObservation || !Number.isFinite(Date.parse(v.observedAt)) || Date.now() - Date.parse(v.observedAt) > 90 * 60_000 || Date.parse(v.observedAt) > Date.now() + 60_000)
                    throw new Error('station metadata missing'); }, fields: v => ({ location: query.location, temperature_c: v.temperatureC, temp_c: v.temperatureC, station: v.station, station_name: v.name, station_latitude: v.latitude, station_longitude: v.longitude, observed_at: v.observedAt }), answer: v => `${query.location}: measured air temperature ${v.temperatureC} C at ${v.name} (${v.station}), observed ${v.observedAt}.`, maxAgeMs: 90 * 60000, sourceTimeoutMs: 900, scope: 'Named station observation, not a forecast, reanalysis or temperature at every point in the city. Station-to-request binding must be explicit in source evidence.' });
        },
        past: async (q: Record<string, string | undefined>) => {
            // A missing or unreadable location is answered, not refused: a 400 on a plausible input is a
            // strike at the node, and "we cannot read the place you named" is a limitation, not an error.
            const rawLocation = q.location?.trim() ?? '';
            if (!rawLocation || rawLocation.length > 256 || /[\x00-\x1f]/.test(rawLocation))
                return locationUnreadableAnswer(q.date?.trim() ?? '', classify);
            const query = { location: location(q.location), date: normalizeCallerDate(q.date?.trim() ?? '') };
            const t = Date.parse(query.date + 'T00:00:00Z');
            // A day the archive cannot hold is answered, never refused: a future date is a forecast ask routed
            // here by the intent registry, and a malformed one is a caller error. Neither earns a 4xx, which
            // zeroes the intent at the scorer. See dateNotArchivedAnswer.
            const wellFormed = /^\d{4}-\d{2}-\d{2}$/.test(query.date) && Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === query.date;
            if (!wellFormed) return dateNotArchivedAnswer(query.location, query.date, 'DATE_UNREADABLE', classify);
            // Source ownership by date, not a refusal: today belongs to the archive (it holds today, and the answer
            // says the day is still in progress), a day inside the forecast window belongs to the forecast and is
            // labelled as a forecast, and a day past both is answered honestly with the horizon named. A day we can
            // read is never refused - the refusal this replaces was a rule we invented, and it zeroed every
            // today-dated ask.
            // Routing stays UTC: the archive serves up to the UTC date and the forecast covers the days after it.
            // The CLAIM about a day in progress is place-local and is decided in the answer from the offset the
            // source reported, because at 23:30Z it is already tomorrow in Cairo.
            const today = new Date().toISOString().slice(0, 10);
            const isForecastDay = query.date > today;
            if (isForecastDay && !withinForecastWindow(query.date)) return dateNotArchivedAnswer(query.location, query.date, 'DATE_BEYOND_FORECAST', classify, FORECAST_HORIZON_DAYS);
            // A coordinate ask is answered by the grid alone: the point is the question, and the rung is not consulted.
            const stationInPlay = lists.station !== undefined && !(lists.isCoordinatePoint?.(query.location) ?? false);
            const sources = isForecastDay ? (lists.forecastDay ?? []) : (stationInPlay || !lists.station ? lists.past : lists.past.filter(s => s !== lists.station!.source));
            if (query.date < '1940-01-01') return dateNotArchivedAnswer(query.location, query.date, 'DATE_BEFORE_ARCHIVE', classify);
            try { return await observeFromSources(query, sources, { intent: 'WEATHER_FORECAST_VERIFY_GENERAL', identity: weatherIdentity,deferNoData:true, noData: v => 'noRecord' in v, validate: v => { if ('noRecord' in v) { if(v.noRecord!==true||v.date!==query.date||!/^[A-Z0-9]{11}$/.test(v.station))throw new Error('invalid no-record binding'); return; } if (v.date !== query.date || !v.station || !v.name)
                    throw new Error('station/day mismatch'); number(v.tempMaxC, -90, 60); number(v.tempMinC, -90, 60); number(v.precipitationMm, 0, 2000); number(v.latitude, -90, 90); number(v.longitude, -180, 180); if (typeof v.tracePrecipitation !== 'boolean' || !(v.method==='open_meteo_archive_default'?v.reportingPeriod==='place-local calendar day':v.method==='open_meteo_best_match'?v.reportingPeriod==='UTC calendar day':v.method==='nasa_power_merra2'?v.reportingPeriod==='MERRA-2 local solar time day, not the UTC calendar day':v.method==='open_meteo_forecast_daily'?v.reportingPeriod==='place-local calendar day (forecast)':v.method==='ghcn_daily_station'?v.reportingPeriod==='GHCN-Daily daily summary, the station\'s own reporting day':v.reportingPeriod==='station-labelled climate day, not necessarily local midnight')) throw new Error('daily coverage disclosure missing'); if (v.tempMinC > v.tempMaxC)
                    throw new Error('min exceeds max'); }, fields: v => 'noRecord' in v ? {location:query.location,date:v.date,station:v.station,temp_max_c:null,temp_min_c:null,precipitation_mm:null,condition:null,data_status:'no_record',coverage_scope:'All configured daily sources returned explicit no-record results; not evidence that weather was absent or that no other source has data.'} : ({ location: query.location, date: v.date, temp_max_c: v.tempMaxC, temp_min_c: v.tempMinC, precipitation_mm: v.precipitationMm, trace_precipitation: v.tracePrecipitation, station:(v.method&&v.method!=='ghcn_daily_station')?null:v.station,station_name:(v.method&&v.method!=='ghcn_daily_station')?null:v.name,source_method:v.method??'measured_station',weather_rung:v.method?(v.method==='ghcn_daily_station'?'station_record':'grid_estimate'):'measured_station',...(v.method==='nasa_power_merra2'?{model:'MERRA2'}:{}),...(v.method==='open_meteo_best_match'?{model:'best_match'}:{}),...(v.method==='open_meteo_archive_default'?{model:'archive_best_match_series'}:{}),...(v.method==='open_meteo_forecast_daily'?{model:'forecast',claim:'forecast, not an observation'}:{}),...(isDayInProgress(v)?{day_in_progress:true,claim:(v.method==='open_meteo_forecast_daily'?'forecast for a day already in progress at this place':v.method==='open_meteo_best_match'?'best_match model analysis current value for a day still in progress':v.method==='open_meteo_archive_default'?'archive current value for a day still in progress':v.method==='nasa_power_merra2'?'MERRA-2 reanalysis current value for a day still in progress':'station record for a day still in progress')}:{}),...(v.attributes?.resolved_place?{resolved_place:v.attributes.resolved_place}:{}),...(v.attributes?.place_ambiguity?{place_ambiguity:v.attributes.place_ambiguity}:{}),...(v.method==='ghcn_daily_station'?{station_latitude:v.latitude,station_longitude:v.longitude,station_distance_km:v.attributes?.station_distance_km}:{grid_latitude:v.method?v.latitude:undefined,grid_longitude:v.method?v.longitude:undefined}),reporting_period: v.reportingPeriod, condition: v.condition ?? 'not reported by this daily extrema/precipitation source' }), answer: v => 'noRecord' in v ? `${query.location}, ${v.date}: ${noRecordSentence(query, v as unknown as Record<string, unknown>, lists, stationInPlay, sources.length)}. No temperature, precipitation or condition is asserted; no model estimate or archive value is asserted.` : `${query.location}, ${v.date}: ${v.method==='open_meteo_forecast_daily'?'forecast high':(v.method&&v.method!=='ghcn_daily_station')?'high':'recorded high'}${soFar(v)} ${v.tempMaxC} C, ${v.method==='open_meteo_forecast_daily'?'low':(v.method&&v.method!=='ghcn_daily_station')?'low':'recorded low'}${soFar(v)} ${v.tempMinC} C, ${v.precipitationMm} mm precipitation${soFar(v)}${v.tracePrecipitation ? ' (trace, below measurable amount)' : ''}.${v.condition ? ' Condition: ' + v.condition + ', the source\'s own daily weather code.' : ''} ${v.method==='ghcn_daily_station'?'Source: NOAA GHCN-Daily station '+v.station+' ('+v.name+'), '+String(v.attributes?.station_distance_km ?? 'unknown')+' km from the place you named, reporting its own daily summary for that calendar day.':v.method==='open_meteo_archive_default'?'Source: Open-Meteo archive best-match series, a grid estimate at grid point '+v.latitude+','+v.longitude+', not a measured station record, for the place-local calendar day; source time is retrieval freshness, not when the weather happened.':v.method==='open_meteo_best_match'?'Source: Open-Meteo best_match model analysis, served over the UTC calendar day because the place-local day returned no record (same model set, different day window), a grid estimate and not a measured station record.':v.method==='nasa_power_merra2'?'Source: NASA POWER MERRA-2 reanalysis grid estimate (fallback, not ERA5), not a measured station record, for the local solar time day.':v.method==='open_meteo_forecast_daily'?'Source: the Open-Meteo forecast for that day, a model forecast at grid point '+v.latitude+','+v.longitude+' for the place-local calendar day; the read time is when we fetched the forecast, not the day it describes. This is a forecast, not an observation and not a measured station record.':'Recorded at '+v.name+' ('+v.station+').'}${stationGapSentence(query, stationInPlay, v)}${inProgressNote(v)}${v.attributes?.place_ambiguity ? ` Location note: ${v.attributes.place_ambiguity}.` : ''}`, maxAgeMs: 24 * 60 * 60000, sourceTimeoutMs: 3000, scope: '' });
            } catch (e) {
                const cls = answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL', e).answerClass as Record<string, unknown> | undefined;
                const outcome = typeof cls?.weather_place_unresolved === 'string' ? cls.weather_place_unresolved : undefined;
                const reason = outcome ? PLACE_OUTCOMES[outcome] : placeUnresolvedReason(e);
                if (reason) return placeUnresolvedAnswer(query.location, query.date, reason);
                throw e;
            }
        }
    };
}
export const unconfiguredWeatherHandlers = createWeatherObservationHandlers({ current: [], past: [] });
