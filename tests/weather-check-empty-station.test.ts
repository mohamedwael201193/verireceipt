// WEATHER_CHECK_TEMPERATURE: an empty station is an answer, and no single station may eat the ask.
//
// On 768e1df every one of five asks took 9,002-9,003 ms. The log line (req-50, 16:43:57Z) said:
//   reason metar_unreachable, fetch_class timeout, first_fail_class http_other,
//   fail_class_counts {"http_other":2,"timeout":1}, budget_left_at_first_fail le_9000, station_rank_of_first_fail 1
// Two defects, both ours: aviationweather.gov returns 204 with no body for a station that reports nothing and takes
// 4.8-11.2 s to decide that (measured), and we classified the 204 as a fetch failure while handing every attempt the
// WHOLE remaining budget - so the first slow station consumed the ask and every later candidate got zero time.
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const scratch = mkdtempSync('/tmp/weather-empty-tests-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
import { handleWeatherCheck, resetWeatherSourcesForTests } from '../src/handlers/weatherCheck';

const heca = readFileSync(join(__dirname, 'fixtures/weather-check/metar-heca.json'), 'utf8');
const modelBody = JSON.stringify({
  latitude: 30.08307, longitude: 31.238375, utc_offset_seconds: 0,
  current_units: { time: 'unixtime', interval: 'seconds', temperature_2m: '°C' },
  current: { time: 1796658300, interval: 900, temperature_2m: 15.8 },
});
const twoStations = JSON.stringify([
  { icaoId: 'EGRB', lat: 51.5, lon: -0.1, siteType: ['METAR'] },
  { icaoId: 'HECA', lat: 30.133, lon: 31.405, siteType: ['METAR'] },
]);

/** Drive the handler on a fake clock and return the fake time at which it settled, so "under two seconds" is measured
 *  rather than assumed. */
async function settleWithClock<T>(p: Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  const t0 = Date.now();
  let settled = false;
  void p.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 60 && !settled; i++) await vi.advanceTimersByTimeAsync(200);
  const value = await p;
  return { value, elapsedMs: Date.now() - t0 };
}

describe('an empty station is an answer, and one station cannot eat the ask', () => {
  it('the shape that took 9,002 ms answers in under two seconds: nearest station silent, next one reports', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
    resetWeatherSourcesForTests();
    vi.stubGlobal('fetch', (url: unknown) => {
      const u = String(url);
      if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return Promise.resolve(new Response(twoStations, { status: 200 }));
      // A station that takes longer than its share to say nothing: it never answers at all here.
      if (u.includes('ids=EGRB')) return new Promise<Response>(() => {});
      if (u.includes('ids=HECA')) return Promise.resolve(new Response(heca, { status: 200 }));
      if (u.startsWith('https://api.open-meteo.com/')) return Promise.resolve(new Response(modelBody, { status: 200 }));
      throw new Error(`unexpected fetch ${u}`);
    });
    const { value, elapsedMs } = await settleWithClock(handleWeatherCheck({ location: '51.5,-0.12' }));
    // The served value is the model analysis; the station is the disclosed cross-check. What this asserts is the CLOCK
    // and that the walk still reached the reporting station.
    expect(value.temperature_c).toBe(15.8);
    expect(value.station_name).toBe('Cairo Intl, QH, EG');
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('a 204 first and data second: the station that HAS an observation is the cross-check', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
    resetWeatherSourcesForTests();
    vi.stubGlobal('fetch', (url: unknown) => {
      const u = String(url);
      if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return Promise.resolve(new Response(twoStations, { status: 200 }));
      // Exactly what aviationweather.gov returns for a station with no observation: 204, no body.
      if (u.includes('ids=EGRB')) return Promise.resolve(new Response(null, { status: 204 }));
      if (u.includes('ids=HECA')) return Promise.resolve(new Response(heca, { status: 200 }));
      if (u.startsWith('https://api.open-meteo.com/')) return Promise.resolve(new Response(modelBody, { status: 200 }));
      throw new Error(`unexpected fetch ${u}`);
    });
    const { value, elapsedMs } = await settleWithClock(handleWeatherCheck({ location: '51.5,-0.12' }));
    expect(value.temperature_c).toBe(15.8);
    expect(value.station_name).toBe('Cairo Intl, QH, EG');
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('every station returning 204 is NO USABLE STATION, not an unreachable source, and never http_other', async () => {
    // This is the assertion that would have caught the original defect: with the 204 classified as a fetch failure the
    // refusal changes SHAPE (metar_unreachable / WEATHER_SOURCES_UNAVAILABLE) and http_other appears in the counts. An
    // empty observation is not a broken source, and the refusal has to say which one happened.
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
    resetWeatherSourcesForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', (url: unknown) => {
      const u = String(url);
      if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return Promise.resolve(new Response(twoStations, { status: 200 }));
      if (u.startsWith('https://aviationweather.gov/api/data/metar')) return Promise.resolve(new Response(null, { status: 204 }));
      if (u.startsWith('https://api.open-meteo.com/')) return Promise.reject(new Error('model outage'));
      throw new Error(`unexpected fetch ${u}`);
    });
    const { value, elapsedMs } = await settleWithClock(handleWeatherCheck({ location: '51.5,-0.12' }));
    expect(value.reason_code).toBe('NO_USABLE_OBSERVATION');
    expect(value.temperature_c).toBeNull();
    expect(elapsedMs).toBeLessThan(2000);
    const rows = warn.mock.calls.map((c) => String(c[0])).filter((r) => r.includes('weather_check_failed'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const parsed = JSON.parse(row) as { fail_class_counts?: Record<string, number>; reason?: string };
      expect(Object.keys(parsed.fail_class_counts ?? {})).not.toContain('http_other');
      expect(parsed.reason).not.toBe('metar_unreachable');
    }
  });

  it('a genuinely unreachable source still refuses, and the refusal stays reachable', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
    resetWeatherSourcesForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', (url: unknown) => {
      const u = String(url);
      if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return Promise.resolve(new Response(twoStations, { status: 200 }));
      if (u.startsWith('https://aviationweather.gov/api/data/metar')) return new Promise<Response>(() => {});
      // The model leg fails too, so the refusal is the only honest outcome left.
      if (u.startsWith('https://api.open-meteo.com/')) return Promise.reject(new Error('model outage'));
      throw new Error(`unexpected fetch ${u}`);
    });
    const { value, elapsedMs } = await settleWithClock(handleWeatherCheck({ location: '51.5,-0.12' }));
    expect(value.reason_code).toBe('WEATHER_SOURCES_UNAVAILABLE');
    expect(value.temperature_c).toBeNull();
    expect(value.verdict).toBe('unverified');
    // Bounded by the shares rather than by the whole 9 s budget: every station times out, so the walk ends early
    // instead of paying the full deadline on the first one.
    expect(elapsedMs).toBeLessThan(9000);
    const rows = warn.mock.calls.map((c) => String(c[0])).filter((r) => r.includes('weather_check_failed'));
    const parsed = rows.map((r) => JSON.parse(r) as { station_attempt_budget_ms?: number | null });
    expect(parsed.some((p) => typeof p.station_attempt_budget_ms === 'number')).toBe(true);
  });
});
