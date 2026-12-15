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
// TWO SYNTHETIC BODIES, and they say so in their names: the real ones are redundant across the three clauses of the rule,
// so no single mutation of one clause can be observed on them - Mansfield's rivals fail the name test AND the population
// test, Vancouver Island's fails the feature-code test. Each synthetic body isolates one clause:
//   - springfield-nopop: a same-name rival in ANOTHER COUNTRY with a PPL code and NO population. It is a rival only if the
//     population requirement is dropped, so it proves that requirement is what keeps a bare PPL code from being enough.
//   - springfield-prefix: a same-country rival with a comparable population whose name merely STARTS with the queried
//     name. It is a rival only if the exact-name requirement is dropped.
const GEO_SPRINGFIELD_NOPOP = readFileSync(join(FX, 'geocode-springfield-nopop.json'), 'utf8');
const GEO_SPRINGFIELD_PREFIX = readFileSync(join(FX, 'geocode-springfield-prefix.json'), 'utf8');
//   - springfield-notplace: same name, same country, a real population, and feature_code ISL. It clears the name and the
//     population branches and is excluded only by the populated-place requirement.
const GEO_SPRINGFIELD_NOTPLACE = readFileSync(join(FX, 'geocode-springfield-notplace.json'), 'utf8');
// TWO MORE SYNTHETIC BODIES FOR THE RULE'S EDGE - the rivals it does NOT disclose, which is the half of the rule a
// reader cannot see from the hits alone:
//   - springfield-smallrival: same name, same country, a real PPL population of 90,000 against the chosen 200,000. That is
//     0.45 of the chosen population, under the half line, so a city of ninety thousand people sharing the name goes
//     undisclosed. This is the rule's real miss and it is deliberate: below half, the size gap is usually what a reader
//     means by the bare name, and disclosing every namesake village would bury the sentence. Pinned so that changing the
//     threshold is a change someone has to make on purpose.
//   - springfield-nopop-samecountry: same name, same country, and the source gives NO population. GeoNames leaves
//     population off plenty of PPL rows, so this is the common shape rather than an exotic one, and such a place is never
//     disclosed. Same edge, different clause: presence of the number, not its size.
const GEO_SPRINGFIELD_SMALLRIVAL = readFileSync(join(FX, 'geocode-springfield-smallrival.json'), 'utf8');
const GEO_SPRINGFIELD_NOPOP_SAME = readFileSync(join(FX, 'geocode-springfield-nopop-samecountry.json'), 'utf8');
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

  it('does not treat a bare PPL code with no population as a populated place', () => {
    // Synthetic: same name, another country, PPL feature code, population absent. Without the population requirement this
    // would be disclosed on the different-country branch alone.
    expect(resolveGeocode(GEO_SPRINGFIELD_NOPOP, 'Springfield').ambiguity).toBeUndefined();
  });

  it('does not treat a name that merely STARTS with the queried name as a rival', () => {
    // Synthetic: same country, PPL, 60,000 against the chosen 114,394 - it would clear the population branch if the name
    // test were dropped.
    expect(resolveGeocode(GEO_SPRINGFIELD_PREFIX, 'Springfield').ambiguity).toBeUndefined();
  });

  it('does not treat a non-place with the same name and a population as a populated place', () => {
    // Synthetic: feature_code ISL, so the name and the population both pass and only the populated-place requirement keeps
    // it out of the disclosure.
    expect(resolveGeocode(GEO_SPRINGFIELD_NOTPLACE, 'Springfield').ambiguity).toBeUndefined();
  });

  it('does not disclose a same-country rival of 90,000 against a chosen 200,000 - the half-population edge', () => {
    // The rule's deliberate miss, named: under half the chosen population a same-name same-country city is not disclosed.
    expect(resolveGeocode(GEO_SPRINGFIELD_SMALLRIVAL, 'Springfield').ambiguity).toBeUndefined();
  });

  it('does not disclose a same-name place the source gives no population for, even in the same country', () => {
    // GeoNames omits population on many PPL rows; absent is not small, and neither is disclosed.
    expect(resolveGeocode(GEO_SPRINGFIELD_NOPOP_SAME, 'Springfield').ambiguity).toBeUndefined();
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
    const answer = String(out.answer);
    // The SHAPE first, so a handler that fell over while building the clause cannot pass this test by producing no
    // sentence at all: a real answer starts with the resolved place and carries the high and the low.
    expect(answer).toMatch(/^Mansfield, Ohio, United States/);
    expect(answer).toContain('high ');
    expect(answer).toContain('low ');
    expect(answer).not.toContain('The name also matches');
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
