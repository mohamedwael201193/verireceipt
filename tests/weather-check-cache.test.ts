// WEATHER_CHECK_TEMPERATURE: a model read is reused for the exact coordinate it was read for, for one minute, so a
// repeat ask does not pay the upstream latency again. The nine-second tail on this intent came from re-fetching the
// Open-Meteo model on every call, with the slow reads clustering just under the 6000 ms model timeout.
//
// What these tests pin, beyond "the cache works":
//   - a repeat inside the TTL does not touch the network;
//   - a repeat outside the TTL does;
//   - two different coordinates NEVER share an entry (a rounded key would serve one grid cell's value under another's);
//   - a FAILED read is never cached (a failure replayed as an answer is a fabricated reading);
//   - a cache hit reports the upstream read time it actually has, and says in the source line that it came from the
//     cache, so the receipt cannot show a fresher fetch than happened.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWeatherCheck, modelCacheKey, modelTemperatureUrl, resetModelCacheForTests } from '../src/handlers/weatherCheck';

const heca = readFileSync(join(__dirname, 'fixtures/weather-check/metar-heca.json'), 'utf8');
const stations = JSON.stringify([{ icaoId: 'HECA', siteType: ['METAR'], lat: 30.133, lon: 31.405, site: 'Cairo Intl' }]);
const modelBody = (temperatureC: number) => JSON.stringify({
  latitude: 30.08307, longitude: 31.238375, utc_offset_seconds: 0,
  current_units: { time: 'unixtime', interval: 'seconds', temperature_2m: '°C' },
  current: { time: 1796658300, interval: 900, temperature_2m: temperatureC },
});

/** Counts only the Open-Meteo model reads, which are the reads the cache governs. */
function stubWithCounter(opts: { model: () => string | 'ERR'; station?: string | 'ERR' }) {
  const calls = { model: 0 };
  vi.stubGlobal('fetch', async (url: unknown) => {
    const u = String(url);
    if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
      return new Response(JSON.stringify({ results: [{ name: 'Cairo', latitude: 30.0626, longitude: 31.2497, country: 'Egypt' }] }), { status: 200 });
    }
    if (u.startsWith('https://api.open-meteo.com/v1/forecast')) {
      calls.model += 1;
      const body = opts.model();
      if (body === 'ERR') return new Response('upstream failed', { status: 500 });
      return new Response(body, { status: 200 });
    }
    if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return new Response(stations, { status: 200 });
    if (u.startsWith('https://aviationweather.gov/api/data/metar')) {
      if (opts.station === 'ERR') return new Response('', { status: 200 });
      return new Response(heca, { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return calls;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-23T00:00:00Z'));
  resetModelCacheForTests();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetModelCacheForTests(); });

describe('a model read is reused for the same coordinate inside one minute', () => {
  it('a repeat inside the TTL does not touch the network and serves the same value', async () => {
    const calls = stubWithCounter({ model: () => modelBody(15.8), station: heca });
    const first = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(first.temperature_c).toBe(15.8);
    expect(calls.model).toBe(1);
    expect(String(first.source)).toContain('fetched');
    expect(String(first.source)).not.toContain('process cache');

    vi.advanceTimersByTime(30_000);
    const second = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(calls.model).toBe(1);
    expect(second.temperature_c).toBe(15.8);
    expect(String(second.source)).toContain('served from a process cache entry');
  });

  it('a repeat past the TTL reads the upstream again', async () => {
    const calls = stubWithCounter({ model: () => modelBody(15.8), station: heca });
    await handleWeatherCheck({ location: 'Cairo' });
    expect(calls.model).toBe(1);
    vi.advanceTimersByTime(61_000);
    const later = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(calls.model).toBe(2);
    expect(String(later.source)).not.toContain('process cache');
  });
});

describe('the cache key is the exact coordinate, never a rounded one', () => {
  it('two coordinates one step apart get two keys and two reads', async () => {
    expect(modelCacheKey(30.0626, 31.2497)).not.toBe(modelCacheKey(30.0627, 31.2497));
    const calls = stubWithCounter({ model: () => modelBody(15.8), station: heca });
    await handleWeatherCheck({ location: '30.0626,31.2497' });
    await handleWeatherCheck({ location: '30.0627,31.2497' });
    expect(calls.model).toBe(2);
  });

  it('the same coordinate twice still hits after the first read', async () => {
    const calls = stubWithCounter({ model: () => modelBody(15.8), station: heca });
    await handleWeatherCheck({ location: '30.0626,31.2497' });
    await handleWeatherCheck({ location: '30.0626,31.2497' });
    expect(calls.model).toBe(1);
  });
});

describe('a failed read is never cached', () => {
  it('a model that did not answer is asked again on the next request rather than replayed', async () => {
    let mode: 'ERR' | 'OK' = 'ERR';
    const calls = stubWithCounter({ model: () => (mode === 'ERR' ? 'ERR' : modelBody(15.8)), station: heca });
    const first = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(first.temperature_source).toBeUndefined();
    expect(calls.model).toBe(1);
    mode = 'OK';
    const second = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(calls.model).toBe(2);
    expect(second.temperature_c).toBe(15.8);
    expect(second.temperature_source).toBe('model');
  });
});

describe('a cache hit reports the read it actually has', () => {
  it('the receipt carries the upstream read time, not the time of the cached answer', async () => {
    stubWithCounter({ model: () => modelBody(15.8), station: heca });
    const first = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    const firstFetched = first.receipt?.fetched_at;
    expect(typeof firstFetched).toBe('string');
    vi.advanceTimersByTime(45_000);
    const second = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    // The cached answer must not present the cache's clock as a fresh fetch.
    expect(second.receipt?.fetched_at).toBe(firstFetched);
    expect(String(second.source)).toContain(firstFetched);
  });
});

// The guard the parent asked for: a cache keyed on coordinates is only sound while the coordinates are the ONLY thing
// that changes the request. If someone later adds a parameter to the model URL - a window, a date, units, a model name -
// and leaves the key as it is, one ask's payload would be served under another ask's parameters, which is the
// rounded-key defect with a different disguise. This test fails at that moment rather than after a scored epoch.
describe('the cached payload varies only with the two coordinates', () => {
  it('the model URL is built from the coordinates plus three compile-time constants, and nothing else', () => {
    const params = new URL(modelTemperatureUrl(30.0626, 31.2497)).searchParams;
    const keys = [...params.keys()].sort();
    expect(keys).toEqual(['current', 'latitude', 'longitude', 'timeformat', 'timezone']);
    // The three that are not the arguments are constants of the request, not something a caller varies.
    expect(params.get('current')).toBe('temperature_2m');
    expect(params.get('timezone')).toBe('GMT');
    expect(params.get('timeformat')).toBe('unixtime');
    expect(params.get('latitude')).toBe('30.0626');
    expect(params.get('longitude')).toBe('31.2497');
  });

  it('two different coordinates differ in the URL and in the key, and in nothing else', () => {
    const a = new URL(modelTemperatureUrl(30.0626, 31.2497)).searchParams;
    const b = new URL(modelTemperatureUrl(48.8566, 2.3522)).searchParams;
    const differing = [...a.keys()].filter((k) => a.get(k) !== b.get(k)).sort();
    expect(differing).toEqual(['latitude', 'longitude']);
    expect(modelCacheKey(30.0626, 31.2497)).not.toBe(modelCacheKey(48.8566, 2.3522));
  });

  it('the key is built from the same two values the URL is built from', () => {
    // Same numbers in, same strings out on both sides: a key built from a differently formatted value would miss its
    // own entry, and a URL built from a different value than the key would serve the wrong cell.
    for (const [lat, lon] of [[30.0626, 31.2497], [-0, 0], [0.1, -179.9999], [51.5, -0.12]]) {
      const params = new URL(modelTemperatureUrl(lat, lon)).searchParams;
      expect(modelCacheKey(lat, lon)).toBe(`${params.get('latitude')},${params.get('longitude')}`);
    }
  });
});
