// THE RUNG'S OUTCOME WHEN THE GRID SERVES (parent 24 Dec 19:31Z). The no-record sentence already distinguishes what
// the station rung did, but it only runs when NOTHING serves a value. These cases pin the other path, which used to be
// silent: the rung is consulted, does not serve, and the grid answers. The answer must name what the rung did, in
// words a reader understands, and must not change which source answers or what the figures are.
import { describe, it, expect, vi } from 'vitest';
import { createWeatherObservationHandlers, weatherIdentity } from '../src/handlers/weatherSources';
import { ghcnStationDay, parseStationList, setGhcnStationListForTests, resetGhcnStationListForTests } from '../src/handlers/ghcnDaily';

const NOW = new Date().toISOString();
const STATION_FILE = [
  'GME00111445  52.4683   13.4039   48.0    BERLIN-TEMPELHOF                       10384',
  'GME00127850  52.5253   13.4130   38.0    BERLIN-MITTE                           10384',
  '',
].join('\n');
const GEOCODE = JSON.stringify({ results: [{ name: 'Berlin', latitude: 52.52437, longitude: 13.41053, country: 'Germany', country_code: 'DE', admin1: 'State of Berlin', population: 3426354, feature_code: 'PPLC', timezone: 'Europe/Berlin' }] });

const GRID_DAY = {
  station: 'ARCHIVEDEF0', name: 'Berlin grid point', date: '2020-07-28',
  latitude: 52.54833, longitude: 13.407822,
  tempMaxC: 27.3, tempMinC: 17.6, precipitationMm: 0.5, tracePrecipitation: false,
  attributes: {}, reportingPeriod: 'place-local calendar day', method: 'open_meteo_archive_default',
};

function gridSource() {
  return {
    name: 'grid',
    approval: { termsUrl: 'https://example.test/terms', checkedAt: '2026-12-17', commercialUse: true, redistribution: true },
    async read(q: { location: string; date: string }) {
      return { identity: weatherIdentity(q), sourceUrl: 'https://example.test/grid', rawBody: '{}', observedAt: NOW, fetchedAt: NOW, value: GRID_DAY as never };
    },
  };
}

async function ask(ncei: () => Response, opts: { loadList?: boolean } = {}) {
  if (opts.loadList === false) resetGhcnStationListForTests();
  else setGhcnStationListForTests(parseStationList(STATION_FILE));
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (u: unknown) => (String(u).includes('geocoding-api') ? new Response(GEOCODE, { status: 200 }) : ncei()));
  try {
    const h = createWeatherObservationHandlers({
      current: [], past: [ghcnStationDay, gridSource()], forecastDay: [],
      station: { source: ghcnStationDay },
    });
    return (await h.past({ location: 'Berlin', date: '2020-07-28' })) as Record<string, unknown>;
  } finally {
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
    resetGhcnStationListForTests();
  }
}

describe('the rung outcome is disclosed when the grid serves', () => {
  it('no_row: the grid answers and the answer says a station check found no complete daily summary', async () => {
    const out = await ask(() => new Response('[]', { status: 200 }));
    expect(out.temp_max_c).toBe(27.3);
    expect(out.weather_rung).toBe('grid_estimate');
    expect(out.station).toBeNull();
    const answer = String(out.answer);
    expect(answer).toContain('grid estimate');
    expect(answer).toContain('A station check found no complete daily summary for this day');
    expect(answer).toContain('not a station record');
  });

  it('index_unavailable: the answer says the station list was unavailable, never that no station reported', async () => {
    const out = await ask(() => new Response('[]', { status: 200 }), { loadList: false });
    expect(out.temp_max_c).toBe(27.3);
    expect(out.weather_rung).toBe('grid_estimate');
    const answer = String(out.answer);
    expect(answer).toContain('No station index was available, so no station was checked');
    expect(answer).toContain('not evidence that no station reported');
    expect(answer).not.toContain('within 30 km');
  });

  it('failed: the answer says the station service could not be read, and still serves the grid', async () => {
    const out = await ask(() => new Response('upstream is down', { status: 500 }));
    expect(out.temp_max_c).toBe(27.3);
    expect(out.weather_rung).toBe('grid_estimate');
    const answer = String(out.answer);
    expect(answer).toContain('The station service could not be read, so no station answer was obtained');
    expect(answer).toContain('not evidence that no station reported');
    expect(answer).not.toContain('within 30 km');
  });

  it('a station that serves needs no gap clause: its source line already names it', async () => {
    const stationValue = {
      station: 'GME00111445', name: 'BERLIN-TEMPELHOF', date: '2020-07-28',
      latitude: 52.4675, longitude: 13.4021,
      tempMaxC: 28.2, tempMinC: 17.8, precipitationMm: 0, tracePrecipitation: false,
      attributes: { station_distance_km: '6.25', station_weather_types: '' },
      reportingPeriod: "GHCN-Daily daily summary, the station's own reporting day",
      method: 'ghcn_daily_station',
    };
    const station = {
      name: 'station',
      approval: { termsUrl: 'https://example.test/terms', checkedAt: '2026-12-17', commercialUse: true, redistribution: true },
      async read(q: { location: string; date: string; stationOutcome?: string }) {
        q.stationOutcome = 'ok';
        return { identity: weatherIdentity(q), sourceUrl: 'https://example.test/station', rawBody: '{}', observedAt: NOW, fetchedAt: NOW, value: stationValue as never };
      },
    };
    const h = createWeatherObservationHandlers({
      current: [], past: [station, gridSource()], forecastDay: [], station: { source: station },
    });
    const out = (await h.past({ location: 'Berlin', date: '2020-07-28' })) as Record<string, unknown>;
    const answer = String(out.answer);
    expect(out.weather_rung).toBe('station_record');
    expect(answer).toContain('GME00111445');
    expect(answer).not.toContain('A station check found no complete daily summary');
    expect(answer).not.toContain('no station was checked');
  });
});
