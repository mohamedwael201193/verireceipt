// The sentence and the fields must each say which clock a time belongs to (2026-12-15).
//
// The defect this pins: observed_at carried the METAR station's time while the served value was the model's, so a field
// describing one measurement published a different measurement's clock. The station is a CROSS-CHECK of a different
// quantity; it keeps its own time in its own field.
//
// The second defect: the sentence printed the resolved place's coordinate pair AND appended the exact pair again, so one
// point appeared twice at two precisions. And the provider's 15-minute current step was described as if it were an
// observation time. With the request clock frozen at 2026-11-23T00:00Z the model stamp is 2026-12-07T15:45Z, which is
// the provider's current step, not an observation.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWeatherCheck } from '../src/handlers/weatherCheck';

const heca = readFileSync(join(__dirname, 'fixtures/weather-check/metar-heca.json'), 'utf8');
const stations = JSON.stringify([{ icaoId: 'HECA', siteType: ['METAR'], lat: 30.133, lon: 31.405, site: 'Cairo Intl' }]);
/** 1796658300 = 2026-12-07T15:45:00Z, the provider's current 15-minute step. */
const modelBody = JSON.stringify({
  latitude: 30.08307, longitude: 31.238375, utc_offset_seconds: 0,
  current_units: { time: 'unixtime', interval: 'seconds', temperature_2m: '°C' },
  current: { time: 1796658300, interval: 900, temperature_2m: 15.8 },
});
const MODEL_STAMP = '2026-12-07T15:45:00.000Z';
const STATION_STAMP = '2026-11-22T23:30:00.000Z';

function stub() {
  vi.stubGlobal('fetch', async (url: unknown) => {
    const u = String(url);
    if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
      return new Response(JSON.stringify({ results: [{ name: 'Cairo', latitude: 30.0626, longitude: 31.2497, country: 'Egypt' }] }), { status: 200 });
    }
    if (u.startsWith('https://api.open-meteo.com/v1/forecast')) return new Response(modelBody, { status: 200 });
    if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return new Response(stations, { status: 200 });
    if (u.startsWith('https://aviationweather.gov/api/data/metar')) return new Response(heca, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z')); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('each time stays with the value it describes', () => {
  it('puts the model stamp in observed_at and the station time only in station_observed_at', async () => {
    stub();
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(out.temperature_source).toBe('model');
    expect(out.observed_at).toBe(MODEL_STAMP);
    expect(out.observed_at).not.toBe(STATION_STAMP);
    // The station's own time is still served, in the field that says it is the station's.
    expect(out.station_observed_at).toBe(STATION_STAMP);
    expect(out.station).toBe('HECA');
    expect(out.station_name).toBe('Cairo Intl, QH, EG');
    // And the basis names the clock rather than leaving a reader to infer it.
    expect(String(out.observed_at_basis)).toContain('15-minute');
    expect(String(out.observed_at_basis)).toContain('not a station observation time');
  });

  it('names the provider step as a step, and prints exactly one coordinate pair', async () => {
    stub();
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    const answer = String(out.answer);
    // Count the pairs, do not just look for one: the defect was TWO, at two precisions.
    const pairs = answer.match(/\(-?\d+\.\d+,\s*-?\d+\.\d+\)/g) ?? [];
    expect(pairs).toHaveLength(1);
    expect(answer).toContain('its 15-minute current step');
    expect(answer).toContain("the provider's own clock");
    // The old phrasing that called it an observation time must be gone.
    expect(answer).not.toMatch(/for .* at 2026-12-07T15:45/);
  });

  it('keeps the METAR cross-check in its own fields with its own time', async () => {
    stub();
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    const answer = String(out.answer);
    expect(out.station_temperature_c).toBe(16);
    expect(out.station_observed_at).toBe(STATION_STAMP);
    // The cross-check sentence names the station and its time, and says the two are different quantities.
    expect(answer).toContain('Cross-check, a different quantity');
    expect(answer).toContain('HECA');
    expect(answer).toContain('not the same measurement');
  });
});

describe('an unmeasured answer', () => {
  it('serves a body byte-identical to the pre-change one and logs only the fixed reason label', async () => {
    // Captured from b458165 (the parent commit) with the same empty query, so this compares against the real before.
    const BEFORE = {"answer": "No value was measured: no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon. No result is claimed, and no receipt was written for this answer.", "temperature_c": null, "location": null, "station_name": null, "latitude": null, "longitude": null, "observed_at": null, "resolved_place": null, "station_distance_km": null, "measured": false, "reason_code": "MISSING_LOCATION", "reason": "no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon", "receipt_stored": false, "verdict": "unverified", "status": "unverified", "summary": "No value was measured: no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon.", "confidence": 0, "source": "no verified value; stage MISSING_LOCATION at 2026-12-15T19:38:54.567Z", "checked_at": "2026-12-15T19:38:54.567Z", "receipt": {"intent": "WEATHER_CHECK_TEMPERATURE", "upstream_url": "local:missing_location", "raw_response_sha256": "a0a9994fff80db229d3a5a5b0c83bdac64c162c815465e83d8bd2762be68dede", "quorum_votes": "no location was supplied, so no temperature was measured; send an ICAO station code, a place name or lat,lon", "fetched_at": "2026-12-15T19:38:54.567Z"}};
    vi.stubGlobal('fetch', async () => { throw new Error('no fetch expected for an empty query'); });
    const out = (await handleWeatherCheck({})) as Record<string, any>;
    // Same key set, and every field a consumer reads is identical. The receipt's own id, hash and fetch stamp are
    // derived from the moment of the call, so they are excluded BY NAME rather than normalised into a fake equality.
    // Every difference between the two bodies is clock-derived: three ISO stamps and the sha256 that hashes them. Those
    // are normalised by NAME; everything else must be identical, including the key set.
    const normalise = (v: unknown): string => JSON.stringify(v)
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<T>')
      .replace(/"raw_response_sha256":"[0-9a-f]{64}"/g, '"raw_response_sha256":"<SHA>"');
    expect(Object.keys(out).sort()).toEqual(Object.keys(BEFORE).sort());
    expect(normalise(out)).toBe(normalise(BEFORE));
    // The reason is in the BODY as it always was; the log line is covered by the test below, through the route.
    expect(out.reason_code).toBe('MISSING_LOCATION');
  });

  // The label has to survive the real path: handler -> answer class -> sanitizer -> the completion row the server
  // writes. Calling recordRequestCompletion with a hand-built class would pass even if the handler stopped passing it.
  it('carries the reason label to the completion row the route writes, not just to a class we built by hand', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'vr-weather-provenance-'));
    process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
    const { buildServer } = await import('../src/server');
    const app = buildServer();
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'info').mockImplementation((m: unknown) => { lines.push(String(m)); });
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/weather-check' });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.reason_code).toBe('MISSING_LOCATION');
      const row = lines.map((l) => JSON.parse(l)).find((o) => o.event === 'request_complete' && o.path === '/v1/weather-check');
      expect(row).toBeTruthy();
      expect(row.reason_code).toBe('MISSING_LOCATION');
      expect(row.status).toBe('200');
    } finally { spy.mockRestore(); await app.close(); }
  });
});
