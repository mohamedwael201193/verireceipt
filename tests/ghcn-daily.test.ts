import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseStationList, nearestStations, stationDayUrl, pickStationDay, readStationDay, setGhcnStationListForTests,
  startGhcnStationList, resetGhcnStationListForTests, ghcnStationList, STATION_RADIUS_KM,
} from '../src/handlers/ghcnDaily';

// Real captures: the station lines are the actual fixed-width lines from ghcnd-stations.txt for the Berlin stations and
// one US station, and the daily body is the real NCEI response for 2020-07-28 (2026-12-17). The point of these tests is
// the RULE, measured on that ask: the nearest stations to Berlin had NO ROW for the day, and the ones that did report
// disagree with each other, so "nearest station" and "nearest station with the day" are different answers.
const stations = readFileSync('tests/fixtures/weather-archive/ghcn/stations-sample.txt', 'utf8');
const berlinDay = readFileSync('tests/fixtures/weather-archive/ghcn/berlin-2020-07-28.json', 'utf8');
const berlinWt = readFileSync('tests/fixtures/weather-archive/ghcn/berlin-wt-2020-07-28.json', 'utf8');
const nycWt = readFileSync('tests/fixtures/weather-archive/ghcn/nyc-2020-07-28-to-08-04.json', 'utf8');
const BERLIN = { lat: 52.52437, lon: 13.41053 };

afterEach(() => { vi.unstubAllGlobals(); resetGhcnStationListForTests(); });

it('parses the fixed-width station file and skips a line it cannot read', () => {
  const ix = parseStationList(stations + '\nnot a station line at all\n');
  expect(ix.ids).toContain('GME00111445');
  expect(ix.ids).toContain('USW00094728');
  expect(ix.ids.length).toBe(5);
  const i = ix.ids.indexOf('GME00111445');
  expect(ix.lat[i]).toBeCloseTo(52.4683, 3);
  expect(ix.lon[i]).toBeCloseTo(13.4039, 3);
});

it('orders stations by real distance from the resolved point and honours the radius', () => {
  const ix = parseStationList(stations);
  const near = nearestStations(ix, BERLIN.lat, BERLIN.lon, 6, STATION_RADIUS_KM);
  // The radius is what keeps a 6,000 km station out of the candidate list: only the four Berlin stations qualify.
  expect(near.map(s => s.id)).toEqual(['GME00127850', 'GMW00035104', 'GME00111445', 'GME00121150']);
  expect(near[0].distanceKm).toBeLessThan(3);
  // With the radius opened, the far station is present and last, which is the ordering being asserted.
  const wide = nearestStations(ix, BERLIN.lat, BERLIN.lon, 6, 10_000);
  expect(wide[wide.length - 1].id).toBe('USW00094728');
  expect(wide[wide.length - 1].distanceKm).toBeGreaterThan(6000);
  expect(nearestStations(ix, BERLIN.lat, BERLIN.lon, 6, 5).map(s => s.id)).toEqual(['GME00127850', 'GMW00035104']);
  expect(nearestStations(ix, BERLIN.lat, BERLIN.lon, 6, 7).map(s => s.id)).toEqual(['GME00127850', 'GMW00035104', 'GME00111445']);
});

it('the nearest station WITH a row wins, not the nearest station', () => {
  const ix = parseStationList(stations);
  const candidates = nearestStations(ix, BERLIN.lat, BERLIN.lon, 6, STATION_RADIUS_KM);
  const pick = pickStationDay(berlinDay, candidates, '2020-07-28');
  expect(pick).not.toBeNull();
  // The two nearest (2.09 km and 4.61 km) returned no row for that date; the first with a row is 6.24 km away.
  expect(pick!.id).toBe('GME00111445');
  expect(pick!.distanceKm).toBeGreaterThan(6);
  expect(pick!.tmax).toBe(28.2);
  expect(pick!.tmin).toBe(17.8);
  expect(pick!.prcp).toBe(0);
  expect(pick!.name).toContain('BERLIN TEMPELHOF');
  expect(pick!.attributes.TMAX_ATTRIBUTES).toBe(',,E');
});

it('no candidate with a row is a null, never a fabricated day', () => {
  const candidates = [{ id: 'GME00127850', distanceKm: 2.09 }, { id: 'GMW00035104', distanceKm: 4.61 }];
  expect(pickStationDay(berlinDay, candidates, '2020-07-28')).toBeNull();
  expect(pickStationDay(berlinDay, candidates, '1999-01-01')).toBeNull();
  expect(pickStationDay('not json', candidates, '2020-07-28')).toBeNull();
});

it('a day missing one of the two extrema is not served as a daily summary', () => {
  const body = JSON.stringify([{ DATE: '2020-07-28', STATION: 'GME00111445', TMAX: '28.2', PRCP: '0.0' }]);
  expect(pickStationDay(body, [{ id: 'GME00111445', distanceKm: 6.24 }], '2020-07-28')).toBeNull();
});


// CONDITION FROM THE STATION'S OWN WEATHER TYPES, never inferred from precipitation. Measured 2026-12-17: a US station
// returns WT01 (fog) and WT03 (thunder) on wet days in the same request; the Berlin stations return no WT columns at
// all for 2020-07-28, so on those the condition is absent and the answer declares it rather than inventing one.
it('fills condition from the station\'s own reported weather types, most severe first', () => {
  const pick = pickStationDay(nycWt, [{ id: 'USW00094728', distanceKm: 0.4 }], '2020-07-31');
  expect(pick).not.toBeNull();
  expect(pick!.tmax).toBe(27.8);
  expect(pick!.prcp).toBe(19.8);
  expect(pick!.weatherTypes.sort()).toEqual(['WT01', 'WT03']);
  expect(pick!.condition).toBe('thunderstorm'); // WT03 outranks WT01 fog
  const dry = pickStationDay(nycWt, [{ id: 'USW00094728', distanceKm: 0.4 }], '2020-07-28');
  expect(dry!.weatherTypes).toEqual([]);
  expect(dry!.condition).toBeNull();
});

it('a station that reports no weather types yields no condition rather than a guess', () => {
  const pick = pickStationDay(berlinWt, [{ id: 'GME00111445', distanceKm: 6.25 }], '2020-07-28');
  expect(pick).not.toBeNull();
  expect(pick!.tmax).toBe(28.2);
  expect(pick!.weatherTypes).toEqual([]);
  expect(pick!.condition).toBeNull();
});

it('one request carries every candidate and one single day', () => {
  const url = new URL(stationDayUrl(['GME00127850', 'GME00111445'], '2020-07-28'));
  expect(url.searchParams.get('stations')).toBe('GME00127850,GME00111445');
  expect(url.searchParams.get('startDate')).toBe('2020-07-28');
  expect(url.searchParams.get('endDate')).toBe('2020-07-28');
  const types = url.searchParams.get('dataTypes')!;
  expect(types.startsWith('TMAX,TMIN,PRCP,')).toBe(true);
  expect(types.split(',')).toContain('WT01'); // the station's own weather types ride in the same request
  expect(url.searchParams.get('units')).toBe('metric');
});

it('a failed station-list fetch leaves the rung unavailable instead of throwing', async () => {
  vi.stubGlobal('fetch', async () => new Response('nope', { status: 503 }));
  expect(() => startGhcnStationList()).not.toThrow();
  await new Promise(r => setTimeout(r, 20));
  expect(ghcnStationList()).toBeNull();
});

it('a successful station-list fetch populates the index in memory', async () => {
  vi.stubGlobal('fetch', async () => new Response(stations, { status: 200 }));
  startGhcnStationList();
  await new Promise(r => setTimeout(r, 20));
  const ix = ghcnStationList();
  expect(ix).not.toBeNull();
  expect(ix!.ids.length).toBe(5);
});

// END TO END, with the geocoder and the station service both stubbed from real bodies: the value this returns is the
// shape the WFV source list validates, so a wrong field here is a rejected source rather than a wrong answer.
it('reads the station day for a place and date, and says which station it came from', async () => {
  setGhcnStationListForTests(parseStationList(stations));
  const geocode = JSON.stringify({ results: [{ name: 'Berlin', latitude: 52.52437, longitude: 13.41053, country: 'Germany', country_code: 'DE', admin1: 'State of Berlin', population: 3426354, feature_code: 'PPLC' }] });
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (u: unknown) => {
    const url = String(u);
    seen.push(url);
    if (url.includes('geocoding-api')) return new Response(geocode, { status: 200 });
    if (url.includes('ncei.noaa.gov')) return new Response(berlinDay, { status: 200 });
    throw new Error('unexpected host ' + url);
  });
  const v = await readStationDay({ location: 'Berlin', date: '2020-07-28' }, new AbortController().signal);
  expect(v).not.toBeNull();
  expect(v!.station).toBe('GME00111445');
  expect(v!.tempMaxC).toBe(28.2);
  expect(v!.tempMinC).toBe(17.8);
  expect(v!.precipitationMm).toBe(0);
  expect(v!.method).toBe('ghcn_daily_station');
  expect(String(v!.name)).toContain('BERLIN TEMPELHOF');
  // The distance is carried as a string attribute (attributes is Record<string,string>), so the value is parsed here.
  expect(Number((v!.attributes as Record<string, unknown>).station_distance_km)).toBeGreaterThan(6);
  // The station's own coordinates, not the requested point: the pick now carries them from the index.
  expect(Number(v!.latitude)).toBeCloseTo(52.4683, 4);
  expect(Number(v!.longitude)).toBeCloseTo(13.4039, 4);
  // One station request for every candidate, never one request per station.
  expect(seen.filter(u => u.includes('ncei.noaa.gov')).length).toBe(1);
});

it('no station list, or no station with a row, is a null for the caller to fall back on', async () => {
  setGhcnStationListForTests(null);
  expect(await readStationDay({ location: 'Berlin', date: '2020-07-28' }, new AbortController().signal)).toBeNull();
  setGhcnStationListForTests(parseStationList(stations));
  const geocode = JSON.stringify({ results: [{ name: 'Berlin', latitude: 52.52437, longitude: 13.41053, country: 'Germany', country_code: 'DE', admin1: 'State of Berlin', population: 3426354, feature_code: 'PPLC' }] });
  vi.stubGlobal('fetch', async (u: unknown) => {
    const url = String(u);
    if (url.includes('geocoding-api')) return new Response(geocode, { status: 200 });
    return new Response('[]', { status: 200 });
  });
  expect(await readStationDay({ location: 'Berlin', date: '2020-07-28' }, new AbortController().signal)).toBeNull();
});
