import { afterEach, it, expect, vi } from 'vitest';
vi.mock('../src/core/storage', () => ({ saveReceipt: vi.fn(async () => { }) }));
import { createWeatherObservationHandlers, unconfiguredWeatherHandlers, weatherIdentity } from '../src/handlers/weatherSources';
const approval = { termsUrl: 'https://example.org/terms', checkedAt: '2026-11-22T00:00:00Z', commercialUse: true as const, redistribution: true as const };
afterEach(() => vi.clearAllMocks());
it('unconfigured observed weather refuses, never substitutes a model', async () => { await expect(unconfiguredWeatherHandlers.current({ location: 'Synthetic City' })).rejects.toMatchObject({ code: 'APPROVED_SOURCES_UNAVAILABLE' }); await expect(unconfiguredWeatherHandlers.past({ location: 'Synthetic City', date: '2026-10-10' })).rejects.toMatchObject({ code: 'APPROVED_SOURCES_UNAVAILABLE' }); });
it('current reports actual station metadata and both dated field aliases', async () => { const query = { location: 'Synthetic City' }; const now = new Date().toISOString(); const source: any = { name: 'synthetic', approval, read: async () => ({ identity: weatherIdentity(query), sourceUrl: 'https://example.org/metar', rawBody: 'synthetic', observedAt: now, fetchedAt: now, value: { station: 'KZZZ', name: 'Synthetic Station', latitude: 0, longitude: 0, temperatureC: 0, observedAt: now, rawObservation: 'METAR KZZZ synthetic' } }) }; const h = createWeatherObservationHandlers({ current: [source], past: [] }); const r = await h.current(query); expect(r.temperature_c).toBe(0); expect(r.temp_c).toBe(0); expect(r.station).toBe('KZZZ'); expect(r.answer).toContain('not a forecast'); });
it('past date preserves recorded extremes/precip without inventing sky condition', async () => { const q = { location: 'Synthetic City', date: '2026-10-10' }, now = new Date().toISOString(); const source: any = { name: 'synthetic', approval, read: async () => ({ identity: weatherIdentity(q), sourceUrl: 'https://example.org/daily', rawBody: 'synthetic', observedAt: now, fetchedAt: now, value: { station: 'USW00000000', name: 'Synthetic Station', date: q.date, latitude: 0, longitude: 0, tempMaxC: 20, tempMinC: 10, precipitationMm: 0, tracePrecipitation: true, attributes: {}, reportingPeriod: 'station-labelled climate day, not necessarily local midnight' } }) }; const h = createWeatherObservationHandlers({ current: [], past: [source] }); const r = await h.past(q); expect(r.temp_max_c).toBe(20); expect(r.trace_precipitation).toBe(true); expect(r.condition).toContain('not reported'); expect(r.answer).toContain('trace'); });
it('invalid dates and dates past the horizon answer the limitation before any source, while today now reads one', async () => { const read = vi.fn(); const h = createWeatherObservationHandlers({ current: [], past: [{ name: 'synthetic', approval, read }] }); for (const date of ['2026-02-30', '2099-01-01'])
    expect(await h.past({ location: 'Synthetic City', date })).toMatchObject({ measured: false, verdict: 'unverified', receipt_stored: false }); expect(read).not.toHaveBeenCalled();
  // Today is a day the archive owns, so it is read rather than refused - the rule this change removed.
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  // A source that returns a valid record for today: the answer must carry the value and the in-progress claim, not
  // merely prove that some read happened.
  const good = { name: 'synthetic', approval, read: async () => ({ identity: weatherIdentity({ location: 'Synthetic City', date: today }), sourceUrl: 'https://example.org/daily', rawBody: 'synthetic', observedAt: now, fetchedAt: now, value: { station: 'USW00000000', name: 'Synthetic Station', date: today, latitude: 0, longitude: 0, tempMaxC: 20, tempMinC: 10, precipitationMm: 0, tracePrecipitation: false, attributes: {}, reportingPeriod: 'station-labelled climate day, not necessarily local midnight', utcOffsetSeconds: 0 } }) };
  const h2 = createWeatherObservationHandlers({ current: [], past: [good as any] });
  const answered: any = await h2.past({ location: 'Synthetic City', date: today });
  expect(answered.temp_max_c).toBe(20);
  expect(answered.day_in_progress).toBe(true);
  expect(String(answered.answer)).toContain('recorded high so far 20 C');
  expect(String(answered.answer)).toContain("still in progress at this place");
  // The station variant of the note used to end "the station's record for it so far", a second "so far" after the
  // three that belong to the measured high, low and precipitation. Exactly three is the claim: one per measured field.
  expect(String(answered.answer)).toContain('this is the station record for it and it can change as the day completes');
  expect((String(answered.answer).match(/so far/g) ?? []).length).toBe(3); });
