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
import { readFileSync } from 'node:fs';
vi.mock('../src/core/storage',()=>({saveReceipt:vi.fn(async()=>{}),storageBackend:()=> 'postgres'}));
import { resolveCountry, resolveAggregate, parseMacroYear, handleMacro, resetMacroCachesForTests } from '../src/handlers/macroEconomic';

type Row = { id: string; iso3: string; iso2Code: string; name: string; isAggregate: boolean };
const row = (id: string, iso2Code: string, name: string, isAggregate = false): Row => ({ id, iso3: id, iso2Code, name, isAggregate });
const CATALOG: Row[] = [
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
    expect(String(out.answer)).toContain('World in 2023');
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
