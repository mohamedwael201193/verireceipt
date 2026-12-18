// The station rung on the ANSWER PATH: what a caller receives when a GHCN station reported the day, and what they
// receive when no station did. Both cases run the real handler through the real validate/fields/answer closures with a
// stub source, so this pins the shape a caller sees rather than the diff that produced it.
import { describe, it, expect, vi } from 'vitest';
import { createWeatherObservationHandlers, weatherIdentity } from '../src/handlers/weatherSources';

const NOW = new Date().toISOString();

function source(name: string, value: unknown) {
  return {
    name,
    // A source with reviewed terms, the same shape a real source carries: observeFromSources refuses an observation
    // whose source has no terms record.
    approval: { termsUrl: 'https://example.test/terms', checkedAt: '2026-12-17', commercialUse: true, redistribution: true },
    async read(q: { location: string; date: string }) {
      return { identity: weatherIdentity(q), sourceUrl: 'https://example.test/stub', rawBody: '{}', observedAt: NOW, fetchedAt: NOW, value: value as never };
    },
  };
}

const STATION_DAY = {
  station: 'GME00111445', name: 'BERLIN TEMPELHOF', date: '2020-07-28',
  latitude: 52.4675, longitude: 13.4021,
  tempMaxC: 28.2, tempMinC: 17.8, precipitationMm: 0, tracePrecipitation: false,
  attributes: { station_distance_km: '6.25', station_weather_types: '' },
  reportingPeriod: "GHCN-Daily daily summary, the station's own reporting day",
  method: 'ghcn_daily_station',
};

const GRID_DAY = {
  station: 'ARCHIVEDEF0', name: 'Berlin grid point', date: '2020-07-28',
  latitude: 52.54833, longitude: 13.407822,
  tempMaxC: 27.3, tempMinC: 17.6, precipitationMm: 0.5, tracePrecipitation: false,
  attributes: {}, reportingPeriod: 'place-local calendar day', method: 'open_meteo_archive_default',
};

const NO_RECORD = { noRecord: true, station: 'GHCN0000000', date: '2020-07-28' };

describe('weather station rung: the answer a caller receives', () => {
  it('serves the station day, names the station and its distance, and calls the rung a station record', async () => {
    const h = createWeatherObservationHandlers({ current: [], past: [source('station', STATION_DAY)], forecastDay: [] });
    const out = (await h.past({ location: 'Berlin', date: '2020-07-28' })) as Record<string, unknown>;
    expect(out.temp_max_c).toBe(28.2);
    expect(out.temp_min_c).toBe(17.8);
    expect(out.precipitation_mm).toBe(0);
    expect(out.station).toBe('GME00111445');
    expect(out.station_name).toBe('BERLIN TEMPELHOF');
    expect(out.weather_rung).toBe('station_record');
    expect(out.source_method).toBe('ghcn_daily_station');
    // the station's OWN coordinates, not the requested point, and never a grid point
    expect(out.station_latitude).toBe(52.4675);
    expect(out.grid_latitude).toBeUndefined();
    expect(out.grid_longitude).toBeUndefined();
    const answer = String(out.answer);
    expect(answer).toContain('GME00111445');
    expect(answer).toContain('BERLIN TEMPELHOF');
    expect(answer).toContain('6.25 km');
    expect(answer).toContain('recorded high');
    expect(answer).not.toContain('grid estimate');
    expect(out.reporting_period).toBe("GHCN-Daily daily summary, the station's own reporting day");
  });

  it('falls through to the grid when no station reported, and the grid still discloses itself', async () => {
    const h = createWeatherObservationHandlers({ current: [], past: [source('station', NO_RECORD), source('grid', GRID_DAY)], forecastDay: [] });
    const out = (await h.past({ location: 'Berlin', date: '2020-07-28' })) as Record<string, unknown>;
    expect(out.temp_max_c).toBe(27.3);
    expect(out.weather_rung).toBe('grid_estimate');
    expect(out.station).toBeNull();
    expect(out.grid_latitude).toBe(52.54833);
    expect(String(out.answer)).toContain('grid estimate');
  });

  it('keeps the station rung out of the past-day list when it is turned off for rollback', async () => {
    const { createWiredWeatherHandlers } = await import('../src/handlers/weatherWired');
    expect(createWiredWeatherHandlers().pastSourceNames[0]).toContain('GHCN-Daily');
    expect(createWiredWeatherHandlers({ stationRung: false }).pastSourceNames.some(n => n.includes('GHCN-Daily'))).toBe(false);
  });
});

describe('the rung must not claim what it did not do', () => {
  const STATION_FILE = [
    'GME00111445  52.4683   13.4039   48.0    BERLIN-TEMPELHOF                       10384',
    'GME00127850  52.5253   13.4130   38.0    BERLIN-MITTE                           10384',
    '',
  ].join('\n');
  const GEOCODE = JSON.stringify({ results: [{ name: 'Berlin', latitude: 52.52437, longitude: 13.41053, country: 'Germany', country_code: 'DE', admin1: 'State of Berlin', population: 3426354, feature_code: 'PPLC', timezone: 'Europe/Berlin' }] });

  async function withRung(ncei: () => Response, run: (h: ReturnType<typeof createWeatherObservationHandlers>) => Promise<Record<string, unknown>>) {
    const { parseStationList, setGhcnStationListForTests, resetGhcnStationListForTests, ghcnStationDay } = await import('../src/handlers/ghcnDaily');
    setGhcnStationListForTests(parseStationList(STATION_FILE));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: unknown) => (String(u).includes('geocoding-api') ? new Response(GEOCODE, { status: 200 }) : ncei()));
    try {
      const grid = source('grid', { noRecord: true, station: 'ARCHIVEDEF0', date: '2020-07-28' });
      const h = createWeatherObservationHandlers({ current: [], past: [ghcnStationDay, grid], forecastDay: [], station: { source: ghcnStationDay } });
      return await run(h);
    } finally {
      vi.unstubAllGlobals();
      globalThis.fetch = originalFetch;
      resetGhcnStationListForTests();
    }
  }

  it('a station service that errors DEFERS, so the grid no-record still answers instead of a 502', async () => {
    const out = await withRung(() => new Response('upstream is down', { status: 500 }), h => h.past({ location: 'Berlin', date: '2020-07-28' }) as Promise<Record<string, unknown>>);
    expect(out.data_status).toBe('no_record');
    expect(out.temp_max_c).toBeNull();
    expect(String(out.answer)).toContain('the GHCN station service could not be read, so no station could be checked');
  });

  it('says the station list was unavailable, never that no station within 30 km reported', async () => {
    const { resetGhcnStationListForTests, ghcnStationDay } = await import('../src/handlers/ghcnDaily');
    resetGhcnStationListForTests();
    const grid = source('grid', { noRecord: true, station: 'ARCHIVEDEF0', date: '2020-07-28' });
    const h = createWeatherObservationHandlers({ current: [], past: [ghcnStationDay, grid], forecastDay: [], station: { source: ghcnStationDay } });
    const out = (await h.past({ location: 'Berlin', date: '2020-07-28' })) as Record<string, unknown>;
    const answer = String(out.answer);
    expect(answer).toContain('the GHCN station list was unavailable, so no station could be checked');
    expect(answer).not.toContain('within 30 km');
  });

  it('does claim the radius search, in the words of what was measured, when a real search found nothing', async () => {
    const out = await withRung(() => new Response('[]', { status: 200 }), h => h.past({ location: 'Berlin', date: '2020-07-28' }) as Promise<Record<string, unknown>>);
    expect(String(out.answer)).toContain('no GHCN station within 30 km reported a complete daily summary for this day');
  });

  it('does not consult the rung for a coordinate ask: the grid answers at the point', async () => {
    let stationRead = 0;
    const station = {
      name: 'station',
      approval: { termsUrl: 'https://example.test/terms', checkedAt: '2026-12-17', commercialUse: true, redistribution: true },
      async read(q: { location: string; date: string }) { stationRead++; return { identity: weatherIdentity(q), sourceUrl: 'https://example.test/s', rawBody: '{}', observedAt: NOW, fetchedAt: NOW, value: STATION_DAY as never }; },
    };
    const h = createWeatherObservationHandlers({
      current: [], past: [station, source('grid', GRID_DAY)], forecastDay: [],
      station: { source: station },
      isCoordinatePoint: (l: string) => /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(l),
    });
    const out = (await h.past({ location: '52.54833,13.407822', date: '2020-07-28' })) as Record<string, unknown>;
    expect(stationRead).toBe(0);
    // The coordinate answer is the same measurement it was before the rung existed, but it does now carry the rung field.
    expect(out.weather_rung).toBe('grid_estimate');
    expect(out.temp_max_c).toBe(27.3);
  });

  it('keeps a fourth attempted source in the answer class instead of dropping the count', async () => {
    const { withAnswerClass, answerDiagnostics } = await import('../src/core/answerClass');
    const payload: Record<string, unknown> = {};
    withAnswerClass(payload, 'WEATHER_FORECAST_VERIFY_GENERAL', { weather_sources_tried: 4, weather_gate: 'eligible', weather_result: 'value' });
    expect(answerDiagnostics('WEATHER_FORECAST_VERIFY_GENERAL', payload).answerClass?.weather_sources_tried).toBe(4);
  });
});
