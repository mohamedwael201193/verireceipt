// A bare place name that matches more than one populated place must be disclosed in the sentence (2026-12-15).
//
// The epoch-197 ask was "Vancouver". The provider returned ten matches ranked by population and we took rank 1 -
// Vancouver, British Columbia (662,248) over Vancouver, Washington (196,442). The two differ by 3.0 C on the high and 29
// points on precipitation probability, and the ask corpus across epochs 190-197 is a world place list (two of nine US),
// so preferring the US match would have been wrong for seven of nine and would not have resolved Vancouver either. The
// resolution policy therefore stays rank 1; what changes is that the answer admits the ambiguity.
//
// THE RULE, AS OF THE 2026-12-15 REVIEW (this is the version that ships): a rival is disclosed when its name EQUALS the
// queried name once folded (case, accents and punctuation removed), it is a populated place the source gives a population
// for, and that population is at least 25,000. One threshold, both branches. The half-of-chosen rule this file first
// carried is GONE - it admitted a 12,710-person English village across a border while excluding Portland, Maine.
//
// The fixtures are the REAL geocode bodies from the geocoder those receipts used, so the rule is tested against the shapes
// that actually occur: ten matches for Vancouver with a rival city at rank 2; four for Mansfield where the other three are a
// heliport, a regional airport and a hospital heliport; two for Nakhon Ratchasima where the second is an airport; and the
// full bodies for Springfield, San Jose, Portland, Cairo, Sao Paulo, Buenos Aires and Victoria, which are the nine corpus
// asks this rule has to get right.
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
const GEO_SPRINGFIELD = readFileSync(join(FX, 'geocode-springfield.json'), 'utf8');
const GEO_SAN_JOSE = readFileSync(join(FX, 'geocode-san-jose.json'), 'utf8');
const GEO_PORTLAND = readFileSync(join(FX, 'geocode-portland.json'), 'utf8');
const GEO_CAIRO = readFileSync(join(FX, 'geocode-cairo.json'), 'utf8');
const GEO_SAO_PAULO = readFileSync(join(FX, 'geocode-sao-paulo.json'), 'utf8');
const GEO_BUENOS_AIRES = readFileSync(join(FX, 'geocode-buenos-aires.json'), 'utf8');
const GEO_VICTORIA = readFileSync(join(FX, 'geocode-victoria.json'), 'utf8');
const GEO_SPRINGFIELD_ORED_RATIO = readFileSync(join(FX, 'geocode-springfield-ored-ratio.json'), 'utf8');
const GEO_BODO = readFileSync(join(FX, 'geocode-bodo.json'), 'utf8');
const GEO_BOD = readFileSync(join(FX, 'geocode-bod.json'), 'utf8');
const FC_CAIRO = readFileSync(join(FX, 'forecast-cairo.json'), 'utf8');
// SYNTHETIC BODIES, and they say so in their names: on the real bodies more than one clause excludes the same rival at
// once, so no single mutation of one clause can be observed there - Mansfield's rivals fail the name test AND the
// population test, Vancouver Island's fails the feature-code test. Each synthetic body isolates one clause:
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
  it('names the rival city, with its state and country, when the same name matches another populated place', () => {
    const hit = resolveGeocode(GEO_VANCOUVER, 'Vancouver');
    expect(hit.name).toBe('Vancouver');
    expect(hit.country_code).toBe('CA');
    // The state is part of it: "Vancouver, United States" is the chosen place's own name and country, and names nothing.
    expect(hit.ambiguity?.description).toBe('Vancouver, Washington, United States');
  });

  it('names the state for a same-country rival - Springfield means Massachusetts here, not Illinois', () => {
    // Real body: rank 1 is Springfield, Missouri (170,188); the largest same-name rival is Massachusetts (154,341), ahead
    // of Illinois (114,394). Below the floor: Tennessee 16,808, Kentucky 3,055, Georgia 2,889, Colorado 1,396.
    const hit = resolveGeocode(GEO_SPRINGFIELD, 'Springfield');
    expect(hit.ambiguity?.description).toBe('Springfield, Massachusetts, United States');
  });

  it('matches a name across its diacritics - San Jose finds the Costa Rican capital', () => {
    // Real body: rank 1 San Jose, California (997,368); the rival is spelled "San Jose" WITH the accent in the source and
    // the ask has none, and a plain trim().toLowerCase() comparison cannot cross that. It is a national capital at 335,007,
    // which is the whole reason the fold exists.
    const hit = resolveGeocode(GEO_SAN_JOSE, 'San Jose');
    expect(hit.ambiguity?.description).toBe('San José, Provincia de San José, Costa Rica');
  });

  it('discloses Portland, Maine - the case the half-of-chosen rule excluded', () => {
    // Real body: Portland, Oregon 652,503 against Portland, Maine 66,881. Under the old half rule Maine was invisible at
    // 0.10 of the chosen population; the one floor at 25,000 discloses it and drops Indiana 6,186, Texas 16,116, England
    // 12,710, Tennessee 12,323, Connecticut 5,862, New York 4,694, Michigan 3,923 and North Dakota 592.
    const hit = resolveGeocode(GEO_PORTLAND, 'Portland');
    expect(hit.ambiguity?.description).toBe('Portland, Maine, United States');
  });

  it('names a country the source leaves blank, rather than printing a bare code', () => {
    // Real body: Victoria, British Columbia 289,625 at rank 1, and Victoria, Hong Kong 956,800 at rank 2 with country
    // NULL and country_code HK. Printing "Victoria, HK" is a code, not a place; the label comes from CLDR via Intl, and
    // CLDR's own English name for HK is "Hong Kong SAR China" - kept as the platform spells it rather than retyped by hand.
    const hit = resolveGeocode(GEO_VICTORIA, 'Victoria');
    expect(hit.ambiguity?.description).toBe('Victoria, Central and Western, Hong Kong SAR China');
  });

  it('stays silent on the corpus asks whose namesakes are all below the floor', () => {
    // The three asks the reviewer named as degraded by the first draft of this rule, all on real bodies:
    // Cairo, Egypt 9,606,916 - namesakes Cairo, Georgia 9,752, Illinois 1,733, New York 1,402, Italy 170.
    expect(resolveGeocode(GEO_CAIRO, 'Cairo').ambiguity).toBeUndefined();
    // Sao Paulo, Brazil 12,400,232 - namesake Sao Paulo, Cabo Verde 3,198, and every other row has no population at all.
    expect(resolveGeocode(GEO_SAO_PAULO, 'Sao Paulo').ambiguity).toBeUndefined();
    // Buenos Aires, Argentina 2,891,082 - namesakes Peru 7,932, Nicaragua 1,692, Panama 400, all under the floor.
    expect(resolveGeocode(GEO_BUENOS_AIRES, 'Buenos Aires').ambiguity).toBeUndefined();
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

  it('discloses a same-country rival at 90,000 against a chosen 200,000 - the half rule is gone', () => {
    // Synthetic, and it is the proof that the floor replaced the ratio: at 0.45 of the chosen population this rival was
    // invisible under "a different country, or at least half the chosen", and it is disclosed under the 25,000 floor.
    expect(resolveGeocode(GEO_SPRINGFIELD_SMALLRIVAL, 'Springfield').ambiguity?.description)
      .toBe('Springfield, Illinois, United States');
  });

  it('does not disclose a same-name place the source gives no population for, even in the same country', () => {
    // GeoNames omits population on many PPL rows; absent is not small, and neither is disclosed.
    expect(resolveGeocode(GEO_SPRINGFIELD_NOPOP_SAME, 'Springfield').ambiguity).toBeUndefined();
  });

  it('does not disclose a same-country rival under the floor, however large a fraction it is', () => {
    // Synthetic, and it is the ONLY fixture that catches the ratio being ORed back in beside the floor: chosen 40,000,
    // rival 22,000 - under the floor, but over half the chosen, so a rule that widened on either test would disclose it.
    expect(resolveGeocode(GEO_SPRINGFIELD_ORED_RATIO, 'Springfield').ambiguity).toBeUndefined();
  });

  it('matches a stroked letter against its plain spelling, and does not truncate it away', () => {
    // Synthetic. NFD does not decompose o-slash, so a punctuation sweep DELETES it: "Bodo" would fold to "bod" and never
    // match the same name spelled with an o, while "Bod" would fold to the same "bod" and become a false rival.
    expect(resolveGeocode(GEO_BODO, 'Bodo').ambiguity?.description).toBe('Bodo, Rogaland, Norway');
    // The collision the truncation would create: "Bod" must not match a chosen "Bodo".
    expect(resolveGeocode(GEO_BOD, 'Bodo').ambiguity).toBeUndefined();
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
    expect(answer).toContain('The name also matches Vancouver, Washington, United States');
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
    // The TAIL, not the clause's opening words: a reworded clause would slip past a check on "The name also matches", and
    // the answer's own shape says it ends where a forecast ends.
    expect(answer).not.toContain('this answer is for the place named above');
    expect(answer).toMatch(/chance of precipitation up to \d+%\.$/);
  });

  it('still discloses when the ask carries a country qualifier - a qualifier does not say which Portland', async () => {
    // The comment in the handler used to claim a qualifier had already resolved the ambiguity. It has not: a country
    // qualifier narrows the country, not the city, so the clause stays and this pins it through the handler.
    stub(GEO_PORTLAND);
    const out = (await handleWeatherForecast({ location: 'Portland, United States', window_hours: '24' })) as Record<string, any>;
    expect(String(out.answer)).toContain('The name also matches Portland, Maine, United States');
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
    expect(text).toContain('"description":"Vancouver, Washington, United States"');
    // The code travels with the label, so a CLDR rename cannot change the receipt's text without a code change.
    expect(text).toContain('"country_code":"US"');
  });
});
