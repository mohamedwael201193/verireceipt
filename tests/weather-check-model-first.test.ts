// WEATHER_CHECK_TEMPERATURE: the served value is the model's decimal temperature for the location and time, with the
// METAR station reading kept as a disclosed cross-check. Three paths: the model answers, the model fails and the station
// serves with its fallback named, and neither answers so the refusal stands.
//
// Before this change the intent served a whole-degree station reading, which cannot meet the contract's 20 bps tolerance
// on a value near 15 degrees; live on 7542c69, location=Cairo answered temperature_c 15 from HECA.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWeatherCheck, modelTemperatureUrl, parseModelTemperature, resetModelCacheForTests } from '../src/handlers/weatherCheck';

const heca = readFileSync(join(__dirname, 'fixtures/weather-check/metar-heca.json'), 'utf8');
const stations = JSON.stringify([{ icaoId: 'HECA', siteType: ['METAR'], lat: 30.133, lon: 31.405, site: 'Cairo Intl' }]);
const modelBody = JSON.stringify({
  latitude: 30.08307, longitude: 31.238375, utc_offset_seconds: 0,
  current_units: { time: 'unixtime', interval: 'seconds', temperature_2m: '°C' },
  current: { time: 1796658300, interval: 900, temperature_2m: 15.8 },
});

function stubModel(opts: { model: string | 'ERR'; station: string | 'ERR' }) {
  vi.stubGlobal('fetch', async (url: unknown) => {
    const u = String(url);
    if (u.startsWith('https://geocoding-api.open-meteo.com/')) {
      return new Response(JSON.stringify({ results: [{ name: 'Cairo', latitude: 30.0626, longitude: 31.2497, country: 'Egypt' }] }), { status: 200 });
    }
    if (u.startsWith('https://api.open-meteo.com/v1/forecast')) {
      if (opts.model === 'ERR') return new Response('upstream failed', { status: 500 });
      return new Response(opts.model, { status: 200 });
    }
    if (u.startsWith('https://aviationweather.gov/api/data/stationinfo')) return new Response(stations, { status: 200 });
    if (u.startsWith('https://aviationweather.gov/api/data/metar')) {
      if (opts.station === 'ERR') return new Response('', { status: 200 });
      return new Response(opts.station, { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-23T00:00:00Z')); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetModelCacheForTests(); });

describe('the model value is served, the station reading is the cross-check', () => {
  it('a place name answers with the model temperature and discloses the station beside it', async () => {
    stubModel({ model: modelBody, station: heca });
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(out.temperature_c).toBe(15.8);
    expect(out.temperature_source).toBe('model');
    expect(out.model_name).toBe('Open-Meteo');
    expect(String(out.model_observed_at)).toMatch(/^2026-12-07T/);
    expect(out.station_temperature_c).toBe(16);
    expect(out.station).toBe('HECA');
    const answer = String(out.answer);
    expect(answer).toContain('Model temperature 15.8 C');
    expect(answer).toContain('not a station observation');
    expect(answer).toContain('Cross-check');
    expect(answer).not.toContain('Measured temperature');
    expect(out.verdict).toBe('verified');
  });

  it('a model that does not answer leaves the station serving, and the answer says so', async () => {
    stubModel({ model: 'ERR', station: heca });
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(out.temperature_c).toBe(16);
    expect(out.temperature_source).toBeUndefined();
    expect(String(out.answer)).toContain('Measured temperature 16 C');
    expect(String(out.answer)).not.toContain('Model temperature');
    expect(out.verdict).toBe('verified');
  });

  it('neither answering keeps the refusal and asserts no temperature', async () => {
    stubModel({ model: 'ERR', station: 'ERR' });
    const out = (await handleWeatherCheck({ location: 'Cairo' })) as Record<string, any>;
    expect(out.measured).toBe(false);
    expect(out.temperature_c).toBeNull();
    expect(out.verdict).toBe('unverified');
    expect(String(out.reason_code).length).toBeGreaterThan(0);
  });
});

describe('the model reading is parsed strictly', () => {
  it('refuses a Fahrenheit answer rather than relabelling it', () => {
    const f = JSON.parse(modelBody);
    f.current_units.temperature_2m = '°F';
    expect(parseModelTemperature(JSON.stringify(f))).toBeNull();
  });

  it('refuses a value outside the contract range', () => {
    const hot = JSON.parse(modelBody);
    hot.current.temperature_2m = 91;
    expect(parseModelTemperature(JSON.stringify(hot))).toBeNull();
  });

  it('keeps the decimals', () => {
    expect(parseModelTemperature(modelBody)).toMatchObject({ temperatureC: 15.8, gridLat: 30.08307, gridLon: 31.238375 });
  });

  it('names the grid cell it asked for', () => {
    expect(modelTemperatureUrl(30.0626, 31.2497)).toContain('current=temperature_2m');
  });
});
