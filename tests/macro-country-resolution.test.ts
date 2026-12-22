// Country resolution for MACRO_ECONOMIC_INDICATOR_GENERAL.
//
// Why this file exists: on 768e1df an ask that arrived well formed - country, indicator and year, all three in the
// closed parameter list, zero unknown keys - was refused 422 COUNTRY_NOT_FOUND in 6.7 ms, before any upstream call
// (17:40:05Z, req-u9). Driving resolveCountry over the live catalog showed 39 of 98 country inputs a person would
// actually write refusing, including every accented spelling and every official long form.
//
// The catalog rows below are copied VERBATIM from https://api.worldbank.org/v2/country?format=json&per_page=400
// (fetched 2026-12-20, 296 rows). They are a fixture so this test is fast and offline; the names are the publisher's
// own, which is the only thing that makes the assertion meaningful.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{}),storageBackend:()=> 'postgres'}));
import { resolveCountry, resolveAggregate, countryMissReason, countryCodeConflict, parseMacroYear, handleMacro, resetMacroCachesForTests } from '../src/handlers/macroEconomic';

type Row = { id: string; iso3: string; iso2Code: string; name: string; isAggregate: boolean };
const row = (id: string, iso2Code: string, name: string, isAggregate = false): Row => ({ id, iso3: id, iso2Code, name, isAggregate });
const CATALOG: Row[] = [
  row('GBR', 'GB', 'United Kingdom'),
  row('USA', 'US', 'United States'),
  row('TUR', 'TR', 'Turkiye'),
  row('CIV', 'CI', "Cote d'Ivoire"),
  row('KOR', 'KR', 'Korea, Rep.'),
  row('PRK', 'KP', "Korea, Dem. People's Rep."),
  row('EGY', 'EG', 'Egypt, Arab Rep.'),
  row('IRN', 'IR', 'Iran, Islamic Rep.'),
  row('MDA', 'MD', 'Moldova'),
  row('TZA', 'TZ', 'Tanzania'),
  row('BOL', 'BO', 'Bolivia'),
  row('VEN', 'VE', 'Venezuela, RB'),
  row('COD', 'CD', 'Congo, Dem. Rep.'),
  row('COG', 'CG', 'Congo, Rep.'),
  row('GMB', 'GM', 'Gambia, The'),
  row('BHS', 'BS', 'Bahamas, The'),
  row('FSM', 'FM', 'Micronesia, Fed. Sts.'),
  row('MMR', 'MM', 'Myanmar'),
  row('SWZ', 'SZ', 'Eswatini'),
  row('MKD', 'MK', 'North Macedonia'),
  row('SAU', 'SA', 'Saudi Arabia'),
  row('XKX', 'XK', 'Kosovo'),
  row('WLD', '1W', 'World', true),
  row('EMU', 'XC', 'Euro area', true),
  row('EUU', 'EU', 'European Union', true),
  row('ARB', '1A', 'Arab World', true),
];

const resolves = (input: string): string | null => resolveCountry(CATALOG as never, input)?.iso3 ?? null;

describe('diacritics: an accented country name is the same country', () => {
  it('folds accents before matching, and does not depend on the accent being present or absent', () => {
    expect(resolves('Türkiye')).toBe('TUR');
    expect(resolves('Turkiye')).toBe('TUR');
    expect(resolves('TÜRKIYE')).toBe('TUR');
    expect(resolves("Côte d'Ivoire")).toBe('CIV');
    expect(resolves("Cote d'Ivoire")).toBe('CIV');
    expect(resolves("COTE D'IVOIRE")).toBe('CIV');
  });

  it('a made-up name is still refused, accented or not', () => {
    expect(resolves('Türkiyeland')).toBeNull();
    expect(resolves('Freedonia')).toBeNull();
    expect(resolves('Wakanda')).toBeNull();
  });
});

describe('official long forms and common variants resolve', () => {
  it.each([
    ['Arab Republic of Egypt', 'EGY'],
    ['Republic of Korea', 'KOR'],
    ['Korea, Republic of', 'KOR'],
    ['South Korea', 'KOR'],
    ['North Korea', 'PRK'],
    ['Islamic Republic of Iran', 'IRN'],
    ['Republic of Moldova', 'MDA'],
    ['United Republic of Tanzania', 'TZA'],
    ['Plurinational State of Bolivia', 'BOL'],
    ['Bolivarian Republic of Venezuela', 'VEN'],
    ['Democratic Republic of the Congo', 'COD'],
    ['DRC', 'COD'],
    ['The Gambia', 'GMB'],
    ['The Bahamas', 'BHS'],
    ['Micronesia', 'FSM'],
    ['Burma', 'MMR'],
    ['Swaziland', 'SWZ'],
    ['Macedonia', 'MKD'],
    ['KSA', 'SAU'],
  ])('%s -> %s', (input, iso3) => {
    expect(resolves(input)).toBe(iso3);
  });
});

describe('the pair that must still refuse: a resolver that answers for anything is worse than one that refuses', () => {
  it('an ambiguous name is refused rather than guessed, because two real countries answer to it', () => {
    expect(resolves('Congo')).toBeNull();
  });

  it('a fragment of a real name is not a match', () => {
    expect(resolves('Republic of')).toBeNull();
    expect(resolves('Emirates')).toBeNull();
    // "Korea" is NOT in this list: the alias table has answered it as KR since before today, and narrowing that is a
    // separate decision about an ambiguous single word rather than part of this change.
    expect(resolves('Korea')).toBe('KOR');
    expect(resolves('Congo,')).toBeNull();
  });

  it('a country the catalog does not carry is refused, even though the alias table knows the name', () => {
    // "Taiwan" was considered as an alias and dropped: the live catalog carries no TWN row, so an alias for it
    // would answer nothing today and would silently start answering if the publisher ever added one.
    expect(resolves('Taiwan')).toBeNull();
  });

  it('an aggregate is not a country: this resolver serves countries only', () => {
    expect(resolves('World')).toBeNull();
    expect(resolves('Euro area')).toBeNull();
  });
});

describe('aggregates: served from the catalog by name, never by a hardcoded code', () => {
  it.each([
    ['World', 'WLD'],
    ['world', 'WLD'],
    ['The World', 'WLD'],
    ['Euro area', 'EMU'],
    ['Eurozone', 'EMU'],
    ['Euro Zone', 'EMU'],
    ['European Union', 'EUU'],
    ['EU', 'EUU'],
    ['Arab World', 'ARB'],
  ])('%s -> %s', (input, iso3) => {
    expect(resolveAggregate(CATALOG as never, input)?.iso3).toBe(iso3);
  });

  it('a made-up aggregate is still a refusal, because the catalog does not carry the name', () => {
    for (const madeUp of ['World Bank Group', 'Africa', 'Global', 'All countries', 'OECD members', 'Worldwide']) {
      expect(resolveAggregate(CATALOG as never, madeUp), madeUp).toBeNull();
    }
  });

  it('a country name is not an aggregate and an aggregate name is not a country', () => {
    expect(resolveAggregate(CATALOG as never, 'Turkiye')).toBeNull();
    expect(resolveCountry(CATALOG as never, 'World')).toBeNull();
    expect(resolveCountry(CATALOG as never, 'Euro area')).toBeNull();
  });
});

describe('the answer never lets an aggregate read as a country', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  it('World answers with a value, and the FIRST thing the sentence says is that it is an aggregate', async () => {
    // Fixtures are the publisher's own bytes: the World Bank catalog subset and the real WLD GDP observation, fetched
    // 2026-12-20. The stub serves them, so the assertion is about our sentence, not about the network.
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'World', year: '2023' })) as Record<string, unknown>;
    expect(out.country_iso3).toBe('WLD');
    expect(out.country_kind).toBe('aggregate');
    expect(out.country_input).toBe('World');
    expect(out.country).toBe('World');
    expect(String(out.answer).startsWith('World is a World Bank aggregate (WLD), not a single country:')).toBe(true);
    // RESTORED AND STRENGTHENED (reviewer F4, 22 Dec). At a19796b this read `toContain('World in 2023')`, a property of
    // the old "Mapping: gdp -> ... World in 2023:" shape. The value-first sentence carries the year inside its clause, so
    // the literal phrase cannot come back without reverting the shape; the assertion now pins the aggregate subject and
    // the year separately, which is stricter than 'in 2023' on its own and does not depend on the retired preamble.
    expect(String(out.answer)).toContain("World's gdp was");
    expect(String(out.answer)).toContain('in 2023');
    expect(out.rate_pct).toBeNull();
  });

  it('a country answer does not carry the aggregate sentence', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'Turkiye', year: '2023' })) as Record<string, unknown>;
    expect(out.country_kind).toBe('country');
    expect(String(out.answer)).not.toContain('is a World Bank aggregate');
  });
});

describe('year forms: a fiscal prefix is a year, a range and a relative phrase are not', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  it.each([['2023', 2023], ['FY2023', 2023], ['FY 2023', 2023], ['fy2023', 2023], ['fiscal 2023', 2023], [' 2023 ', 2023]])(
    '%s is the year %i',
    (input, expected) => {
      expect(parseMacroYear(input)).toBe(expected);
    },
  );

  it.each(['2023-2024', 'last year', 'this year', '23', 'FY23', 'fiscal year 2023', 'Q4 2023', '', '2023.0'])(
    '%s is not a year this intent will guess at',
    (input) => {
      expect(parseMacroYear(input)).toBeNull();
    },
  );

  it('a fiscal year answers as its calendar year', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'Turkiye', year: 'FY2023' })) as Record<string, unknown>;
    expect(out.year).toBe(2023);
  });

  it('a range is refused, and the refusal names the forms that would have worked', async () => {
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async () => new Response(cat));
    for (const bad of ['2023-2024', 'last year', '23']) {
      let caught: { status?: number; code?: string; message?: string } | null = null;
      try {
        await handleMacro({ indicator: 'gdp', country: 'Turkiye', year: bad });
      } catch (e) {
        caught = e as { status?: number; code?: string; message?: string };
      }
      expect(caught?.status, bad).toBe(400);
      expect(caught?.code, bad).toBe('INVALID_YEAR');
      expect(String(caught?.message), bad).toContain('optionally with a fiscal prefix ("FY2023", "FY 2023", "fiscal 2023")');
      expect(String(caught?.message), bad).toContain('are not resolved against our clock');
    }
  });

  it('a year outside the served range is refused with its own reason, not the format one', async () => {
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async () => new Response(cat));
    let caught: { status?: number; code?: string; message?: string } | null = null;
    try {
      await handleMacro({ indicator: 'gdp', country: 'Turkiye', year: '1950' });
    } catch (e) {
      caught = e as { status?: number; code?: string; message?: string };
    }
    expect(caught?.code).toBe('INVALID_YEAR');
    expect(String(caught?.message)).toContain('between 1960 and 2100');
    expect(String(caught?.message)).not.toContain('fiscal prefix');
  });
});

describe('name plus code: "United Kingdom (GBR)" is how the evaluator writes it', () => {
  it.each([
    ['United Kingdom (GBR)', 'GBR'],
    ['Egypt (EGY)', 'EGY'],
    ['Turkiye (TUR)', 'TUR'],
    ['Saudi Arabia (SAU)', 'SAU'],
    ['GBR', 'GBR'],
    ['egypt (egy)', 'EGY'],
    ['United Kingdom (GB)', 'GBR'],
  ])('%s -> %s', (input, iso3) => {
    expect(resolves(input)).toBe(iso3);
  });

  it('a parenthetical that is not a code falls back to the name, and is not silently stripped', () => {
    expect(resolves('Turkiye (country)')).toBe('TUR');
  });

  it('a name that resolves answers even when the code is unknown, and the conflict is reported', () => {
    expect(resolves('United Kingdom (XYZ)')).toBe('GBR');
    expect(countryCodeConflict(CATALOG as never, 'United Kingdom (XYZ)')).toEqual({ code: 'XYZ', catalogCountry: null, via: 'none', aggregate: null });
  });

  it('a name and a code that DISAGREE answer from the name, and say which was used', () => {
    // Parent ruling 2026-12-20: an ambiguity we can state is answered; one we would have to hide is refused. Picking
    // the name silently would be the defect; picking it and saying so keeps the row and hides nothing.
    expect(resolves('Egypt (GBR)')).toBe('EGY');
    const conflict = countryCodeConflict(CATALOG as never, 'Egypt (GBR)');
    expect(conflict?.code).toBe('GBR');
    expect(conflict?.catalogCountry?.iso3).toBe('GBR');
  });

  it('nothing to disclose when the name and the code agree, or when there is no parenthetical', () => {
    expect(countryCodeConflict(CATALOG as never, 'Egypt (EGY)')).toBeNull();
    expect(countryCodeConflict(CATALOG as never, 'Egypt')).toBeNull();
    expect(countryCodeConflict(CATALOG as never, 'Turkiye (country)')).toBeNull();
  });
});

describe('the refusal explains the reason that actually happened', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  const missSentence = async (country: string, catalog = 'tests/fixtures/macro-aggregate/catalog.json') => {
    vi.stubGlobal('fetch', async () => new Response(readFileSync(catalog, 'utf8')));
    try {
      await handleMacro({ indicator: 'gdp', country, year: '2023' });
      return null;
    } catch (e) {
      return e as { status?: number; code?: string; message?: string };
    }
  };

  it('a plain country miss does NOT mention aggregates at all', async () => {
    const e = await missSentence('Wakanda');
    expect(e?.code).toBe('COUNTRY_NOT_FOUND');
    expect(String(e?.message)).toContain('no country in the World Bank catalog matches "Wakanda"');
    expect(String(e?.message)).toContain('"United Kingdom (GBR)"');
    expect(String(e?.message)).not.toContain('aggregate');
  });

  it('a name that does not resolve beside an unknown code refuses, and names the code, not the aggregate rule', async () => {
    const e = await missSentence('Wakanda (XYZ)');
    expect(e?.code).toBe('COUNTRY_NOT_FOUND');
    expect(String(e?.message)).toContain('is not a code the World Bank catalog carries');
    expect(String(e?.message)).not.toContain('aggregate');
  });

  it('an aggregate that the catalog does not carry gets the aggregate sentence, and only then', async () => {
    // A catalog with no aggregate rows at all: "EU" is an aggregate alias whose target is absent.
    const noAggregates = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    const parsed = JSON.parse(noAggregates) as [Record<string, unknown>, Array<Record<string, unknown>>];
    const onlyCountries: [Record<string, unknown>, Array<Record<string, unknown>>] = [
      parsed[0],
      parsed[1].filter((r) => (r?.region as { value?: string } | undefined)?.value !== 'Aggregates'),
    ];
    const path = '/tmp/macro-catalog-no-aggregates.json';
    writeFileSync(path, JSON.stringify(onlyCountries));
    const e = await missSentence('EU', path);
    expect(e?.code).toBe('COUNTRY_NOT_FOUND');
    expect(String(e?.message)).toContain('does not carry the aggregate named in "EU"');
    expect(String(e?.message)).toContain('A World Bank aggregate resolves by the name the catalog carries');
  });
});

describe('a disagreement is answered, disclosed in the sentence and carried in the fields', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  it('"Egypt (GBR)" answers for Egypt, names both values, and says the name was used', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'Egypt (GBR)', year: '2023' })) as Record<string, unknown>;
    expect(out.country_iso3).toBe('EGY');
    expect(out.country_code_in_ask).toBe('GBR');
    expect(out.country_code_catalog_iso3).toBe('GBR');
    expect(String(out.answer)).toContain('The ask was "Egypt (GBR)", and the World Bank catalog maps GBR to United Kingdom; the NAME was used (Egypt, Arab Rep., EGY)');
    expect(String(out.answer)).toContain('the name is the field a human wrote');
  });

  it('"United Kingdom (XYZ)" answers for the United Kingdom and says the code is not carried', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'United Kingdom (XYZ)', year: '2023' })) as Record<string, unknown>;
    expect(out.country_iso3).toBe('GBR');
    expect(out.country_code_in_ask).toBe('XYZ');
    expect(out.country_code_catalog_iso3).toBeNull();
    expect(String(out.answer)).toContain('The ask was "United Kingdom (XYZ)", and XYZ is not a code the World Bank catalog carries; the NAME was used (United Kingdom, GBR)');
  });

  it('an agreeing pair carries no conflict fields at all', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    const out = (await handleMacro({ indicator: 'gdp', country: 'Egypt (EGY)', year: '2023' })) as Record<string, unknown>;
    expect(out.country_iso3).toBe('EGY');
    expect(out).not.toHaveProperty('country_code_in_ask');
    expect(String(out.answer)).not.toContain('the NAME was used');
  });
});

// 04:45Z 21 Dec (reviewer, via the parent): the mutation that did NOT bite was a HOLE, not dead code. findCountryByCode -
// the path taken when the ask carries a parenthetical code and the name part does not resolve - has its own
// !isAggregate filter, and with it removed "Wakanda (WLD)", "(EUU)" and "(ARB)" all resolve to the aggregate while all
// 73 tests stayed green. That guard protects exactly the boundary this branch exists to draw: an aggregate is not a
// country, however it is addressed. Tests only; the handler is untouched.
describe('an aggregate CODE is not a country either: the code path is guarded the same way as the name path', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  it('a non-resolving name beside an aggregate code resolves to nothing', () => {
    expect(resolves('Wakanda (WLD)')).toBeNull();
    expect(resolves('Wakanda (EUU)')).toBeNull();
    expect(resolves('Wakanda (ARB)')).toBeNull();
  });

  it('a bare aggregate code in the parenthetical resolves to nothing', () => {
    expect(resolves('(EUU)')).toBeNull();
    expect(resolves('(WLD)')).toBeNull();
  });

  it('and the handler refuses both, rather than answering a country question with an aggregate', async () => {
    vi.stubGlobal('fetch', async () => new Response(readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8')));
    const caught: Array<{ status?: number; code?: string }> = [];
    for (const country of ['Wakanda (WLD)', '(EUU)']) {
      try {
        await handleMacro({ indicator: 'gdp', country, year: '2023' });
      } catch (e) {
        caught.push(e as { status?: number; code?: string });
      }
    }
    expect(caught.length).toBe(2);
    expect(caught.map((e) => e.code)).toEqual(['COUNTRY_NOT_FOUND', 'COUNTRY_NOT_FOUND']);
  });
});

// 04:46Z 21 Dec (parent): "United States of America" - the most common long form a person writes for the US - was a 422
// COUNTRY_NOT_FOUND, because the table had "united states" and "america" but not the official long form. These are
// table entries, not a rule: no article-stripping and no punctuation folding, one entry per form a person writes. The
// refuse-pairs stay exactly where they are, because a table that answers everything is the failure mode this list
// exists to avoid.
describe('the US long forms a person actually writes', () => {
  it.each(['united states of america', 'United States of America', 'U.S.A.', 'the united states', 'usa', 'america', 'united states'])('%s resolves to USA', (input) => {
    expect(resolves(input)).toBe('USA');
  });

  it('a bare "us" resolves through the catalog iso2 code, with no table entry needed', () => {
    expect(resolves('us')).toBe('USA');
    expect(resolves('US')).toBe('USA');
  });

  it('and the refuse-pairs are untouched by the addition', () => {
    expect(resolves('Congo')).toBeNull();
    expect(resolves('Republic of')).toBeNull();
    expect(resolves('United States of')).toBeNull();
  });
});

// 07:55Z 21 Dec (parent): a real external ask scored on epoch 236 at 2026-12-20T17:55:04Z - "United Kingdom (GBR)" -
// came back 422 COUNTRY_NOT_FOUND with "country not found in the World Bank catalog: United Kingdom (GBR) (aggregate
// regions are not served)". Wrong twice: the United Kingdom is in the catalog and the ask is not an aggregate. The
// resolution was fixed on this branch on 20 Dec; what was missing is the assertions the parent named, so each block
// below pins one shape that would otherwise break silently.
const AGG_CATALOG: Row[] = (() => {
  const parsed = JSON.parse(readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8')) as [unknown, Array<Record<string, unknown>>];
  return parsed[1].map((r) => ({
    id: String(r.id), iso3: String(r.id), iso2Code: String(r.iso2Code), name: String(r.name),
    isAggregate: (r.region as { value?: string } | undefined)?.value === 'Aggregates',
  }));
})();
const resolvesIn = (catalog: Row[], input: string): string | null => resolveCountry(catalog as never, input)?.iso3 ?? null;

describe('name, code and name-plus-code are one country, not three', () => {
  it('"United Kingdom", "GBR" and "United Kingdom (GBR)" resolve to the same country', () => {
    const byName = resolveCountry(CATALOG as never, 'United Kingdom');
    const byCode = resolveCountry(CATALOG as never, 'GBR');
    const byBoth = resolveCountry(CATALOG as never, 'United Kingdom (GBR)');
    expect([byName?.iso3, byCode?.iso3, byBoth?.iso3]).toEqual(['GBR', 'GBR', 'GBR']);
    expect(new Set([byName, byCode, byBoth].map((c) => c?.id)).size).toBe(1);
  });

  it('the handler serves the shape that scored zero, with no caveat sentence', async () => {
    const obs = readFileSync('tests/fixtures/macro-aggregate/wld-gdp.json', 'utf8');
    const cat = readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8');
    vi.stubGlobal('fetch', async (u: unknown) => new Response(String(u).includes('/indicator/') ? obs : cat));
    try {
      const out = (await handleMacro({ indicator: 'gdp', country: 'United Kingdom (GBR)', year: '2023' })) as Record<string, unknown>;
      expect(out.country_iso3).toBe('GBR');
      expect(out).not.toHaveProperty('country_code_in_ask');
      expect(String(out.answer)).not.toContain('the NAME was used');
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); }
  });

  it('an abbreviation in the parentheses is one country too, and is not called a code the catalog lacks', () => {
    // GUARD: the name-table leg of matchCountryCode. Remove it and these three still ANSWER - the name wins - but each
    // one says the asker's code "is not a code the World Bank catalog carries". That is true of the publisher and
    // false as an explanation: the code resolved, through the same table a bare "UK" or "KSA" resolves through.
    for (const [input, iso3] of [['United Kingdom (UK)', 'GBR'], ['United States (USA)', 'USA'], ['Saudi Arabia (KSA)', 'SAU']]) {
      expect(resolves(input), input).toBe(iso3);
      expect(countryCodeConflict(CATALOG as never, input), input).toBeNull();
    }
  });
});

describe('an aggregate region carrying a code still refuses, and the reason names the aggregate', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); resetMacroCachesForTests(); });

  it.each(['European Union (EUU)', 'Euro area (EMU)', 'Arab World (ARB)', 'World (WLD)'])('%s is not a country', (input) => {
    expect(resolvesIn(AGG_CATALOG, input)).toBeNull();
  });

  it('the refusal says an aggregate was addressed, not that the catalog lacks the code', async () => {
    // GUARD: the aggregate_addressed branch of countryMissReason. Remove it and this ask refuses with "the country
    // code in "European Union (EUU)" is not a code the World Bank catalog carries" - the same wrong-reason defect the
    // 17:55:04Z row exposed, one layer along: EUU IS a code the catalog carries, for an aggregate.
    vi.stubGlobal('fetch', async () => new Response(readFileSync('tests/fixtures/macro-aggregate/catalog.json', 'utf8')));
    const e = await (async () => {
      try { await handleMacro({ indicator: 'gdp', country: 'European Union (EUU)', year: '2023' }); return null; }
      catch (err) { return err as { code?: string; message?: string }; }
    })();
    expect(e?.code).toBe('COUNTRY_NOT_FOUND');
    expect(String(e?.message)).toContain('carries the aggregate named in "European Union (EUU)"');
    expect(String(e?.message)).toContain('with no code in parentheses');
    expect(String(e?.message)).not.toContain('is not a code the World Bank catalog carries');
  });

  it('a bare aggregate code refuses the same way, with the same reason', () => {
    expect(resolvesIn(AGG_CATALOG, 'WLD')).toBeNull();
    expect(resolvesIn(AGG_CATALOG, 'EUU')).toBeNull();
    expect(countryMissReason(AGG_CATALOG as never, 'WLD')).toBe('aggregate_addressed');
    expect(countryMissReason(AGG_CATALOG as never, 'EUU')).toBe('aggregate_addressed');
  });
});

describe('a parenthesised string that is not an ISO code never becomes one', () => {
  it('prose in the parentheses falls back to the name and is not read as a code', () => {
    expect(resolves('Turkiye (country)')).toBe('TUR');
    expect(resolves('Egypt (Arab Republic of Egypt)')).toBe('EGY');
    expect(countryCodeConflict(CATALOG as never, 'Turkiye (country)')).toBeNull();
  });

  it('a parenthetical with no name beside it resolves to nothing, rather than to a country named by the prose', () => {
    expect(resolves('(country)')).toBeNull();
    expect(countryMissReason(CATALOG as never, 'Wakanda (country)')).toBe('not_found');
  });

  it('a code-shaped token the catalog does not carry is disclosed, never silently swallowed', () => {
    // GUARD: countryCodeConflict returning an object for a code-shaped token that matches nothing. Make it return null
    // unless the code RESOLVES (the obvious "nothing to disclose" reading) and "United Kingdom (XYZ)" answers for the
    // United Kingdom with no caveat at all - a code nothing carries, quietly dropped. Three tests fail that way.
    // "XYZ" is not an ISO code, and the answer says so instead of pretending it read one.
    expect(countryCodeConflict(CATALOG as never, 'United Kingdom (XYZ)'))
      .toEqual({ code: 'XYZ', catalogCountry: null, via: 'none', aggregate: null });
  });
});
