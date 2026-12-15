// A bare place name that matches more than one populated place must be disclosed in the sentence (2026-12-15).
//
// The epoch-197 ask was "Vancouver". The provider returned ten matches ranked by population and we took rank 1 -
// Vancouver, British Columbia (662,248) over Vancouver, Washington (196,442). The two differ by 3.0 C on the high and 29
// points on precipitation probability, and the ask corpus across epochs 190-197 is a world place list (two of nine US),
// so preferring the US match would have been wrong for seven of nine and would not have resolved Vancouver either. The
// resolution policy therefore stays rank 1; what changes is that the answer admits the ambiguity.
//
// The fixtures are the REAL geocode bodies from those three receipts, so the rule is tested against the shapes that
// actually occur: ten matches for Vancouver with a rival city at rank 2, four for Mansfield where the other three are a
// heliport, a regional airport and a hospital heliport, and two for Nakhon Ratchasima where the second is an airport.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scratch = mkdtempSync('/tmp/weather-forecast-ambiguity-');
process.env.SQLITE_PATH = join(scratch, 'receipts.sqlite');

import { resetForecastSourcesForTests } from '../src/handlers/forecastSourceCache';
import { handleWeatherForecast, resolveGeocode } from '../src/handlers/weatherForecast';
import { getReceiptEvidence } from '../src/core/storage';

const FX = join(__dirname, 'fixtures/weather-forecast');
const GEO_VANCOUVER = readFileSync(join(FX, 'geocode-vancouver.json'), 'utf8');
const GEO_MANSFIELD = readFileSync(join(FX, 'geocode-mansfield.json'), 'utf8');
const GEO_NAKHON = readFileSync(join(FX, 'geocode-nakhon.json'), 'utf8');
const FC_CAIRO = readFileSync(join(FX, 'forecast-cairo.json'), 'utf8');
const FROZEN_UTC = '2026-11-23T10:00:00Z';

function stub(geoBody: string) {
  vi.stubGlobal('fetch', async (url: unknown) => {
    const u = String(url);
    if (u.includes('geocoding-api.open-meteo.com')) return new Response(geoBody, { status: 200 });
    if (u.includes('api.open-meteo.com')) return new Response(FC_CAIRO, { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  });
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(FROZEN_UTC)); });
afterEach(() => { resetForecastSourcesForTests(); vi.unstubAllGlobals(); vi.useRealTimers(); });
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('the rule: which second candidate is plausible', () => {
  it('names the rival city when the same name matches another populated place in another country', () => {
    const hit = resolveGeocode(GEO_VANCOUVER, 'Vancouver');
    expect(hit.name).toBe('Vancouver');
    expect(hit.country_code).toBe('CA');
    expect(hit.ambiguity).toEqual({ name: 'Vancouver', country: 'United States' });
  });

  it('stays silent when the other matches are airports and heliports, not places', () => {
    // Mansfield, Ohio: four matches, and the other three are Mansfield CPC Heliport, Mansfield Lahm Regional Airport and
    // Mansfield General Hospital Heliport - no population, feature codes that are not populated places.
    expect(resolveGeocode(GEO_MANSFIELD, 'Mansfield, Ohio').ambiguity).toBeUndefined();
    // Nakhon Ratchasima: two matches, the second an airport.
    expect(resolveGeocode(GEO_NAKHON, 'Nakhon Ratchasima, Thailand').ambiguity).toBeUndefined();
  });

  it('does not treat a different NAME as a rival, however large', () => {
    // Vancouver Island (748,937) outranks the chosen city by population and is not a candidate: a reference reading
    // "Vancouver" did not mean the island.
    const hit = resolveGeocode(GEO_VANCOUVER, 'Vancouver');
    expect(hit.ambiguity?.name).toBe('Vancouver');
  });
});

describe('the sentence', () => {
  it('admits the ambiguity for Vancouver, naming the place used and the other one', async () => {
    stub(GEO_VANCOUVER);
    const out = (await handleWeatherForecast({ location: 'Vancouver', window_hours: '24' })) as Record<string, any>;
    const answer = String(out.answer);
    expect(answer).toContain('The name also matches Vancouver, United States');
    expect(answer).toContain('this answer is for the place named above');
    // The place we used is still the first thing the sentence says, and the resolution did not change.
    expect(answer.startsWith('Vancouver, British Columbia, Canada')).toBe(true);
  });

  it('says nothing extra for a name that matched one plausible place', async () => {
    stub(GEO_MANSFIELD);
    const out = (await handleWeatherForecast({ location: 'Mansfield, Ohio', window_hours: '24' })) as Record<string, any>;
    expect(String(out.answer)).not.toContain('The name also matches');
  });

  it('records the disclosed alternative in the evidence, not only in the sentence', async () => {
    stub(GEO_VANCOUVER);
    const out = (await handleWeatherForecast({ location: 'Vancouver', window_hours: '24' })) as Record<string, any>;
    // getReceiptEvidence returns a wrapper whose evidence field is itself a serialised body, so the assertion is made on
    // the stored text: the key and its value must both be there, which is what "the receipt records it" means.
    const raw = (await getReceiptEvidence(String(out.receipt?.receipt_id))) as Record<string, any>;
    // The stored evidence is a BLOB, so decode it before asserting: the key and its value must both be in the bytes the
    // receipt holds, which is what "the receipt records it" means.
    const bytes = raw.evidence?.data ?? raw.evidence;
    const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : Array.isArray(bytes) ? Buffer.from(bytes).toString('utf8') : String(bytes);
    expect(text).toContain('ambiguous_with');
    expect(text).toContain('"name":"Vancouver","country":"United States"');
  });
});
